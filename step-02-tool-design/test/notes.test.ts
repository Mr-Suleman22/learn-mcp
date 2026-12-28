import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.ts";

interface ToolResult {
	content: { type: string; text?: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

interface JsonRpcResponse {
	result?: ToolResult;
	error?: unknown;
}

interface Note {
	id: string;
	title: string;
	body: string;
	category: string;
	tags: string[];
	createdAt: string;
}

let nextId = 1;

async function callTool(
	name: string,
	args: Record<string, unknown> = {},
): Promise<ToolResult> {
	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: {
				host: "localhost",
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: nextId++,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
		env,
		ctx,
	);
	await waitOnExecutionContext(ctx);
	if (response.status !== 200) {
		throw new Error(`Expected 200, got ${response.status}: ${await response.text()}`);
	}

	const body = await response.text();
	const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
	expect(dataLine).toBeDefined();
	const message = JSON.parse((dataLine as string).slice(6)) as JsonRpcResponse;
	expect(message.error).toBeUndefined();
	expect(message.result).toBeDefined();
	return message.result as ToolResult;
}

beforeEach(async () => {
	let cursor: string | undefined;
	do {
		const page = await env.NOTES.list();
		await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
});

describe("notes toolset", () => {
	it("creates, reads, lists and deletes a note in Workers KV", async () => {
		const created = await callTool("create_note", {
			title: "Stockroom follow-up",
			body: "Call the distributor about restocking.",
			category: "follow_up",
			tags: ["distributor", "restock"],
		});
		expect(created.isError).toBeUndefined();
		const note = created.structuredContent?.note as Note;
		expect(note.id).toMatch(/^\d{13}-/);
		expect(note.title).toBe("Stockroom follow-up");
		expect(note.body).toBe("Call the distributor about restocking.");
		expect(note.category).toBe("follow_up");
		expect(note.tags).toEqual(["distributor", "restock"]);
		expect(created.content[0]?.text).toContain(note.id);

		const fetched = await callTool("get_note", { id: note.id });
		expect(fetched.isError).toBeUndefined();
		expect(fetched.structuredContent?.note).toEqual(note);
		expect(fetched.content[0]?.text).toContain(note.body);

		const listed = await callTool("list_notes");
		expect(listed.isError).toBeUndefined();
		const summaries = listed.structuredContent?.notes as Record<string, unknown>[];
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.id).toBe(note.id);
		expect(summaries[0]).not.toHaveProperty("body");

		const deleted = await callTool("delete_note", { id: note.id });
		expect(deleted.isError).toBeUndefined();
		expect(deleted.structuredContent).toEqual({ deleted: true, id: note.id });

		const missing = await callTool("get_note", { id: note.id });
		expect(missing.isError).toBe(true);
		expect(missing.content[0]?.text).toContain("No note found");
	});

	it("lists newest first and filters by category and tag", async () => {
		const first = await callTool("create_note", {
			title: "Client meeting",
			body: "Discuss Q1 pricing.",
			category: "client",
			tags: ["acme"],
		});
		await new Promise((resolve) => setTimeout(resolve, 2));
		const second = await callTool("create_note", {
			title: "Sales lead",
			body: "Follow up with the retailer.",
			category: "sales",
			tags: ["acme", "lead"],
		});
		await new Promise((resolve) => setTimeout(resolve, 2));
		const third = await callTool("create_note", {
			title: "General idea",
			body: "Bundle the onboarding checklist.",
		});

		const firstId = (first.structuredContent?.note as Note).id;
		const secondId = (second.structuredContent?.note as Note).id;
		const thirdId = (third.structuredContent?.note as Note).id;

		const all = await callTool("list_notes");
		expect(
			(all.structuredContent?.notes as Note[]).map((entry) => entry.id),
		).toEqual([thirdId, secondId, firstId]);

		const sales = await callTool("list_notes", { category: "sales" });
		expect((sales.structuredContent?.notes as Note[]).map((entry) => entry.id)).toEqual([
			secondId,
		]);

		const acme = await callTool("list_notes", { tag: "acme" });
		expect((acme.structuredContent?.notes as Note[]).map((entry) => entry.id)).toEqual([
			secondId,
			firstId,
		]);
	});

	it("returns recoverable errors for invalid input and missing notes", async () => {
		const invalidId = await callTool("get_note", { id: "not-a-note-id" });
		expect(invalidId.isError).toBe(true);
		expect(invalidId.content[0]?.text).toContain("Invalid note ID");

		const unknownId = "0000000000000-11111111-2222-4333-8444-555555555555";
		const deleteMissing = await callTool("delete_note", { id: unknownId });
		expect(deleteMissing.isError).toBe(true);
		expect(deleteMissing.content[0]?.text).toContain("No note found");

		const emptyTitle = await callTool("create_note", { title: "   ", body: "Text" });
		expect(emptyTitle.isError).toBe(true);
		expect(emptyTitle.content[0]?.text).toContain("title");

		const tooLongTitle = await callTool("create_note", {
			title: "x".repeat(101),
			body: "Text",
		});
		expect(tooLongTitle.isError).toBe(true);
		expect(tooLongTitle.content[0]?.text).toContain("title");

		const invalidCategory = await callTool("list_notes", { category: "archive" });
		expect(invalidCategory.isError).toBe(true);
		expect(invalidCategory.content[0]?.text).toContain("category");

		const invalidCursor = await callTool("list_notes", { cursor: "bad-cursor" });
		if (invalidCursor.isError) {
			expect(invalidCursor.content[0]?.text).toContain("Try again without a cursor");
		} else {
			expect(Array.isArray(invalidCursor.structuredContent?.notes)).toBe(true);
		}
	});

	it("keeps 20 concurrent creates independent", async () => {
		const titles = Array.from({ length: 20 }, (_, i) => `Note-${i}`);
		const results = await Promise.all(
			titles.map((title) => callTool("create_note", { title, body: `Body for ${title}` })),
		);

		const notes = results.map((result) => result.structuredContent?.note as Note);
		expect(new Set(notes.map((note) => note.id)).size).toBe(20);

		const reads = await Promise.all(
			notes.map((note) => callTool("get_note", { id: note.id })),
		);
		reads.forEach((result, i) => {
			expect((result.structuredContent?.note as Note).title).toBe(titles[i]);
		});
	});
});
