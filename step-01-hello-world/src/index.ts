import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			description:
				"Return a friendly greeting for a person. Use when the user asks to greet someone by name.",
			inputSchema: z.object({
				name: z.string().min(1).describe("The name of the person to greet."),
			}),
			annotations: { readOnlyHint: true },
		},
		async ({ name }) => {
			const text = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
			return {
				content: [{ type: "text", text }],
				structuredContent: { greeting: text, name },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			description:
				"Return the current date and time. Use when the user asks what time it is, optionally in a specific IANA timezone.",
			inputSchema: z.object({
				timezone: z
					.string()
					.min(1)
					.describe(
						"Optional IANA timezone name, e.g. 'UTC', 'America/New_York', or 'Asia/Karachi'. Defaults to UTC.",
					)
					.optional(),
			}),
			annotations: { readOnlyHint: true },
		},
		async ({ timezone }) => {
			const tz = timezone ?? "UTC";
			const now = new Date();
			let formatted: string;
			try {
				formatted = new Intl.DateTimeFormat("en-US", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: tz,
				}).format(now);
			} catch {
				return {
					content: [
						{
							type: "text",
							text: `Invalid timezone "${tz}". Use an IANA timezone name like "UTC" or "Asia/Karachi".`,
						},
					],
					isError: true,
				};
			}

			const text = `Current time in ${tz}: ${formatted}`;
			return {
				content: [{ type: "text", text }],
				structuredContent: {
					timezone: tz,
					iso: now.toISOString(),
					formatted,
				},
			};
		},
	);

	return server;
}

// Handler is created once at module scope; the factory builds a fresh McpServer per request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
	fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
