import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { ORG_ID_CLAIM, createAuth, mcpResourceUrl, type AuthInstance } from "./auth";
import { registerSalesTools } from "./sales/tools";

type Env = {
	DB: D1Database;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL: string;
	DATABASE_URL: string;
};

type TenantContext = {
	userId: string;
	orgId: string;
	role: string;
	databaseUrl: string;
	db: D1Database;
};

function errorResult(message: string): CallToolResult {
	return {
		content: [{ type: "text", text: message }],
		isError: true,
	};
}

function forbiddenResult(message: string): CallToolResult {
	return errorResult(`403 Forbidden: ${message}`);
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hasAdminRole(role: string): boolean {
	return role
		.split(",")
		.map((part) => part.trim())
		.includes("admin");
}

async function currentMemberRole(db: D1Database, orgId: string, userId: string): Promise<string | null> {
	const row = await db
		.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
		.bind(orgId, userId)
		.first<{ role: string }>();
	return row?.role ?? null;
}

function createServer(ctx: TenantContext): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-06",
		version: "1.0.0",
	});

	registerSalesTools(server, { orgId: ctx.orgId, databaseUrl: ctx.databaseUrl });

	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List members of the current company and their roles. Use when an admin needs to see who belongs to the company. This tool is admin-only and returns a 403 error for non-admin members.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				members: z.array(
					z.object({
						userId: z.string(),
						name: z.string(),
						email: z.string(),
						role: z.string(),
					}),
				),
			}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			const role = await currentMemberRole(ctx.db, ctx.orgId, ctx.userId);
			if (!role || !hasAdminRole(role)) {
				return forbiddenResult(
					"Only company admins can list company members. Ask an admin to review the member list.",
				);
			}
			try {
				const result = await ctx.db
					.prepare(
						`SELECT m.userId as userId, u.name as name, u.email as email, m.role as role
						FROM member m JOIN "user" u ON u.id = m.userId
						WHERE m.organizationId = ?
						ORDER BY m.createdAt ASC`,
					)
					.bind(ctx.orgId)
					.all<{ userId: string; name: string; email: string; role: string }>();
				const members = result.results ?? [];
				return {
					content: [
						{
							type: "text",
							text: `${members.length} company member${members.length === 1 ? "" : "s"} found.`,
						},
					],
					structuredContent: { members },
				};
			} catch (error) {
				return errorResult(
					`Could not list company members (${describeError(error)}). Try again.`,
				);
			}
		},
	);

	return server;
}

let authInstance: { baseURL: string; secret: string; db: D1Database; auth: AuthInstance } | null = null;

function getAuth(env: Env, baseURL: string): AuthInstance {
	if (
		authInstance &&
		authInstance.baseURL === baseURL &&
		authInstance.secret === env.BETTER_AUTH_SECRET &&
		authInstance.db === env.DB
	) {
		return authInstance.auth;
	}
	const auth = createAuth({
		database: env.DB,
		secret: env.BETTER_AUTH_SECRET,
		baseURL,
	});
	authInstance = { baseURL, secret: env.BETTER_AUTH_SECRET, db: env.DB, auth };
	return auth;
}

function getBearerToken(request: Request): string | null {
	const header = request.headers.get("authorization");
	if (!header) return null;
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	return match?.[1] ?? null;
}

function unauthorizedJson(message: string): Response {
	return new Response(
		JSON.stringify({
			jsonrpc: "2.0",
			error: { code: -32000, message },
			id: null,
		}),
		{
			status: 401,
			headers: { "content-type": "application/json" },
		},
	);
}

async function resolveTenantContext(
	env: Env,
	claims: Record<string, unknown>,
): Promise<TenantContext | Response> {
	const userId = typeof claims.sub === "string" ? claims.sub : null;
	if (!userId) {
		return unauthorizedJson("Access token is missing the user identity.");
	}

	let orgId = typeof claims[ORG_ID_CLAIM] === "string" ? (claims[ORG_ID_CLAIM] as string) : null;
	if (!orgId && typeof claims.sid === "string") {
		const sessionRow = await env.DB.prepare(
			`SELECT COALESCE(
				s.activeOrganizationId,
				(SELECT m.organizationId FROM member m WHERE m.userId = s.userId ORDER BY m.createdAt ASC LIMIT 1)
			) AS orgId
			FROM session s WHERE s.id = ? AND s.userId = ?`,
		)
			.bind(claims.sid, userId)
			.first<{ orgId: string | null }>();
		orgId = sessionRow?.orgId ?? null;
	}
	if (!orgId) {
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				error: { code: -32000, message: "403 Forbidden: no company is associated with this session." },
				id: null,
			}),
			{ status: 403, headers: { "content-type": "application/json" } },
		);
	}

	const role = await currentMemberRole(env.DB, orgId, userId);
	if (!role) {
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				error: { code: -32000, message: "403 Forbidden: you are not a member of this company." },
				id: null,
			}),
			{ status: 403, headers: { "content-type": "application/json" } },
		);
	}

	return {
		userId,
		orgId,
		role,
		databaseUrl: env.DATABASE_URL ?? "",
		db: env.DB,
	};
}

