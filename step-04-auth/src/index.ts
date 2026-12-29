import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type { CallToolResult, Resource } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { z } from "zod";

const NOTE_PREFIX = "note:";
const NOTE_URI_PREFIX = "note://";
const MAX_TITLE_LENGTH = 100;
const MAX_BODY_LENGTH = 10_000;
const MAX_TAGS = 5;
const MAX_TAG_LENGTH = 24;
const MAX_LIMIT = 50;

const categorySchema = z
	.enum(["general", "client", "sales", "follow_up"])
	.describe("Category of a note: 'general', 'client', 'sales', or 'follow_up'.");

const noteIdSchema = z
	.string()
	.regex(
		/^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		"Invalid note ID. Use an ID returned by create_note or list_notes.",
	)
	.describe("ID of the note, as returned by create_note or list_notes.");

const tagSchema = z.string().trim().min(1).max(MAX_TAG_LENGTH);

const noteSummarySchema = z.object({
	id: noteIdSchema,
	title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
	category: categorySchema,
	tags: z.array(tagSchema).max(MAX_TAGS),
	createdAt: z.iso.datetime(),
});

const noteSchema = noteSummarySchema.extend({
	body: z.string().trim().min(1).max(MAX_BODY_LENGTH),
});

type NoteSummary = z.infer<typeof noteSummarySchema>;
type Note = z.infer<typeof noteSchema>;

const listNotesInputSchema = z.object({
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_LIMIT)
		.default(20)
		.describe(`Maximum number of note summaries to return (1-${MAX_LIMIT}; default 20).`),
	cursor: z
		.string()
		.min(1)
		.max(512)
		.optional()
		.describe("Pagination cursor from a previous list_notes result; omit to start at the newest note."),
	category: categorySchema.optional().describe("Return only notes in this category."),
	tag: tagSchema.optional().describe("Return only notes carrying this tag."),
});

const listNotesOutputSchema = z.object({
	notes: z.array(noteSummarySchema),
	nextCursor: z.string().optional(),
});

const getNoteInputSchema = z.object({
	id: noteIdSchema,
});

const summarizeNotesArgsSchema = z.object({
	tag: tagSchema
		.optional()
		.describe("Optional tag. When given, summarize only notes carrying this tag."),
});

const getNoteOutputSchema = z.object({
	note: noteSchema,
});

const createNoteInputSchema = z.object({
	title: z
		.string()
		.trim()
		.min(1)
		.max(MAX_TITLE_LENGTH)
		.describe(`Title of the note (1-${MAX_TITLE_LENGTH} characters).`),
	body: z
		.string()
		.trim()
		.min(1)
		.max(MAX_BODY_LENGTH)
		.describe(`Full text of the note (1-${MAX_BODY_LENGTH} characters).`),
	category: categorySchema
		.default("general")
		.describe("Category of the note. Defaults to 'general'."),
	tags: z
		.array(tagSchema)
		.max(MAX_TAGS)
		.default([])
		.describe(`Up to ${MAX_TAGS} short tags (1-${MAX_TAG_LENGTH} characters each).`),
});

const createNoteOutputSchema = z.object({
	note: noteSchema,
});

const deleteNoteInputSchema = z.object({
	id: noteIdSchema,
});

const deleteNoteOutputSchema = z.object({
	deleted: z.literal(true),
	id: noteIdSchema,
});

function errorResult(message: string): CallToolResult {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
	};
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function noteKey(id: string): string {
	return `${NOTE_PREFIX}${id}`;
}

function noteResource(summary: NoteSummary): Resource {
	return {
		uri: `${NOTE_URI_PREFIX}${summary.id}`,
		name: summary.title,
		description: `${summary.category} note`,
		mimeType: "text/plain",
		annotations: {
			audience: ["user", "assistant"],
			lastModified: summary.createdAt,
		},
	};
}

async function listNoteResources(): Promise<Resource[]> {
	const page = await workerEnv.NOTES.list<unknown>({
		prefix: NOTE_PREFIX,
		limit: MAX_LIMIT,
	});
	const resources: Resource[] = [];
	for (const key of page.keys) {
		const parsed = noteSummarySchema.safeParse(key.metadata);
		if (parsed.success) {
			resources.push(noteResource(parsed.data));
		}
	}
	return resources;
}

async function readNoteResource(uri: URL, id: string | string[] | undefined) {
	const requestedId = Array.isArray(id) ? id[0] : id;
	const parsedId = noteIdSchema.safeParse(requestedId);
	if (!parsedId.success) {
		throw new ResourceNotFoundError(
			uri.href,
			"Invalid note ID. Use a URI returned by resources/list or an ID returned by list_notes.",
		);
	}
	const raw = await workerEnv.NOTES.get(noteKey(parsedId.data));
	if (raw === null) {
		throw new ResourceNotFoundError(
			uri.href,
			`No note found with ID "${parsedId.data}". Use resources/list or list_notes to find a valid note.`,
		);
	}
	const parsed = noteSchema.safeParse(JSON.parse(raw));
	if (!parsed.success) {
		throw new ResourceNotFoundError(
			uri.href,
			`Note "${parsedId.data}" has invalid stored data and could not be read.`,
		);
	}
	const note = parsed.data;
	return {
		contents: [
			{
				uri: uri.href,
				mimeType: "text/plain",
				text: `${note.title} (${note.category}): ${note.body}`,
			},
		],
	};
}

function newNoteId(timestamp: number): string {
	const inverted = (9_999_999_999_999 - timestamp).toString().padStart(13, "0");
	return `${inverted}-${crypto.randomUUID()}`;
}

