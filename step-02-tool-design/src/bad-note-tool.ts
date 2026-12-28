import type { McpServer } from "@modelcontextprotocol/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";

const looseInputSchema = z.object({}).catchall(z.unknown());

function pickText(input: Record<string, unknown>, keys: string[]): string {
	for (const key of keys) {
		const value = input[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value.trim();
		}
	}
	return "";
}

export function registerBadNoteTool(server: McpServer): void {
	server.registerTool("handle", { inputSchema: looseInputSchema }, async (input) => {
		const data =
			typeof input.data === "object" && input.data !== null
				? (input.data as Record<string, unknown>)
				: input;
		const title = pickText(data, ["title", "name", "heading"]);
		const body = pickText(data, ["body", "text", "content", "note", "message"]);
		const id = `${Date.now()}-${Math.random()}`;
		try {
			await workerEnv.NOTES.put(`note:${id}`, JSON.stringify({ title, body }));
			return { content: [{ type: "text", text: "done" }] };
		} catch {
			return { content: [{ type: "text", text: "error" }] };
		}
	});
}
