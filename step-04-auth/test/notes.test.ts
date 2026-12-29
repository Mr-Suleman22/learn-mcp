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

interface JsonRpcMessage {
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
	method?: string;
	params?: Record<string, unknown>;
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

function modernMeta(): Record<string, unknown> {
	return {
		"io.modelcontextprotocol/protocolVersion": "2026-07-28",
		"io.modelcontextprotocol/clientInfo": { name: "step-04-tests", version: "1.0.0" },
		"io.modelcontextprotocol/clientCapabilities": {},
	};
}

const MCP_NAME_HEADER_SOURCE: Record<string, string> = {
	"tools/call": "name",
	"prompts/get": "name",
	"resources/read": "uri",
};

async function callRpc(
	method: string,
	params: Record<string, unknown> = {},
): Promise<JsonRpcMessage> {
	const headers: Record<string, string> = {
		host: "localhost",
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2026-07-28",
		"mcp-method": method,
	};
	const nameField = MCP_NAME_HEADER_SOURCE[method];
	if (nameField && typeof params[nameField] === "string") {
		headers["mcp-name"] = params[nameField] as string;
	}

	const ctx = createExecutionContext();
	const response = await worker.fetch(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: nextId++,
				method,
				params: { ...params, _meta: modernMeta() },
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
	const dataLines = body.split("\n").filter((line) => line.startsWith("data: "));
	if (dataLines.length === 0) {
		return JSON.parse(body) as JsonRpcMessage;
	}
	return JSON.parse((dataLines[dataLines.length - 1] as string).slice(6)) as JsonRpcMessage;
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

describe("notes as resources", () => {
	it("lists notes and the note://{id} resource template", async () => {
		const created = await callTool("create_note", {
			title: "Ali",
			body: "Wants a price list on Friday",
			category: "client",
			tags: ["Karachi"],
		});
		const id = (created.structuredContent?.note as Note).id;

		const listed = await callRpc("resources/list");
		expect(listed.error).toBeUndefined();
		const resources = listed.result?.resources as { uri: string; name: string; mimeType: string }[];
		expect(resources).toHaveLength(1);
		expect(resources[0]).toMatchObject({
			uri: `note://${id}`,
			name: "Ali",
			mimeType: "text/plain",
		});

		const templates = await callRpc("resources/templates/list");
		expect(templates.error).toBeUndefined();
		const resourceTemplates = templates.result?.resourceTemplates as { uriTemplate: string }[];
		expect(resourceTemplates.map((template) => template.uriTemplate)).toContain("note://{id}");
	});

	it("reads a note by URI and rejects invalid or missing IDs with -32602", async () => {
		const created = await callTool("create_note", {
			title: "Ali",
			body: "Wants a price list on Friday",
			category: "client",
			tags: ["Karachi"],
		});
		const id = (created.structuredContent?.note as Note).id;

		const read = await callRpc("resources/read", { uri: `note://${id}` });
		expect(read.error).toBeUndefined();
		const contents = read.result?.contents as { uri: string; mimeType: string; text: string }[];
		expect(contents).toEqual([
			{
				uri: `note://${id}`,
				mimeType: "text/plain",
				text: "Ali (client): Wants a price list on Friday",
			},
		]);

		const malformed = await callRpc("resources/read", { uri: "note://not-a-note-id" });
		expect(malformed.error?.code).toBe(-32602);

		const missing = await callRpc("resources/read", {
			uri: "note://0000000000000-11111111-2222-4333-8444-555555555555",
		});
		expect(missing.error?.code).toBe(-32602);
	});

	it("publishes resources/list_changed on create and delete to an open listen stream", async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					host: "localhost",
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": "2026-07-28",
					"mcp-method": "subscriptions/listen",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: nextId++,
					method: "subscriptions/listen",
					params: {
						notifications: { resourcesListChanged: true },
						_meta: modernMeta(),
					},
				}),
			}),
			env,
			ctx,
		);
		expect(response.status).toBe(200);

		const reader = response.body?.getReader();
		expect(reader).toBeDefined();
		const decoder = new TextDecoder();
		let buffer = "";
		async function readUntil(marker: string): Promise<string> {
			while (!buffer.includes(marker)) {
				const { value, done } = await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
			}
			const index = buffer.indexOf(marker);
			const chunk = buffer.slice(0, index + marker.length);
			buffer = buffer.slice(index + marker.length);
			return chunk;
		}

		expect(await readUntil("notifications/subscriptions/acknowledged")).toContain(
			"notifications/subscriptions/acknowledged",
		);

		const created = await callTool("create_note", { title: "Notify", body: "Watch the stream" });
		const id = (created.structuredContent?.note as Note).id;
		expect(await readUntil("notifications/resources/list_changed")).toContain(
			"notifications/resources/list_changed",
		);

		await callTool("delete_note", { id });
		expect(await readUntil("notifications/resources/list_changed")).toContain(
			"notifications/resources/list_changed",
		);

		await (reader as ReadableStreamDefaultReader<Uint8Array>).cancel();
	});
});

describe("summarize_notes prompt", () => {
	it("lists the prompt and returns messages that point at notes tools and resources", async () => {
		const listed = await callRpc("prompts/list");
		expect(listed.error).toBeUndefined();
		const prompts = listed.result?.prompts as {
			name: string;
			arguments?: { name: string; required?: boolean }[];
		}[];
		const prompt = prompts.find((item) => item.name === "summarize_notes");
		expect(prompt).toBeDefined();
		expect(prompt?.arguments?.map((arg) => arg.name)).toEqual(["tag"]);
		expect(prompt?.arguments?.[0]?.required).not.toBe(true);

		const untagged = await callRpc("prompts/get", { name: "summarize_notes" });
		expect(untagged.error).toBeUndefined();
		const untaggedText = (
			untagged.result?.messages as { content: { text: string } }[]
		)[0]?.content.text ?? "";
		expect(untaggedText).toContain("list_notes");
		expect(untaggedText).toContain("get_note");
		expect(untaggedText).toContain("note://{id}");
		expect(untaggedText).not.toContain("carry the tag");

		const tagged = await callRpc("prompts/get", {
			name: "summarize_notes",
			arguments: { tag: "Karachi" },
		});
		expect(tagged.error).toBeUndefined();
		const taggedText = (
			tagged.result?.messages as { content: { text: string } }[]
		)[0]?.content.text ?? "";
		expect(taggedText).toContain('carry the tag "Karachi"');
		expect(taggedText).toContain('list_notes with tag "Karachi"');
	});
});