function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-04",
		version: "1.0.0",
	});

	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			list: async () => ({ resources: await listNoteResources() }),
		}),
		{
			title: "Saved note",
			description: "Read one saved note by its ID. Use resources/list to find note URIs.",
			mimeType: "text/plain",
		},
		(uri, { id }) => readNoteResource(uri, id),
	);

	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize notes",
			description:
				"Start a task to summarize saved notes, optionally limited to one tag. The messages tell the model to gather the notes through the notes tools and resources.",
			argsSchema: summarizeNotesArgsSchema,
		},
		({ tag }) => {
			const scope = tag ? ` that carry the tag "${tag}"` : "";
			return {
				description: `Instructions to summarize saved notes${scope}.`,
				messages: [
					{
						role: "user" as const,
						content: {
							type: "text" as const,
							text: [
								`Summarize my saved notes${scope}.`,
								"Use the notes tools and resources to gather the full text before you write anything:",
								`1. Call list_notes${tag ? ` with tag "${tag}"` : ""} to find the matching note summaries and their IDs.`,
								"2. For each note you want to include, call get_note with its ID, or ask me to attach the matching note://{id} resource and read it with resources/read.",
								"3. Group the summary by theme, name the note titles you used, and say when there are no matching notes instead of inventing any.",
							].join("\n"),
						},
					},
				],
			};
		},
	);

	server.registerTool(
		"list_notes",
		{
			title: "List notes",
			description:
				"List saved notes as short summaries, newest first, with optional category or tag filters and cursor pagination. Use when browsing notes or looking up a note ID. Summaries omit note bodies; use get_note to read one note in full.",
			inputSchema: listNotesInputSchema,
			outputSchema: listNotesOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ limit, cursor, category, tag }) => {
			try {
				const page = await workerEnv.NOTES.list<unknown>({
					prefix: NOTE_PREFIX,
					limit,
					cursor,
				});
				const notes: NoteSummary[] = [];
				for (const key of page.keys) {
					const parsed = noteSummarySchema.safeParse(key.metadata);
					if (!parsed.success) {
						continue;
					}
					if (category && parsed.data.category !== category) {
						continue;
					}
					if (tag && !parsed.data.tags.includes(tag)) {
						continue;
					}
					notes.push(parsed.data);
				}
				const nextCursor = page.list_complete ? undefined : page.cursor;
				const text =
					notes.length === 0
						? "No notes found."
						: `${notes.length} note${notes.length === 1 ? "" : "s"} shown (newest first).${nextCursor ? " More notes are available with the returned cursor." : ""}`;
				return {
					content: [{ type: "text", text }],
					structuredContent: nextCursor ? { notes, nextCursor } : { notes },
				};
			} catch (error) {
				return errorResult(
					`Could not list notes (${describeError(error)}). Try again without a cursor to start from the newest note.`,
				);
			}
		},
	);

	server.registerTool(
		"get_note",
		{
			title: "Get note",
			description:
				"Read one saved note in full, including its title, body, category, tags and creation time, by its ID. Use when you need the text of a specific note found through list_notes or created with create_note.",
			inputSchema: getNoteInputSchema,
			outputSchema: getNoteOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			try {
				const raw = await workerEnv.NOTES.get(noteKey(id));
				if (raw === null) {
					return errorResult(
						`No note found with ID "${id}". Use list_notes to find a valid ID.`,
					);
				}
				const parsed = noteSchema.safeParse(JSON.parse(raw));
				if (!parsed.success) {
					return errorResult(
						`Note "${id}" has invalid stored data and could not be read.`,
					);
				}
				const note = parsed.data;
				return {
					content: [
						{
							type: "text",
							text: `${note.title} (${note.category}): ${note.body}`,
						},
					],
					structuredContent: { note },
				};
			} catch (error) {
				return errorResult(
					`Could not read note "${id}" (${describeError(error)}). Check the ID and try again.`,
				);
			}
		},
	);

	server.registerTool(
		"create_note",
		{
			title: "Create note",
			description:
				"Save a new note with a title and body, plus an optional category and tags, and return the saved note with its ID. Use when the user asks to remember, save or write down a note.",
			inputSchema: createNoteInputSchema,
			outputSchema: createNoteOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ title, body, category, tags }) => {
			const now = new Date();
			const id = newNoteId(now.getTime());
			const note: Note = {
				id,
				title,
				body,
				category,
				tags: [...new Set(tags)],
				createdAt: now.toISOString(),
			};
			const summary: NoteSummary = {
				id: note.id,
				title: note.title,
				category: note.category,
				tags: note.tags,
				createdAt: note.createdAt,
			};
			try {
				await workerEnv.NOTES.put(noteKey(id), JSON.stringify(note), {
					metadata: summary,
				});
			} catch (error) {
				return errorResult(
					`Could not save note "${title}" (${describeError(error)}). Try again.`,
				);
			}
			handler.notify.resourcesChanged();
			return {
				content: [{ type: "text", text: `Created note "${title}" (ID: ${id}).` }],
				structuredContent: { note },
			};
		},
	);

	server.registerTool(
		"delete_note",
		{
			title: "Delete note",
			description:
				"Permanently delete one saved note by its ID. Use when the user asks to remove a specific note; the ID comes from list_notes or create_note.",
			inputSchema: deleteNoteInputSchema,
			outputSchema: deleteNoteOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			const key = noteKey(id);
			try {
				const existing = await workerEnv.NOTES.get(key);
				if (existing === null) {
					return errorResult(
						`No note found with ID "${id}". Use list_notes to find a valid ID.`,
					);
				}
				await workerEnv.NOTES.delete(key);
			} catch (error) {
				return errorResult(
					`Could not delete note "${id}" (${describeError(error)}). Try again.`,
				);
			}
			handler.notify.resourcesChanged();
			return {
				content: [{ type: "text", text: `Deleted note ${id}.` }],
				structuredContent: { deleted: true, id },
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
