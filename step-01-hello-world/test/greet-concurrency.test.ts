import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.ts";

interface ToolResult {
	content: { type: string; text?: string }[];
	structuredContent?: { greeting?: string; name?: string };
	isError?: boolean;
}

interface JsonRpcResponse {
	result?: ToolResult;
	error?: unknown;
}

async function callGreet(name: string, id: number): Promise<ToolResult> {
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
				id,
				method: "tools/call",
				params: { name: "greet", arguments: { name } },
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

describe("greet tool", () => {
	it("returns each caller's own name across 20 concurrent tools/call requests", async () => {
		const names = Array.from({ length: 20 }, (_, i) => `Caller-${i}`);
		const results = await Promise.all(
			names.map((name, i) => callGreet(name, i + 1)),
		);

		results.forEach((result, i) => {
			const name = names[i];
			const expected = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
			expect(result.isError).toBeUndefined();
			expect(result.structuredContent?.name).toBe(name);
			expect(result.structuredContent?.greeting).toBe(expected);
			expect(result.content[0]?.text).toBe(expected);
		});
	});
});
