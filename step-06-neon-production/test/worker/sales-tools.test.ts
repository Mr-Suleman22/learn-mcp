import { env } from "cloudflare:test";
import { inject } from "vitest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	ensureMigrations,
	fetchWorker,
	resetDb,
	signUpAndGetToken,
	testEnv,
} from "../helpers";
import {
	A_EXPECTED,
	A_MARKERS,
	B_EXPECTED,
	B_MARKERS,
	ORG_A,
	ORG_B,
} from "../fixtures";
import { withClient } from "../../src/db";
import { BUSINESS_TABLES_ORDER } from "../../src/sales/table-order";
import {
	businessQuestionSchema,
	compareQuestionSchema,
	answerBusinessQuestionOutputSchema,
	compareDesignsOutputSchema,
	describeSchemaOutputSchema,
	listOrdersOutputSchema,
	getSalesSummaryOutputSchema,
	salesSummaryGroupBySchema,
	createOrderOutputSchema,
} from "../../src/sales/schema";
import { slug60 } from "../../scripts/demo-data.mjs";

type JsonRpcMessage = {
	jsonrpc: "2.0";
	id?: string | number | null;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolResult = {
	content?: { type: string; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

async function mcpPost(
	token: string | null,
	method: string,
	params: Record<string, unknown> = {},
) {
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

async function callToolRpc(token: string, name: string, args: Record<string, unknown> = {}) {
	const res = await mcpPost(token, "tools/call", { name, arguments: args });
	expect(res.status).toBe(200);
	return readRpc(res);
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
	const rpc = await callToolRpc(token, name, args);
	expect(rpc.error, `Unexpected JSON-RPC error for ${name}: ${JSON.stringify(rpc.error)}`).toBeUndefined();
	const result = rpc.result as ToolResult;
	expect(result).toBeDefined();
	return result;
}

function expectToolRejected(rpc: JsonRpcMessage) {
	if (rpc.error) {
		expect(rpc.error.code).toBe(-32602);
	} else {
		expect(rpc.result).toBeDefined();
		expect((rpc.result as ToolResult).isError).toBe(true);
	}
}

function expectNoMarkers(value: unknown, markers: string[]) {
	const serialized = JSON.stringify(value);
	for (const marker of markers) {
		expect(serialized.includes(marker), `Expected serialized result NOT to contain "${marker}", got: ${serialized.slice(0, 600)}`).toBe(false);
	}
}

async function ensureD1Organization(orgId: string, name: string) {
	await env.DB.prepare(
		`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)
		 ON CONFLICT (id) DO NOTHING`,
	)
		.bind(orgId, name, `slug-${orgId}`, new Date().toISOString())
		.run();
}

async function signInToOrg(email: string, orgId: string, orgName: string) {
	await ensureD1Organization(orgId, orgName);
	return signUpAndGetToken({
		email,
		password: "password123!",
		name: email.split("@")[0] ?? "User",
		joinOrgId: orgId,
		joinRole: "member",
	});
}

beforeAll(async () => {
	await ensureMigrations();
});

beforeEach(async () => {
	await resetDb();
});

describe("Step 5 sales MCP server (workerd, real Postgres on throwaway Neon test branch)", () => {
	it("drops KV notes binding, points DATABASE_URL at the run test branch, and keeps D1 auth-only", async () => {
		const e = env as Record<string, unknown>;
		expect(e.NOTES).toBeUndefined();
		expect(testEnv().DATABASE_URL).toBe(inject("testDatabaseUrl"));
		expect(testEnv().DATABASE_URL).not.toBe("");
		expect(testEnv().DATABASE_URL.includes("-pooler.")).toBe(true);

		const tables = await env.DB.prepare(
			`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
		).all<{ name: string }>();
		const names = tables.results.map((r) => r.name);
		for (const businessTable of BUSINESS_TABLES_ORDER) {
			expect(names).not.toContain(businessTable);
		}
		expect(names).toEqual(expect.arrayContaining(["user", "session", "member", "organization"]));
	});

	it("lists exactly four read-only tools (3 sales + list_company_members) and no notes resources or prompts", async () => {
		const userA = await signInToOrg("a-tools@example.test", ORG_A, "Org A Tools");
		const listRes = await mcpPost(userA.accessToken, "tools/list");
		expect(listRes.status).toBe(200);
		const listRpc = await readRpc(listRes);
		const tools = (listRpc.result?.tools as Array<Record<string, unknown>>) ?? [];
		const names = tools.map((t) => t.name).sort();
		expect(names).toEqual([
			"answer_business_question",
			"compare_designs",
			"describe_schema",
			"list_company_members",
		]);

		for (const tool of tools) {
			const annotations = tool.annotations as Record<string, unknown>;
			expect(annotations.readOnlyHint).toBe(true);
			expect(annotations.destructiveHint).toBe(false);
			expect(annotations.idempotentHint).toBe(true);
			expect(annotations.openWorldHint).toBe(false);
			if (tool.name !== "list_company_members") {
				const inputSchema = tool.inputSchema as { properties?: Record<string, unknown> };
				expect(inputSchema.properties ?? {}).not.toHaveProperty("orgId");
				expect(inputSchema.properties ?? {}).not.toHaveProperty("userId");
			}
		}

		const resList = await mcpPost(userA.accessToken, "resources/list");
		const resRpc = await readRpc(resList);
		if (resRpc.error) {
			expect(resRpc.error.code).toBe(-32601);
		} else {
			expect(resRpc.result?.resources ?? []).toEqual([]);
		}
		const promptList = await mcpPost(userA.accessToken, "prompts/list");
		const promptRpc = await readRpc(promptList);
		if (promptRpc.error) {
			expect(promptRpc.error.code).toBe(-32601);
		} else {
			expect(promptRpc.result?.prompts ?? []).toEqual([]);
		}
	});

	it("describe_schema returns the 5 org-scoped tables with composite keys and no sample rows", async () => {
		const userA = await signInToOrg("a-schema@example.test", ORG_A, "Org A Schema");
		const result = await callTool(userA.accessToken, "describe_schema", {});
		expect(result.isError).toBeUndefined();
		const parsed = describeSchemaOutputSchema.safeParse(result.structuredContent);
		expect(parsed.success).toBe(true);
		if (!parsed.success) return;

		expect(parsed.data.schema).toBe("public");
		expect(parsed.data.tables.map((t) => t.name)).toEqual([...BUSINESS_TABLES_ORDER]);

		let fkTotal = 0;
		for (const table of parsed.data.tables) {
			expect(table.primaryKey[0]).toBe("org_id");
			expect(table.primaryKey.length).toBeGreaterThan(1);
			const orgCol = table.columns.find((c) => c.name === "org_id");
			expect(orgCol?.nullable).toBe(false);
			for (const uq of table.uniqueConstraints) {
				expect(uq).toContain("org_id");
			}
			for (const fk of table.foreignKeys) {
				fkTotal += 1;
				expect(fk.columns[0]).toBe("org_id");
				expect(fk.referencedColumns[0]).toBe("org_id");
			}
		}
		expect(fkTotal).toBe(4);

		const products = parsed.data.tables.find((t) => t.name === "products");
		expect(products?.columns.find((c) => c.name === "price")?.type).toBe("numeric(12,2)");
		const items = parsed.data.tables.find((t) => t.name === "order_items");
		expect(items?.primaryKey).toEqual(["org_id", "order_id", "line_no"]);
		expect(items?.columns.find((c) => c.name === "unit_price")?.type).toBe("numeric(12,2)");

		// Structure only — never leaks rows from any company.
		expectNoMarkers(result.structuredContent, A_MARKERS.filter((m) => m !== "alpha"));
		expectNoMarkers(result.structuredContent, B_MARKERS);
		expect(JSON.stringify(result.structuredContent)).not.toContain("A4 Notebook");
		expect(JSON.stringify(result.structuredContent)).not.toContain("City Mart");
	});

	it("answers all ten named business questions for Company A with exact hand-computed oracles", async () => {
		const userA = await signInToOrg("a-q@example.test", ORG_A, "Org A Questions");
		const byQuestion: Record<string, Record<string, unknown>[]> = {};
		for (const q of businessQuestionSchema.options) {
			const result = await callTool(userA.accessToken, "answer_business_question", { question: q });
			expect(result.isError).toBeUndefined();
			const parsed = answerBusinessQuestionOutputSchema.safeParse(result.structuredContent);
			expect(parsed.success, `Zod output validation failed for ${q}`).toBe(true);
			if (parsed.success) {
				expect(parsed.data.question).toBe(q);
				expect(parsed.data.rowCount).toBe(parsed.data.rows.length);
				byQuestion[q] = parsed.data.rows;
			}
		}

		expect(byQuestion.total_revenue).toEqual([
			{ order_count: A_EXPECTED.orderCount, total_revenue: A_EXPECTED.totalRevenue, units_sold: A_EXPECTED.unitsSold },
		]);
		expect(byQuestion.monthly_revenue).toEqual(A_EXPECTED.monthly);

		expect(byQuestion.top_products.map((r) => r.product_id)).toEqual(A_EXPECTED.topProductIds);
		expect(byQuestion.top_products.map((r) => r.revenue)).toEqual([300, 280, 0]);
		expect(byQuestion.top_products.map((r) => r.units_sold)).toEqual([3, 7, 0]);

		expect(byQuestion.top_customers.map((r) => r.customer_name)).toEqual(A_EXPECTED.topCustomerNames);
		expect(byQuestion.top_customers.map((r) => r.total_spent)).toEqual([420, 160]);
		expect(byQuestion.top_customers.map((r) => r.city)).toEqual(["Alpha City North", "Alpha City South"]);

		expect(byQuestion.average_order_value?.[0]?.order_count).toBe(3);
		expect(Number(byQuestion.average_order_value?.[0]?.average_order_value)).toBeCloseTo(580 / 3, 8);
		expect(byQuestion.average_order_value?.[0]?.total_revenue).toBe(580);

		expect(byQuestion.repeat_customers).toEqual([
			{ customers_with_orders: 2, one_time_customers: 1, repeat_customers: 1 },
		]);
		expect(byQuestion.revenue_by_city).toEqual([
			{ city: "Alpha City North", order_count: 2, revenue: 420 },
			{ city: "Alpha City South", order_count: 1, revenue: 160 },
		]);
		expect(byQuestion.recent_orders.map((r) => r.order_id)).toEqual(["a-ord-3", "a-ord-2", "a-ord-1"]);
		expect(byQuestion.recent_orders.map((r) => r.order_date)).toEqual(["2026-11-02", "2026-10-20", "2026-10-05"]);
		expect(byQuestion.recent_orders.map((r) => r.order_total)).toEqual([160, 100, 320]);

		expect(byQuestion.products_without_sales).toHaveLength(1);
		expect(byQuestion.products_without_sales?.[0]).toMatchObject({
			product_id: "alpha-unused-gasket",
			catalog_price: 12.5,
		});

		// Every category question row belongs to Company A's single category.
		expect(byQuestion.revenue_by_category).toEqual([
			{ category_id: "alpha-industrial", category_name: "Alpha Industrial", units_sold: 10, revenue: 580 },
		]);
	});

	it("cross-checks tool answers against an independent pg query from workerd", async () => {
		const userA = await signInToOrg("a-cross@example.test", ORG_A, "Org A Cross Check");
		const result = await callTool(userA.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(result.isError).toBeUndefined();

		const runUrl = inject("testDatabaseUrl");
		const direct = await withClient(runUrl, (client) =>
			client.query(
				`SELECT COUNT(DISTINCT o.order_id)::int AS oc,
				        COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS rev,
				        COALESCE(SUM(oi.quantity), 0)::int AS units
				 FROM public.orders o
				 LEFT JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
				 WHERE o.org_id = $1`,
				[ORG_A],
			),
		);
		expect(result.structuredContent?.rows).toEqual([
			{
				order_count: direct.rows[0].oc,
				total_revenue: direct.rows[0].rev,
				units_sold: direct.rows[0].units,
			},
		]);
	});

	it("compares flat vs normalized designs with exact revenueCheck and anomaly counts", async () => {
		const userA = await signInToOrg("a-cmp@example.test", ORG_A, "Org A Compare");
		for (const q of compareQuestionSchema.options) {
			const result = await callTool(userA.accessToken, "compare_designs", { question: q });
			expect(result.isError).toBeUndefined();
			const parsed = compareDesignsOutputSchema.safeParse(result.structuredContent);
			expect(parsed.success, `compare_designs Zod failed for ${q}`).toBe(true);
			if (!parsed.success) continue;
			const data = parsed.data;
			expect(data.question).toBe(q);
			expect(data.revenueCheck).toEqual(A_EXPECTED.compareRevenueCheck);
			expect(data.differences.length).toBeGreaterThan(0);
			expect(data.anomalies.map((a) => a.kind).sort()).toEqual([
				"customers_with_multiple_cities",
				"customers_with_multiple_names",
				"customers_with_single_order",
				"multi_value_rows",
				"unsold_catalog_products",
			]);
			for (const anomaly of data.anomalies) {
				const expectedCount =
					A_EXPECTED.anomalyCounts[anomaly.kind as keyof typeof A_EXPECTED.anomalyCounts];
				expect(anomaly.count).toBe(expectedCount);
				expect(anomaly.explanation.length).toBeGreaterThan(20);
			}
			expectNoMarkers(data, B_MARKERS);
		}

		const byName = await callTool(userA.accessToken, "compare_designs", {
			question: "top_customers",
		});
		const byNameData = byName.structuredContent as {
			flat: { customer_name: string; total_spent: number }[];
			normalized: { customer_name: string; total_spent: number }[];
			differences: string[];
		};
		expect(byNameData.differences.join(" ")).toContain("Alpha Contoso Branch");
		expect(byNameData.normalized.map((r) => r.customer_name)).not.toContain("Alpha Contoso Branch");

		const byCity = await callTool(userA.accessToken, "compare_designs", {
			question: "revenue_by_city",
		});
		const byCityData = byCity.structuredContent as {
			flat: { city: string; revenue: number }[];
			normalized: { city: string; revenue: number }[];
			differences: string[];
		};
		expect(byCityData.flat.find((r) => r.city === "Old Alpha Town")?.revenue).toBe(100);
		expect(byCityData.normalized.find((r) => r.city === "Old Alpha Town")).toBeUndefined();
	});

	it("rejects raw SQL strings and model-supplied orgId (strict Zod input) without touching tables", async () => {
		const userA = await signInToOrg("a-sec@example.test", ORG_A, "Org A Security");
		const userB = await signInToOrg("b-sec@example.test", ORG_B, "Org B Security");

		const badQuestions = [
			"SELECT * FROM public.orders",
			"DROP TABLE public.orders",
			"total_revenue; SELECT pg_sleep(5)",
			"",
		];
		for (const q of badQuestions) {
			const rpc = await callToolRpc(userA.accessToken, "answer_business_question", { question: q });
			expectToolRejected(rpc);
			expectNoMarkers(rpc, A_MARKERS);
			expectNoMarkers(rpc, B_MARKERS);
		}

		// Model tries to pass another company's orgId -> strict schema refuses, and never leaks B.
		const spoofAnswer = await callToolRpc(userA.accessToken, "answer_business_question", {
			question: "total_revenue",
			orgId: ORG_B,
		});
		expectToolRejected(spoofAnswer);
		expectNoMarkers(spoofAnswer, B_MARKERS);

		const spoofCompare = await callToolRpc(userA.accessToken, "compare_designs", {
			question: "top_customers",
			orgId: ORG_B,
		});
		expectToolRejected(spoofCompare);
		expectNoMarkers(spoofCompare, B_MARKERS);

		const spoofSchema = await callToolRpc(userA.accessToken, "describe_schema", {
			orgId: ORG_B,
		});
		expectToolRejected(spoofSchema);
		expectNoMarkers(spoofSchema, B_MARKERS);

		// Even if a non-strict tool strips extra keys, tenant still comes from the verified token.
		const members = await callTool(userA.accessToken, "list_company_members", { orgId: ORG_B });
		const memberJson = JSON.stringify(members.structuredContent);
		expect(memberJson).toContain("a-sec@example.test");
		expect(memberJson).not.toContain("b-sec@example.test");

		// Data and schema are completely intact after rejected attempts.
		const after = await callTool(userA.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(after.structuredContent?.rows).toEqual([
			{ order_count: 3, total_revenue: 580, units_sold: 10 },
		]);
	});

	it("isolates every sales question and comparison by company and hides all data from a brand-new empty company", async () => {
		const userA = await signInToOrg("iso-a@example.test", ORG_A, "Org A Isolation");
		const userB = await signInToOrg("iso-b@example.test", ORG_B, "Org B Isolation");
		const freshUser = await signUpAndGetToken({
			email: "fresh-company@example.test",
			password: "password123!",
			name: "Fresh Company Owner",
		});

		for (const q of businessQuestionSchema.options) {
			const a = await callTool(userA.accessToken, "answer_business_question", { question: q });
			const b = await callTool(userB.accessToken, "answer_business_question", { question: q });
			const fresh = await callTool(freshUser.accessToken, "answer_business_question", { question: q });
			expect(a.isError).toBeUndefined();
			expect(b.isError).toBeUndefined();
			expect(fresh.isError).toBeUndefined();

			expectNoMarkers(a.structuredContent, B_MARKERS);
			expectNoMarkers(b.structuredContent, A_MARKERS);
			expectNoMarkers(fresh.structuredContent, [...A_MARKERS, ...B_MARKERS]);
		}

		for (const q of compareQuestionSchema.options) {
			const a = await callTool(userA.accessToken, "compare_designs", { question: q });
			const b = await callTool(userB.accessToken, "compare_designs", { question: q });
			expect(a.isError).toBeUndefined();
			expect(b.isError).toBeUndefined();
			expectNoMarkers(a.structuredContent, B_MARKERS);
			expectNoMarkers(b.structuredContent, A_MARKERS);
		}

		const bTotal = await callTool(userB.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(bTotal.structuredContent?.rows).toEqual([
			{ order_count: B_EXPECTED.orderCount, total_revenue: B_EXPECTED.totalRevenue, units_sold: B_EXPECTED.unitsSold },
		]);

		const bUnsold = await callTool(userB.accessToken, "answer_business_question", {
			question: "products_without_sales",
		});
		expect(bUnsold.structuredContent?.rows).toEqual([]);

		// Brand-new company also has 0 rows on every non-aggregate question and zero anomalies.
		const freshProducts = await callTool(freshUser.accessToken, "answer_business_question", {
			question: "top_products",
		});
		expect(freshProducts.structuredContent?.rows).toEqual([]);
	});

	it("pages list_orders with cursor pagination and applies date, customer and product filters", async () => {
		const userA = await signInToOrg("a-list@example.test", ORG_A, "Org A List");

		const first = await callTool(userA.accessToken, "list_orders", { limit: 2 });
		expect(first.isError).toBeUndefined();
		const parsedFirst = listOrdersOutputSchema.safeParse(first.structuredContent);
		expect(parsedFirst.success).toBe(true);
		if (!parsedFirst.success) return;
		expect(parsedFirst.data.rows.map((r) => r.order_id)).toEqual(["a-ord-3", "a-ord-2"]);
		expect(parsedFirst.data.rows[0]).toMatchObject({
			order_date: "2026-11-02",
			customer_name: "Alpha Fabrikam Shop",
			line_count: 1,
			order_total: 160,
		});
		expect(parsedFirst.data.hasMore).toBe(true);
		expect(parsedFirst.data.nextCursor).toBeTruthy();

		const second = await callTool(userA.accessToken, "list_orders", {
			limit: 2,
			cursor: parsedFirst.data.nextCursor ?? undefined,
		});
		expect(second.isError).toBeUndefined();
		const parsedSecond = listOrdersOutputSchema.safeParse(second.structuredContent);
		expect(parsedSecond.success).toBe(true);
		if (!parsedSecond.success) return;
		expect(parsedSecond.data.rows.map((r) => r.order_id)).toEqual(["a-ord-1"]);
		expect(parsedSecond.data.rows[0].order_total).toBe(320);
		expect(parsedSecond.data.hasMore).toBe(false);
		expect(parsedSecond.data.nextCursor).toBeNull();
		expectNoMarkers(parsedSecond.data, B_MARKERS);

		const byDate = await callTool(userA.accessToken, "list_orders", {
			dateFrom: "2026-10-20",
			dateTo: "2026-10-31",
		});
		expect((byDate.structuredContent as { rows: { order_id: string }[] }).rows.map((r) => r.order_id)).toEqual([
			"a-ord-2",
		]);

		const byCustomer = await callTool(userA.accessToken, "list_orders", {
			customer: "Alpha Contoso Retail",
		});
		expect(
			(byCustomer.structuredContent as { rows: { order_id: string }[] }).rows.map((r) => r.order_id),
		).toEqual(["a-ord-2", "a-ord-1"]);

		const byProduct = await callTool(userA.accessToken, "list_orders", {
			product: "alpha-steel-gear",
		});
		expect(
			(byProduct.structuredContent as { rows: { order_id: string }[] }).rows.map((r) => r.order_id),
		).toEqual(["a-ord-3", "a-ord-1"]);

		const badCursor = await callToolRpc(userA.accessToken, "list_orders", {
			cursor: "not-a-real-cursor",
		});
		expect(badCursor.result).toMatchObject({ isError: true });

		const spoof = await callToolRpc(userA.accessToken, "list_orders", { orgId: ORG_B });
		expectToolRejected(spoof);
	});

	it("returns compact get_sales_summary rows reusing the fixed answer_business_question queries", async () => {
		const userA = await signInToOrg("a-summary@example.test", ORG_A, "Org A Summary");
		const userB = await signInToOrg("b-summary@example.test", ORG_B, "Org B Summary");

		for (const groupBy of salesSummaryGroupBySchema.options) {
			const a = await callTool(userA.accessToken, "get_sales_summary", { groupBy });
			const b = await callTool(userB.accessToken, "get_sales_summary", { groupBy });
			expect(a.isError).toBeUndefined();
			expect(b.isError).toBeUndefined();
			const parsedA = getSalesSummaryOutputSchema.safeParse(a.structuredContent);
			expect(parsedA.success, `get_sales_summary Zod failed for ${groupBy}`).toBe(true);
			if (!parsedA.success) continue;
			expect(parsedA.data.groupBy).toBe(groupBy);
			expect(parsedA.data.rowCount).toBe(parsedA.data.rows.length);
			expect(parsedA.data.rows.length).toBeLessThanOrEqual(24);
			expectNoMarkers(parsedA.data, B_MARKERS);
			expectNoMarkers(b.structuredContent, A_MARKERS);

			const expectedQuestion =
				groupBy === "month"
					? "monthly_revenue"
					: groupBy === "product"
						? "top_products"
						: "top_customers";
			const direct = await callTool(userA.accessToken, "answer_business_question", {
				question: expectedQuestion,
			});
			expect(parsedA.data.rows).toEqual(direct.structuredContent?.rows);
		}

		const spoof = await callToolRpc(userA.accessToken, "get_sales_summary", {
			groupBy: "month",
			orgId: ORG_B,
		});
		expectToolRejected(spoof);
	});

	it("creates an order and its items in one transaction using current catalog prices", async () => {
		const userA = await signInToOrg("a-create@example.test", ORG_A, "Org A Create");
		const userB = await signInToOrg("b-create@example.test", ORG_B, "Org B Create");
		const customerId = slug60("alpha-buyer@alpha.example");

		const created = await callTool(userA.accessToken, "create_order", {
			orderId: "a-created-1",
			orderDate: "2026-12-15",
			customerId,
			items: [
				{ productId: "alpha-hydraulic-pump", quantity: 2 },
				{ productId: "alpha-steel-gear", quantity: 3 },
			],
		});
		expect(created.isError).toBeUndefined();
		const parsed = createOrderOutputSchema.safeParse(created.structuredContent);
		expect(parsed.success).toBe(true);
		if (parsed.success) {
			expect(parsed.data).toEqual({
				orderId: "a-created-1",
				orderDate: "2026-12-15",
				customerId,
				lineCount: 2,
				total: 320,
			});
		}
		expectNoMarkers(created.structuredContent, B_MARKERS);

		const lines = await withClient(inject("testDatabaseUrl"), (client) =>
			client.query(
				`SELECT line_no, product_id, quantity, unit_price::text AS unit_price
				 FROM public.order_items
				 WHERE org_id = $1 AND order_id = $2 ORDER BY line_no`,
				[ORG_A, "a-created-1"],
			),
		);
		expect(lines.rows).toEqual([
			{ line_no: 1, product_id: "alpha-hydraulic-pump", quantity: 2, unit_price: "100.00" },
			{ line_no: 2, product_id: "alpha-steel-gear", quantity: 3, unit_price: "40.00" },
		]);

		const totalRevenue = await callTool(userA.accessToken, "answer_business_question", {
			question: "total_revenue",
		});
		expect(totalRevenue.structuredContent?.rows).toEqual([
			{ order_count: 4, total_revenue: 900, units_sold: 15 },
		]);

		const badProduct = await callTool(userA.accessToken, "create_order", {
			orderId: "a-created-rollback",
			customerId,
			items: [
				{ productId: "alpha-hydraulic-pump", quantity: 1 },
				{ productId: "does-not-exist", quantity: 1 },
			],
		});
		expect(badProduct.isError).toBe(true);
		expect(String(badProduct.content?.[0]?.text)).toContain("was not found");
		const orphan = await withClient(inject("testDatabaseUrl"), (client) =>
			client.query(
				"SELECT 1 FROM public.orders WHERE org_id = $1 AND order_id = $2",
				[ORG_A, "a-created-rollback"],
			),
		);
		expect(orphan.rowCount).toBe(0);

		for (const [description, args] of [
			["empty items", { orderId: "a-bad-1", customerId, items: [] }],
			["zero quantity", { orderId: "a-bad-2", customerId, items: [{ productId: "alpha-steel-gear", quantity: 0 }] }],
			["invalid date", { orderId: "a-bad-3", orderDate: "2026-02-30", customerId, items: [{ productId: "alpha-steel-gear", quantity: 1 }] }],
			["missing customer", { orderId: "a-bad-4", customerId: "nobody", items: [{ productId: "alpha-steel-gear", quantity: 1 }] }],
			["duplicate order", { orderId: "a-created-1", customerId, items: [{ productId: "alpha-steel-gear", quantity: 1 }] }],
		] as const) {
			const rpc = await callToolRpc(userA.accessToken, "create_order", args);
			expect(rpc.result, description).toMatchObject({ isError: true });
		}

		const spoof = await callToolRpc(userA.accessToken, "create_order", {
			orderId: "a-bad-org",
			customerId,
			items: [{ productId: "alpha-steel-gear", quantity: 1 }],
			orgId: ORG_B,
		});
		expectToolRejected(spoof);

		const crossTenant = await callTool(userB.accessToken, "create_order", {
			orderId: "b-cross-1",
			customerId,
			items: [{ productId: "alpha-steel-gear", quantity: 1 }],
		});
		expect(crossTenant.isError).toBe(true);
		expect(String(crossTenant.content?.[0]?.text)).toContain("Customer not found for your company.");
		expectNoMarkers(crossTenant, A_MARKERS);
	});

	it("returns identical not-found errors for missing rows and another company's rows", async () => {
		const userA = await signInToOrg("a-errors@example.test", ORG_A, "Org A Errors");
		const base = {
			orderDate: "2026-12-16",
			items: [{ productId: "alpha-steel-gear", quantity: 1 }],
		};

		const missingCustomer = await callTool(userA.accessToken, "create_order", {
			...base,
			orderId: "a-err-missing-customer",
			customerId: "does-not-exist",
		});
		const otherCompanyCustomer = await callTool(userA.accessToken, "create_order", {
			...base,
			orderId: "a-err-other-customer",
			customerId: slug60("contact@beta-umbrella.example"),
		});
		expect(missingCustomer.isError).toBe(true);
		expect(otherCompanyCustomer.isError).toBe(true);
		expect(String(otherCompanyCustomer.content?.[0]?.text)).toBe(
			String(missingCustomer.content?.[0]?.text),
		);
		expectNoMarkers(otherCompanyCustomer, B_MARKERS);

		const customerId = slug60("alpha-buyer@alpha.example");
		const missingProduct = await callTool(userA.accessToken, "create_order", {
			orderDate: base.orderDate,
			customerId,
			orderId: "a-err-missing-product",
			items: [{ productId: "does-not-exist", quantity: 1 }],
		});
		const otherCompanyProduct = await callTool(userA.accessToken, "create_order", {
			orderDate: base.orderDate,
			customerId,
			orderId: "a-err-other-product",
			items: [{ productId: "beta-titanium-propeller", quantity: 1 }],
		});
		expect(missingProduct.isError).toBe(true);
		expect(otherCompanyProduct.isError).toBe(true);
		expect(String(otherCompanyProduct.content?.[0]?.text)).toBe(
			String(missingProduct.content?.[0]?.text),
		);
		expectNoMarkers(otherCompanyProduct, B_MARKERS);
	});
});
