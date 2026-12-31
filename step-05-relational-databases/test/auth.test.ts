import { env } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { decodeJwtClaims, ensureMigrations, fetchWorker, resetDb, signUpAndGetToken } from "./helpers";
import { withClient } from "../src/db";

type JsonRpcMessage = {
	jsonrpc: "2.0";
	id?: string | number | null;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

async function mcpPost(token: string | null, method: string, params: Record<string, unknown> = {}) {
	const headers: Record<string, string> = {
		host: "localhost",
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		"mcp-protocol-version": "2026-07-28",
		"mcp-method": method,
	};
	const nameValue = method === "resources/read" ? params.uri : params.name;
	if (typeof nameValue === "string") headers["mcp-name"] = nameValue;
	if (token) headers.authorization = `Bearer ${token}`;
	return fetchWorker("http://localhost:8787/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
}

async function readRpc(response: Response): Promise<JsonRpcMessage> {
	const body = await response.text();
	const dataLines = body.split("\n").filter((line) => line.startsWith("data: "));
	if (dataLines.length === 0) return JSON.parse(body) as JsonRpcMessage;
	return JSON.parse((dataLines[dataLines.length - 1] as string).slice(6)) as JsonRpcMessage;
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
	const res = await mcpPost(token, "tools/call", { name, arguments: args });
	expect(res.status).toBe(200);
	const rpc = await readRpc(res);
	return rpc.result as { content?: { type: string; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
}

// Seeds one order worth 777.00 into Postgres for the given Better Auth organization ID
// so we can verify sales tools scope by the token's orgId even when rows share tables.
const seededOrgIds = new Set<string>();

async function seed777Sales(orgId: string) {
	seededOrgIds.add(orgId);
	await withClient(inject("testDatabaseUrl"), async (client) => {
		await client.query(
			`INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'auth-cat', 'Auth Test Category') ON CONFLICT DO NOTHING`,
			[orgId],
		);
		await client.query(
			`INSERT INTO public.products (org_id, product_id, name, category_id, price) VALUES ($1, 'auth-prod', 'Auth Test Product', 'auth-cat', 777.00) ON CONFLICT DO NOTHING`,
			[orgId],
		);
		await client.query(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'auth-cust', 'Auth Test Buyer', $2, 'Auth City') ON CONFLICT DO NOTHING`,
			[orgId, `buyer+${orgId}@example.test`],
		);
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, 'auth-order-777', '2026-11-20', 'auth-cust') ON CONFLICT DO NOTHING`,
			[orgId],
		);
		await client.query(
			`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'auth-order-777', 1, 'auth-prod', 1, 777.00) ON CONFLICT DO NOTHING`,
			[orgId],
		);
	});
}

afterAll(async () => {
	const orgIds = [...seededOrgIds];
	if (orgIds.length === 0) return;
	await withClient(inject("testDatabaseUrl"), async (client) => {
		for (const orgId of orgIds) {
			await client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [orgId]);
			await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [orgId]);
			await client.query(`DELETE FROM public.products WHERE org_id = $1`, [orgId]);
			await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [orgId]);
			await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [orgId]);
		}
	});
});

beforeAll(async () => {
	await ensureMigrations();
});

beforeEach(async () => {
	await resetDb();
});

