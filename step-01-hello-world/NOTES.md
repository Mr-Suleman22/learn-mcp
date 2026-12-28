# Step 01 notes: Hello World

Live server: https://learn-mcp-step-01.mrsuleman5747.workers.dev/mcp
Route: 
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

`step-01-hello-world` is a stateless remote MCP server on Cloudflare Workers that exposes `/mcp` with Streamable HTTP. `src/index.ts` calls `createMcpHandler(createServer, { route: "/mcp" })` once at module scope; the `createServer` factory builds a fresh `McpServer` for every request. It registers two read-only tools: `greet` (required `name`) and `get_time` (optional IANA `timezone`, defaulting to UTC). Both return a short text summary plus `structuredContent`.

- `cloudflare.config.ts`: Worker name `learn-mcp-step-01`, compatibility date `2026-12-23`, observability (logs and traces) enabled.
- `vite.config.ts`: Cloudflare's Vite plugin builds the Worker and serves `cf dev`.
- `vitest.config.ts`: `cloudflareTest({ config: true })`, so Vitest reads `cloudflare.config.ts` and runs tests in the Workers runtime.
- `tsconfig.json`: strict mode, `noEmit`, `moduleResolution: "bundler"`, `isolatedModules`, includes `.cloudflare/types` and `@cloudflare/vitest-plugin/types` (for `cloudflare:test`).
- `.dev.vars.example`: no secrets are needed in step 01; copy it to `.dev.vars` only if you add local values, and never commit `.dev.vars`.

Run locally from inside `step-01-hello-world/`:

1. `npm install`
2. `npm run dev` (runs `cf dev`) — serves `http://localhost:8787/`, with the MCP endpoint at `http://localhost:8787/mcp`.
3. Open the MCP Inspector with `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, set the URL to `http://localhost:8787/mcp`, click **Connect**, then **Tools → List Tools** and call `greet` (e.g. `{"name":"Ada"}`) and `get_time` (e.g. `{"timezone":"UTC"}` or `{}`).

## How to test

- `npm test` runs `vitest run` with `@cloudflare/vitest-plugin`. `test/greet-concurrency.test.ts` sends 20 concurrent `tools/call` requests to `greet` with distinct names through `worker.fetch` and checks that every response's text and `structuredContent.name` match its own input. The request sets `host: "localhost"` because the MCP SDK's host-header validation rejects a direct `worker.fetch` call with no Host header (403 "Missing Host header").
- `npm run typecheck` runs `cf workers types && tsc`, regenerating `.cloudflare/types` before type-checking.
- Creating one `McpServer` at module level and returning that same instance from the factory breaks concurrency: SDK v2 allows one `Server` to be connected to one transport at a time, so overlapping requests fail with `AlreadyConnected` ("Use a separate Server instance per connection") and return HTTP 500. In a stateful handler it would also mix one caller's request state with another's. The per-request factory in `src/index.ts` keeps each request isolated.

## How to deploy

1. Sign in with `npx cf auth login` and approve the device authorization in the browser (`npx cf whoami` confirms you are logged in). OAuth credentials stay local; never commit them.
2. Run `npx cf deploy` in `step-01-hello-world/`. It builds with Cloudflare's Vite plugin and publishes the Worker `learn-mcp-step-01`.
3. Copy the printed Worker URL and append `/mcp` for the live MCP endpoint (`https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp`). Add that URL as a custom connector in Claude (**Customize → Connectors**) and as a custom MCP server in ChatGPT Plugins, then call `greet` in each client.

## My decisions

- Kept `createMcpHandler` at module scope and the `McpServer` inside the per-request factory, following the SDK v2 stateless pattern (no `McpAgent`, no protocol sessions or `initialize` handshake).
- Added `vitest.config.ts` with `cloudflareTest({ config: true })` so the test runs in the Workers runtime against the real `cloudflare.config.ts`, and added the plugin's types to `tsconfig.json` for `cloudflare:test`.
- Left `README.md` untouched; it belongs to the bootcamp.

## Practice

Practice: 

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
