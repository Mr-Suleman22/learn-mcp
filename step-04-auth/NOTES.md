Live server: https://learn-mcp-step-04.mrsuleman5747.workers.dev/mcp

## Summary of what was built

Step 4 turns the notes server from steps 2 and 3 into a multi-tenant, OAuth-protected MCP server on Cloudflare Workers (`learn-mcp-step-04`), deployed at the live `/mcp` URL above.

- **Better Auth and OAuth:** Protected `/mcp` with OAuth using Better Auth, with `mcp()` (`@better-auth/mcp`) as the authorization server, `cimd()` (`@better-auth/cimd`) for Client ID Metadata Documents (preferred by the 2026-07-28 spec, with Dynamic Client Registration kept only as a fallback), and the `jwt()` plugin. Unauthenticated requests get a `401` with `WWW-Authenticate` pointing to the protected-resource metadata so Claude and ChatGPT can discover where to sign in. Client metadata fetching only allows HTTPS, blocks private/local hosts, and refuses redirects.
- **Cloudflare D1 for auth data:** Stores users, sessions, OAuth clients and organizations in a dedicated D1 database bound to this step's Worker (`learn-mcp-step-04-auth`), with Better Auth's schema applied through D1 migrations. D1 holds auth data only, separate from business data.
- **Organization plugin with roles:** Uses Better Auth's organization plugin so every user belongs to a company (tenant) with a role (`member` or `admin`), and a first sign-in creates a personal company. On every `/mcp` request the server resolves `orgId` and `userId` from the verified token (never from tool arguments) and looks up the caller's current role in the membership table, so removal or demotion takes effect immediately.
- **Per-user KV key prefixing:** Every Workers KV note key is scoped to both company and owner as `org:<orgId>:user:<userId>:note:<noteId>`, and `list_notes` and resource listing read only under that prefix. One user can never read, list or delete another user's notes, even if they guess a note ID.
- **Admin-only `list_company_members` tool:** Returns the current company's members and their roles for callers whose current role is `admin`, and returns a clear `403`-style error result for `member` callers. The role check runs inside the handler on every call, not just in the tool list.
- **Tests and verification:** Vitest tests (running in the Workers runtime via Cloudflare's Vitest plugin) cover note CRUD, cross-user isolation and non-admin refusal on `list_company_members`, as well as CIMD fetch rules (HTTPS, blocked hosts, redirect refusal and 304 handling).

## How to run, test and deploy

Run all commands from `step-04-auth/`.

### Run locally

1. Install dependencies: `npm install`.
2. Create `.dev.vars` from `.dev.vars.example` with a local `BETTER_AUTH_SECRET` (never commit `.dev.vars`).
3. Apply D1 migrations locally: `npx cf d1 migrations apply <database-id> --local` (note that `cf d1 migrations apply` targets the remote database unless you pass `--local`).
4. Start the local Worker: `npm run dev` (`cf dev`).
5. Open MCP Inspector against `http://localhost:8787/mcp` and complete the OAuth sign-in flow, then call `create_note`, `list_notes`, `get_note`, `delete_note` and `list_company_members`.

### Test

- Run the automated tests: `npm test` (`vitest run`).
- Run the typecheck: `npm run typecheck` (`cf workers types && tsc`).
- Test in clients: connect `https://learn-mcp-step-04.mrsuleman5747.workers.dev/mcp` as a custom connector in claude.ai / Claude Desktop and as a custom MCP server in ChatGPT (ChatGPT Plugins). Verify that two different users only see their own notes and that a `member` is refused by `list_company_members` while an `admin` succeeds. Test ChatGPT against the deployed URL, because fetching ChatGPT's Client ID Metadata Document from a local dev server can hit a bot-check page.

### Deploy

1. Apply D1 migrations to the remote auth database: `npx cf d1 migrations apply <database-id>`.
2. Set production secrets by running `npx cf workers secrets update BETTER_AUTH_SECRET` in your own terminal and pasting the value at its prompt (so the secret never enters a chat). `BETTER_AUTH_URL` must point to the deployed Worker origin in `cloudflare.config.ts`.
3. Deploy the Worker: `npm run deploy` (`cf deploy`).

## Reflection

- What I learned: how a remote MCP server acts as an OAuth resource server using Better Auth on D1, and how resolving company and role from the verified token (then scoping KV keys by `org:<orgId>:user:<userId>:` and checking roles per call) keeps tenants and users apart.
- What was hard and how I got past it: wiring OAuth discovery, Client ID Metadata Documents and organization membership together so clients could sign in reliably; I worked through it step by step by testing discovery and token validation locally with MCP Inspector, checking CIMD redirect and host edge cases with tests, and testing ChatGPT sign-in against the deployed Worker.
- What I will learn next on my own: how step 5 moves business records from KV to relational tables in Neon Postgres with SQL and normalization, while keeping D1 strictly for auth data.
