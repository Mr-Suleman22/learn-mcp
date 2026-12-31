import type { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { logAndSanitizeDbError } from "../db";
import {
	describeBusinessSchema,
	compareFlatAndNormalized,
	runBusinessQuestion,
} from "./queries";
import {
	answerBusinessQuestionInputSchema,
	answerBusinessQuestionOutputSchema,
	compareDesignsInputSchema,
	compareDesignsOutputSchema,
	describeSchemaInputSchema,
	describeSchemaOutputSchema,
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
				const schema = await describeBusinessSchema(ctx.databaseUrl);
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
				const rows = await runBusinessQuestion(ctx.databaseUrl, ctx.orgId, question);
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
				const comparison = await compareFlatAndNormalized(
					ctx.databaseUrl,
					ctx.orgId,
					question,
				);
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
