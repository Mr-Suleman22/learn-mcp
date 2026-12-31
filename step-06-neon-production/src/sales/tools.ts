import type { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { logAndSanitizeDbError } from "../db";
import {
	describeBusinessSchema,
	compareFlatAndNormalized,
	runBusinessQuestion,
	getSalesSummary,
	listOrders,
	parseOrderCursor,
	createOrder,
	OrderValidationError,
} from "./queries";
import {
	answerBusinessQuestionInputSchema,
	answerBusinessQuestionOutputSchema,
	compareDesignsInputSchema,
	compareDesignsOutputSchema,
	createOrderInputSchema,
	createOrderOutputSchema,
	describeSchemaInputSchema,
	describeSchemaOutputSchema,
	getSalesSummaryInputSchema,
	getSalesSummaryOutputSchema,
	listOrdersInputSchema,
	listOrdersOutputSchema,
} from "./schema";

export type SalesToolContext = {
	orgId: string;
	databaseUrl: string;
};

const READ_ONLY_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

function errorResult(message: string): CallToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

export function registerSalesTools(
	server: McpServer,
	ctx: SalesToolContext,
): void {
	server.registerTool(
		"describe_schema",
		{
			title: "Describe sales database schema",
			description:
				"List the five normalized business tables (customers, categories, products, orders, order_items) with their columns, types, primary keys, unique constraints and foreign-key links. Use before asking about structure or joins. Returns structure only — never sample rows — and never exposes another company's data.",
			inputSchema: describeSchemaInputSchema,
			outputSchema: describeSchemaOutputSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			try {
				const schema = await describeBusinessSchema(ctx);
				const fkCount = schema.tables.reduce((sum, t) => sum + t.foreignKeys.length, 0);
				return {
					content: [
						{
							type: "text",
							text: `public schema has ${schema.tables.length} business tables and ${fkCount} foreign-key relationships. No sample rows are included.`,
						},
					],
					structuredContent: { ...schema },
				};
			} catch (error) {
				return errorResult(`describe_schema failed. ${logAndSanitizeDbError("describe_schema", error)}`);
			}
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a business question",
			description:
				"Run one of ten named, fixed read-only sales questions against the 3NF Neon Postgres tables (total_revenue, monthly_revenue, top_products, top_customers, revenue_by_category, average_order_value, repeat_customers, revenue_by_city, recent_orders, products_without_sales). Never accepts raw SQL. Results always come only from the caller's verified company (org_id from the access token).",
			inputSchema: answerBusinessQuestionInputSchema,
			outputSchema: answerBusinessQuestionOutputSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ question }) => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			try {
				const rows = await runBusinessQuestion(ctx, question);
				return {
					content: [
						{
							type: "text",
							text: `${question} returned ${rows.length} row${rows.length === 1 ? "" : "s"} for your company.`,
						},
					],
					structuredContent: { question, rowCount: rows.length, rows },
				};
			} catch (error) {
				return errorResult(
					`answer_business_question failed for ${question}. ${logAndSanitizeDbError("answer_business_question", error)}`,
				);
			}
		},
	);

	server.registerTool(
		"list_orders",
		{
			title: "List orders with filters and cursor pagination",
			description:
				"Page through your company's orders newest first, with optional date range, customer (ID or exact name) and product (ID or exact name) filters. Returns a small page of order summaries plus an opaque nextCursor for the next page; pass that value as cursor to continue. Never accepts raw SQL or a company ID; results come only from your verified company.",
			inputSchema: listOrdersInputSchema,
			outputSchema: listOrdersOutputSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			if (input.cursor && !parseOrderCursor(input.cursor)) {
				return errorResult(
					"Invalid cursor. Pass the exact nextCursor string returned by the previous list_orders call, or omit cursor to start from the newest orders.",
				);
			}
			try {
				const page = await listOrders(ctx, input);
				return {
					content: [
						{
							type: "text",
							text: `${page.rows.length} order${page.rows.length === 1 ? "" : "s"}${page.hasMore ? " (more available)" : ""} for your company.`,
						},
					],
					structuredContent: page,
				};
			} catch (error) {
				return errorResult(`list_orders failed. ${logAndSanitizeDbError("list_orders", error)}`);
			}
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			title: "Get sales totals by month, product or customer",
			description:
				"Return compact sales totals grouped by month (up to 24 months), product (top 10) or customer (top 10), from the same fixed read-only queries behind answer_business_question. Use instead of listing every order when the user wants totals or rankings. Scoped to your verified company.",
			inputSchema: getSalesSummaryInputSchema,
			outputSchema: getSalesSummaryOutputSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ groupBy }) => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			try {
				const rows = await getSalesSummary(ctx, groupBy);
				return {
					content: [
						{
							type: "text",
							text: `${groupBy} summary returned ${rows.length} row${rows.length === 1 ? "" : "s"} for your company.`,
						},
					],
					structuredContent: { groupBy, rowCount: rows.length, rows },
				};
			} catch (error) {
				return errorResult(
					`get_sales_summary failed for ${groupBy}. ${logAndSanitizeDbError("get_sales_summary", error)}`,
				);
			}
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create an order and its line items",
			description:
				"Record a new order for an existing customer of your company, with one or more catalog products and positive integer quantities. Inserts the order header and all lines in one transaction, copying each product's current catalog price into unit_price. Returns a clear validation error if the customer or any product is missing; never accepts a company ID, user ID or price override.",
			inputSchema: createOrderInputSchema,
			outputSchema: createOrderOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (input) => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			try {
				const created = await createOrder(ctx, input);
				return {
					content: [
						{
							type: "text",
							text: `Created order ${created.orderId} with ${created.lineCount} line${created.lineCount === 1 ? "" : "s"} (total ${created.total.toFixed(2)}) for your company.`,
						},
					],
					structuredContent: created,
				};
			} catch (error) {
				if (error instanceof OrderValidationError) {
					return errorResult(`Could not create order: ${error.message} Please check the customer and product IDs and try again.`);
				}
				return errorResult(`create_order failed. ${logAndSanitizeDbError("create_order", error)}`);
			}
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare flat spreadsheet vs 3NF",
			description:
				"Run one fixed question (monthly_revenue, top_products, top_customers, revenue_by_city, average_order_value) on both staging.flat_sales (the original spreadsheet) and the normalized 3NF tables, and report where they differ plus concrete 1NF/2NF/3NF anomalies (multi-value cells, update/insert/delete anomalies) with counts and explanations. Read-only and scoped to your company.",
			inputSchema: compareDesignsInputSchema,
			outputSchema: compareDesignsOutputSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ question }) => {
			if (!ctx.databaseUrl) {
				return errorResult(
					"The sales database is not configured yet (DATABASE_URL is missing). Ask a company admin to set DATABASE_URL and apply migrations with npm run db:migrate.",
				);
			}
			try {
				const comparison = await compareFlatAndNormalized(ctx, question);
				const nonZeroAnomalies = comparison.anomalies.filter((a) => a.count > 0).length;
				return {
					content: [
						{
							type: "text",
							text:
								`${question}: flat revenue ${comparison.revenueCheck.flatRevenue.toFixed(2)} vs 3NF ${comparison.revenueCheck.normalizedRevenue.toFixed(2)}; ` +
								`naive single-cell SUM would lose ${comparison.revenueCheck.revenueLostByNaiveSum.toFixed(2)}. ` +
								`${comparison.differences.length} difference note(s), ${nonZeroAnomalies} anomaly type(s) found.`,
						},
					],
					structuredContent: { ...comparison },
				};
			} catch (error) {
				return errorResult(
					`compare_designs failed for ${question}. ${logAndSanitizeDbError("compare_designs", error)}`,
				);
			}
		},
	);
}
