# Why `create_note` gets called correctly more often than `handle`

`src/index.ts` registers the good `create_note` tool. `src/bad-note-tool.ts` shows the same job — saving a note — with a deliberately bad design: a vague name, a loose schema, no description, no annotations and no structured output. It is a comparison file only; it is not registered on the live server.

| | Good: `create_note` | Bad: `handle` |
| --- | --- | --- |
| Name | `create_note`, with words users say ("create", "note") | `handle`, which says nothing about notes |
| Description | Says what it saves, when to use it ("remember, save or write down a note") and what comes back | None — the model must guess |
| Input schema | Required `title` and `body` with length limits, `category` enum, bounded `tags`, described fields | `z.object({}).catchall(z.unknown())`: anything goes, every field optional |
| Output | Short text summary plus `structuredContent: { note }` with a valid ID | Plain `"done"` or `"error"`, no ID |
| Annotations | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` | None |
| Errors | Names the bad field or ID and tells the model what to try next | Generic `"error"` |

## Why the good version wins

1. **The name is a search key.** In claude.ai, tools are loaded on demand: the client searches for words from the user's request and shows the model only the matches. "Save a note about Ali at Karachi Foods" matches `create_note` and its description's opening words ("Save a new note…"), so the tool reaches the model. `handle` matches none of those words, so it may never be offered at all.

2. **The description is a prompt.** The model never reads your code. `create_note`'s description tells it when to pick this tool instead of `list_notes` or `get_note`, and what it will get back. With no description, the model has to infer the tool's purpose from a one-word name and an empty schema.

3. **The schema is a guardrail.** `create_note` shows the model the exact fields to fill: a required `title` and `body`, a `category` from four allowed values, up to five short tags. A wrong value fails early with a clear message ("Invalid… title…") that the model can fix. `handle`'s catch-all schema accepts `{}`, `{ text: "…" }` or `{ title: 42 }`, so the handler has to guess which key means the title and which means the body; missing or mangled text gets stored quietly as `"done"`.

4. **The result and ID keep the next call right.** `create_note` returns `structuredContent` with a properly formatted ID, so a follow-up `get_note` or `delete_note` can use it directly. `handle` returns `"done"` without an ID, and its `Date.now()-Math.random()` ID does not match `noteIdSchema`, so the good tools reject any note it saved.

5. **Annotations and errors let hosts and models act safely.** Annotations tell the host that `create_note` writes to the server's own store, so it can make sensible permission choices; `handle` gives the host no hints. When something goes wrong, `create_note` explains what to do next, while `handle` returns `"error"` and leaves the model to guess.

## Try the difference

Ask Claude and ChatGPT, without naming a tool: *"Remember that Ali at Karachi Foods wants a price list on Friday."* Note which tool each client picks, which arguments it sends, and whether a follow-up *"Read that note back to me"* succeeds. See [17.2 How does the model pick the right tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/) and [14.5 What a schema holds, and what it lets through](https://agentfactory.panaversity.org/building-ai-workers/structuring-programs/schema-rules/).