describe("auth and tenant isolation", () => {
	it("rejects unauthenticated /mcp with 401 and WWW-Authenticate resource metadata", async () => {
		const res = await mcpPost(null, "tools/list");
		expect(res.status).toBe(401);
		const www = res.headers.get("www-authenticate") ?? "";
		expect(www.toLowerCase()).toContain("bearer");
		expect(www).toContain("resource_metadata=");
		expect(www).toContain("/.well-known/oauth-protected-resource");
		const body = (await res.json()) as { error?: { message?: string } };
		expect(body.error?.message).toBeTruthy();
	});

	it("serves OAuth protected resource metadata for /mcp", async () => {
		const res = await fetchWorker("http://localhost:8787/.well-known/oauth-protected-resource/mcp");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { resource?: string; authorization_servers?: string[] };
		expect(body.resource).toBe("http://localhost:8787/mcp");
		expect(body.authorization_servers?.[0]).toContain("http://localhost:8787");
	});

	it("scopes sales data to the verified token's company (shared tables are safe across and within companies)", async () => {
		const alice = await signUpAndGetToken({ email: "alice@example.com", password: "password123!", name: "Alice" });
		const bob = await signUpAndGetToken({
			email: "bob@example.com",
			password: "password123!",
			name: "Bob",
			joinOrgId: alice.orgId,
			joinRole: "member",
		});

		expect(bob.orgId).toBe(alice.orgId);
		expect(decodeJwtClaims(bob.accessToken).orgId).toBe(alice.orgId);
		expect(decodeJwtClaims(bob.accessToken).sub).toBe(bob.userId);

		await seed777Sales(alice.orgId);

		const aliceRevenue = await callTool(alice.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(aliceRevenue.isError).toBeUndefined();
		expect((aliceRevenue.structuredContent?.rows as { total_revenue: number }[])[0]?.total_revenue).toBe(777);

		// A second member of the same company sees the same company revenue.
		const bobRevenue = await callTool(bob.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(bobRevenue.isError).toBeUndefined();
		expect((bobRevenue.structuredContent?.rows as { total_revenue: number }[])[0]?.total_revenue).toBe(777);

		// A different company sees 0 revenue — never Alice's 777.
		const carol = await signUpAndGetToken({ email: "carol@example.com", password: "password123!", name: "Carol" });
		const carolRevenue = await callTool(carol.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(carolRevenue.isError).toBeUndefined();
		expect((carolRevenue.structuredContent?.rows as { total_revenue: number }[])[0]?.total_revenue).toBe(0);
		expect(JSON.stringify(carolRevenue.structuredContent)).not.toContain("Auth Test");
	});

	it("enforces admin-only list_company_members and live role changes", async () => {
		const admin = await signUpAndGetToken({ email: "admin@example.com", password: "password123!", name: "Admin" });
		const member = await signUpAndGetToken({
			email: "member@example.com",
			password: "password123!",
			name: "Member",
			joinOrgId: admin.orgId,
			joinRole: "member",
		});
		expect(decodeJwtClaims(member.accessToken).orgId).toBe(admin.orgId);

		const adminList = await callTool(admin.accessToken, "list_company_members", {});
		expect(adminList.isError).toBeUndefined();
		const members = adminList.structuredContent?.members as { userId: string; role: string }[];
		expect(members.map((m) => m.userId)).toEqual(expect.arrayContaining([admin.userId, member.userId]));
		expect(members.every((m) => m)).toBe(true);

		const memberList = await callTool(member.accessToken, "list_company_members", {});
		expect(memberList.isError).toBe(true);
		expect(memberList.content?.[0]?.text).toContain("403");
		expect(memberList.content?.[0]?.text).toContain("admin");

		await env.DB.prepare(`UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?`)
			.bind("member", admin.orgId, admin.userId)
			.run();
		const demoted = await callTool(admin.accessToken, "list_company_members", {});
		expect(demoted.isError).toBe(true);
		expect(demoted.content?.[0]?.text).toContain("403");
	});

	it("refuses removed members on the next /mcp request", async () => {
		const admin = await signUpAndGetToken({ email: "owner@example.com", password: "password123!", name: "Owner" });
		const member = await signUpAndGetToken({
			email: "gone@example.com",
			password: "password123!",
			name: "Gone",
			joinOrgId: admin.orgId,
			joinRole: "member",
		});
		expect(decodeJwtClaims(member.accessToken).orgId).toBe(admin.orgId);

		const ok = await mcpPost(member.accessToken, "tools/list");
		expect(ok.status).toBe(200);

		await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(admin.orgId, member.userId).run();
		const removed = await mcpPost(member.accessToken, "tools/list");
		expect(removed.status).toBe(403);
		const body = (await removed.json()) as { error?: { message?: string } };
		expect(body.error?.message).toContain("not a member");
	});

	it("rejects or ignores orgId/userId arguments from the client and always scopes from the token", async () => {
		const a = await signUpAndGetToken({ email: "a@example.com", password: "password123!", name: "A" });
		const b = await signUpAndGetToken({ email: "b@example.com", password: "password123!", name: "B" });

		await seed777Sales(a.orgId);

		// Strict input schema refuses orgId on sales tools; even if stripped it could never read B's rows.
		const spoofed = await callTool(a.accessToken, "answer_business_question", {
			question: "total_revenue",
			orgId: b.orgId,
			userId: b.userId,
		});
		const sawOwnRevenue =
			spoofed.isError !== true &&
			(spoofed.structuredContent?.rows as { total_revenue: number }[] | undefined)?.[0]?.total_revenue === 777;
		expect(sawOwnRevenue || spoofed.isError === true).toBe(true);

		// A with spoofed orgId never reads B's data, and B without seed data sees 0.
		const bRevenue = await callTool(b.accessToken, "answer_business_question", { question: "total_revenue" });
		expect(bRevenue.isError).toBeUndefined();
		expect((bRevenue.structuredContent?.rows as { total_revenue: number }[])[0]?.total_revenue).toBe(0);
		expect(JSON.stringify(bRevenue.structuredContent)).not.toContain("777");
	});
});