function htmlPage(title: string, body: string): Response {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;line-height:1.4}label{display:block;margin:.75rem 0 .25rem}input{width:100%;padding:.5rem;font:inherit}button{margin-top:1rem;padding:.6rem 1rem;font:inherit}.row{display:flex;gap:.75rem}.row button{flex:1}.muted{color:#555;font-size:.95rem}#msg{margin-top:1rem;white-space:pre-wrap}</style></head><body>${body}</body></html>`,
		{ headers: { "content-type": "text/html; charset=utf-8" } },
	);
}

function loginPage(): Response {
	return htmlPage(
		"Sign in to Stockroom MCP",
		`<h1>Sign in</h1>
<p class="muted">Sign in to continue to the MCP app. Your account is used only for this company.</p>
<label>Email <input id="email" type="email" autocomplete="username"/></label>
<label>Password <input id="password" type="password" autocomplete="current-password"/></label>
<label>Name (for new account) <input id="name" type="text" autocomplete="name"/></label>
<div class="row">
  <button id="signin">Sign in</button>
  <button id="signup">Create account</button>
</div>
<div id="msg" class="muted"></div>
<script>
const msg = (t) => { document.getElementById('msg').textContent = t; };
const oauthQuery = new URL(location.href).searchParams.get('oauth_query') ?? new URL(location.href).search.slice(1);
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error_description || JSON.stringify(data));
  return data;
}
async function continueAuth() {
  const data = await post('/api/auth/oauth2/continue', { oauth_query: oauthQuery });
  if (data.url) { location.href = data.url; return; }
  msg('Signed in, but no redirect was returned.');
}
document.getElementById('signin').onclick = async () => {
  try { msg('Signing in...'); await post('/api/auth/sign-in/email', { email: email.value, password: password.value }); await continueAuth(); }
  catch (e) { msg(String(e.message || e)); }
};
document.getElementById('signup').onclick = async () => {
  try { msg('Creating account...'); await post('/api/auth/sign-up/email', { name: name.value || email.value, email: email.value, password: password.value }); await continueAuth(); }
  catch (e) { msg(String(e.message || e)); }
};
</script>`,
	);
}

function consentPage(): Response {
	return htmlPage(
		"Authorize Stockroom MCP",
		`<h1>Authorize access</h1>
<p class="muted">Allow this MCP client to access your Stockroom account for this company?</p>
<div class="row">
  <button id="allow">Allow</button>
  <button id="deny">Deny</button>
</div>
<div id="msg" class="muted"></div>
<script>
const msg = (t) => { document.getElementById('msg').textContent = t; };
const oauthQuery = new URL(location.href).searchParams.get('oauth_query') ?? new URL(location.href).search.slice(1);
async function decide(accept) {
  try {
    msg(accept ? 'Authorizing...' : 'Denying...');
    const res = await fetch('/api/auth/oauth2/consent', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'include', body: JSON.stringify({ accept, oauth_query: oauthQuery }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || JSON.stringify(data));
    if (data.url) { location.href = data.url; return; }
    msg('No redirect was returned.');
  } catch (e) { msg(String(e.message || e)); }
}
document.getElementById('allow').onclick = () => decide(true);
document.getElementById('deny').onclick = () => decide(false);
</script>`,
	);
}

const handler = createMcpHandler((mcpCtx) => {
	const extra = mcpCtx.authInfo?.extra as Record<string, unknown> | undefined;
	const orgId = typeof extra?.orgId === "string" ? extra.orgId : "";
	const userId = typeof extra?.userId === "string" ? extra.userId : "";
	const role = typeof extra?.role === "string" ? extra.role : "";
	const databaseUrl = typeof extra?.databaseUrl === "string" ? extra.databaseUrl : "";
	const db = (extra?.db as D1Database | undefined) ?? (workerEnv as unknown as Env).DB;
	return createServer({ orgId, userId, role, databaseUrl, db });
}, { route: "/mcp" });

export default {
	async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
		const typedEnv = env as Env;
		const baseURL = typedEnv.BETTER_AUTH_URL || new URL(request.url).origin;
		const auth = getAuth(typedEnv, baseURL);
		const url = new URL(request.url);

		if (url.pathname === "/login") {
			return loginPage();
		}
		if (url.pathname === "/consent") {
			return consentPage();
		}
		if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
			return auth.handler(request);
		}
		if (url.pathname === "/mcp") {
			return requireMcpAuth(auth, async (authedRequest, claims) => {
				const tenant = await resolveTenantContext(typedEnv, claims as Record<string, unknown>);
				if (tenant instanceof Response) {
					return tenant;
				}
				const token = getBearerToken(authedRequest);
				return handler.fetch(authedRequest, {
					authInfo: {
						token: token ?? "",
						clientId:
							typeof claims.client_id === "string"
								? claims.client_id
								: typeof claims.azp === "string"
									? claims.azp
									: "unknown",
						scopes:
							typeof claims.scope === "string"
								? claims.scope.split(" ").filter(Boolean)
								: [],
						expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
						extra: {
							userId: tenant.userId,
							orgId: tenant.orgId,
							role: tenant.role,
							db: typedEnv.DB,
							databaseUrl: tenant.databaseUrl,
						},
					},
				});
			}, { resource: mcpResourceUrl(baseURL) })(request);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler;
