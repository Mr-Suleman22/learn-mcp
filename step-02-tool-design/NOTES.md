git add step-02-tool-design/
git commit -m "step-02: notes toolset with KV and good tool design"
git tag step-02-done
git push origin main --tagsLive server: https://learn-mcp-step-02.mrsuleman5747.workers.dev/mcp

# Step 02 notes: Designing Good Tools

## What I built and how to run it

`step-02-tool-design` is a stateless remote MCP server on Cloudflare Workers that serves `/mcp` with Streamable HTTP and exposes a notes toolset: `list_notes`, `get_note`, `create_note` and `delete_note`. Notes live in a Workers KV namespace bound as `NOTES` (`learn-mcp-step-02-notes`, ID in `cloudflare.config.ts:10`), so any copy of the Worker can read them; nothing is kept in Worker memory. `src/index.ts` calls `createMcpHandler(createServer, { route: "/mcp" })` once at module scope and builds a fresh `McpServer` per request.

- **Zod 4 schemas:** one schema per tool input and output gives the TypeScript type, the runtime check and the listed JSON Schema. Required `title` and `body` with length limits, a four-value `category` enum, bounded tags, a strict note-ID regex, and a bounded `limit` plus cursor for pagination.
- **Structured output and annotations:** every tool returns a short text summary alongside `structuredContent` matching its `outputSchema`; annotations mark the read tools `readOnlyHint: true` and `delete_note` `destructiveHint: true` so hosts can make safe permission choices.
- **Recoverable errors:** invalid fields, unknown IDs and KV failures return clear messages that say what happened and what to try next (for example, "Use list_notes to find a valid ID") instead of throwing.
- **Tool-design comparison:** `src/bad-note-tool.ts` holds a deliberately bad version of the create job (`handle`, catch-all schema, no description, no annotations, no structured output) and is not registered on the live server. `tool-design-comparison.md` explains why `create_note` gets chosen and called correctly more often: name as a search key, description as a prompt, schema as a guardrail, plus useful IDs, annotations and errors.
- **Tests:** `test/notes.test.ts` runs in the Workers runtime through `@cloudflare/vitest-plugin` and checks the full create/read/list/delete cycle, newest-first ordering, category and tag filters, recoverable errors and 20 concurrent creates.

Run from inside `step-02-tool-design/`:

1. `npm install`
2. `npm run dev` (`cf dev`) — serves `http://localhost:8787/mcp`; test it with the MCP Inspector (**Streamable HTTP** → **Connect** → **Tools → List Tools**).
3. `npm test` (`vitest run`) — 4 tests pass.
4. `npm run typecheck` (`cf workers types && tsc`) — regenerates `.cloudflare/types` and type-checks strict mode.
5. `npm run deploy` (`cf deploy`) — builds with Cloudflare's Vite plugin and publishes `learn-mcp-step-02`. I created its KV namespace with `cf kv namespaces create --title learn-mcp-step-02-notes` and set the returned ID in `cloudflare.config.ts`. Claude runs all `cf` commands; you approve each one. `.dev.vars.example` is committed and no secrets are in the fork.

## Try the live server

Add `https://learn-mcp-step-02.mrsuleman5747.workers.dev/mcp` as a custom connector in Claude and as a custom MCP server in ChatGPT Plugins, then try the five tool-selection prompts in `tool-design-comparison.md` without naming any tool.

## Reflection

- What I learned: tool names and the opening of descriptions are search keys, so clear wording plus tight Zod schemas and annotations make the model pick the right tool and call it correctly.
- What was hard, and how I got past it: keeping the deployed KV binding and the notes ID format consistent across tools; I checked `tools/list` on the live `/mcp` URL and let the recoverable errors point to the right fix.
- What I will learn next on my own: how to expose resources and prompts alongside tools, and when a prompt or a skill is a better fit than another tool.
