jLive server: https://learn-mcp-step-03.mrsuleman5747.workers.dev/mcp

# Step 03 notes: Resources, one prompt, and list-changed notifications

## What I built

`step-03-resources-and-prompts` is a copy of step 02 with its own KV namespace (`learn-mcp-step-03-notes`, ID in `cloudflare.config.ts:10`) and Worker name `learn-mcp-step-03`. Alongside the four notes tools, `src/index.ts` now registers a `note://{id}` `ResourceTemplate` whose `list` callback feeds `resources/list` and whose `read` callback returns the note text for `resources/read`, calls `handler.notify.resourcesChanged()` after `create_note` and `delete_note`, and registers one `summarize_notes` prompt with an optional `tag` argument. The prompt's messages tell the model to call `list_notes` (filtered by tag when given), then `get_note` or an attached `note://{id}` resource read, before writing a summary. Typecheck passes and all 8 tests in `test/notes.test.ts` pass, including `prompts/list`, `prompts/get` with and without `tag`, and notification delivery to an open `subscriptions/listen` stream.

## Why MCP prompts are rarely used today

Prompts are still in the 2026-07-28 specification and are not deprecated, but few servers ship them for day-to-day work:

- **A person has to pick them first.** `prompts/list` and `prompts/get` are user-controlled: the user must find a named template in a slash or attach menu and supply its arguments before the model has seen the conversation or the data. That asks the user to know which template exists and when to reach for it.
- **They return fixed text for a moment in time.** `prompts/get` fills in a message template and hands it to the client to put in the chat. It does not adapt to what the model discovers mid-task, and it is not a procedure the model can notice it needs later.
- **Clients show them inconsistently.** Tools are the one primitive every MCP client handles well, while `prompts/list` and `prompts/get` surfaces differ between claude.ai, Claude Desktop, ChatGPT and the MCP Inspector. A prompt that feels natural in one client can be hidden in another, so the step keeps the notes reachable through tools as well.
- **Reusable procedures moved to skills.** For anything a model should do repeatedly, a skill served over MCP (step 10) fits better, so this bootcamp teaches prompts once here and uses skills from step 10 on.

## How a skill served over MCP (step 10) differs

- **Who picks it:** The model picks a skill from its name and short description, the way it picks a tool, when the task matches — not the user choosing a named prompt from a menu. The user stays in the loop: the client checks the skill and may ask the user to approve it before loading, and again when its content changes.
- **When it loads:** On demand, at the point the model needs the procedure. The server lists lightweight metadata up front and serves the full instructions (plus any files) only when the skill is loaded — progressive disclosure — instead of asking for arguments before the work starts or padding every tool description with the whole playbook.
- **Why it works better across clients:** The Skills over MCP extension rides on standard MCP list/read traffic from the same Worker that serves the tools, so every connected client gets the same versioned playbook without needing a special prompt UI. There is no client-specific slash-menu behaviour to depend on, and because the server knows the signed-in caller, it can list and serve per-company skills only to that company and return caller-dependent lists with `cacheScope: "private"`.

## Tool, resource or prompt?

Every feature in `src/index.ts`, and why it sits where it does:

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` (`src/index.ts:250`) | Tool | The model decides when to browse and supplies `limit`, `cursor`, `category` and `tag`, getting structured summaries back. A host-driven `resources/list` is capped at 50 with no filters or cursor, so model-driven discovery needs a tool. |
| `get_note` (`src/index.ts:303`) | Tool | The model supplies an ID learned from `list_notes` or `create_note` and gets the full structured note (`note` in `structuredContent`) plus a recoverable error for unknown IDs. It works in clients that do not show resources in an attach menu. |
| `create_note` (`src/index.ts:350`) | Tool | Writes to Workers KV and generates a new ID (`idempotentHint: false`). Resources are read-only and prompts only return message templates, so any state change must be a tool. |
| `delete_note` (`src/index.ts:400`) | Tool | Destructive state change (`destructiveHint: true`) that the model calls on the user's request with an ID; annotations let the host decide whether to confirm it. |
| `note://{id}` `ResourceTemplate` (`src/index.ts:206`) | Resource | Read-only note text at a stable URI, listed by `resources/list` and read by `resources/read`, with `annotations.audience` and `lastModified`. The host or user chooses which note to attach, and reading it changes nothing. |
| `handler.notify.resourcesChanged()` (`src/index.ts:392`, `src/index.ts:430`) | Notification (not one of the three primitives) | A server-to-client `notifications/resources/list_changed` event on the handler's in-memory bus after create or delete, telling clients with an open `subscriptions/listen` stream to refresh `resources/list`. It belongs with the resource, not as a tool or prompt. |
| `summarize_notes` (`src/index.ts:219`) | Prompt | The user picks it to start a task, and `prompts/get` returns a message template with an optional `tag` argument — instructions to call `list_notes`, `get_note` or an attached `note://{id}` resource read, not the finished summary. |

### What should move

- **Move `summarize_notes` to a skill over MCP in step 10.** Keep it here as the step 3 teaching example of a prompt, but in a real product serve the "summarize notes" procedure as a skill so the model loads it on demand when the task needs it instead of asking the user to find a slash command and supply `tag` up front.
- **Keep both read paths for now.** `get_note` and `note://{id}` intentionally overlap: the resource gives the host/user an attachable URI, while the tool gives the model a direct call with structured output in every client. If a future client exposes paged, filterable resource lists, `get_note` is the one that could be retired; `list_notes` still serves model-driven queries with categories, tags and a cursor. Searching notes for a word the model picks at call time belongs in a tool, not a `note://search/{word}` template.
- **Leave `create_note` and `delete_note` as tools.** No resource or prompt can replace a write or a delete with host-visible annotations.
- **No primitive change when auth arrives, but scope every path.** From step 4 onward, both the tools and `resources/list` / `resources/read` must check the signed-in user and company; knowing a `note://{id}` URI must never be enough to read someone else's note.

## Deployed server and live check

`npm run deploy` published `learn-mcp-step-03` with Version ID `050f4cd1-4b4b-4ce8-8def-966e7dec427e` and bound KV namespace `e321ab59197f4d959afb92113d948e2b` (Claude runs every `cf` command; I approve each one). On the live `/mcp` URL I checked `tools/list`, `resources/templates/list`, `resources/list`, `prompts/list`, `prompts/get` with `tag: "Karachi"`, `tools/call create_note` and `resources/read` — all answered 200. I created one throwaway sample note, "Karachi pricing" (`note://8201528602139-0b3e4e67-f487-4fe3-8140-497ba44a3aef`, tags `Karachi` and `pricing`), so there is a note to attach and summarize right away. Cloudflare KV's `list` is eventually consistent: `resources/list` showed the new note a few seconds after `create_note` while `resources/read` saw it immediately, so refresh the attach menu if a just-created note is missing at first. This step has no sign-in or tenant isolation yet (those arrive in steps 4 and 7), so put only throwaway notes on the public URL.

## Reflection

- What I learned: tools, resources and prompts each hand control to a different actor (model, app/user, user), and that is why the same data is worth exposing through more than one primitive.
- What was hard, and how I got past it: getting the 2026-07-28 `_meta` envelope and `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers right for modern requests; the server's error messages named each missing header, and the two-curl test against `npm run dev` confirmed the notification actually arrives.
- What I will learn next on my own: how to decide, feature by feature, whether something belongs in a tool description, a resource, a prompt or a skill over MCP.
