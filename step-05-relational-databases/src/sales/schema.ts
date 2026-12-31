import { z } from "zod";

// Every input schema is strict so a model-supplied orgId, userId or SQL string is
// rejected at validation time. The company always comes from the verified token (ctx.orgId).
export const businessQuestionSchema = z.enum([
	"total_revenue",
	"monthly_revenue",
	"top_products",
	"top_customers",
	"revenue_by_category",
	"average_order_value",
	"repeat_customers",
	"revenue_by_city",
	"recent_orders",
	"products_without_sales",
]);
export type BusinessQuestion = z.infer<typeof businessQuestionSchema>;

export const compareQuestionSchema = z.enum([
	"monthly_revenue",
	"top_products",
	"top_customers",
	"revenue_by_city",
	"average_order_value",
]);
export type CompareQuestion = z.infer<typeof compareQuestionSchema>;

export const scalarValueSchema = z.union([z.string(), z.number(), z.null()]);
export const queryRowSchema = z.record(z.string(), scalarValueSchema);
export const queryRowsSchema = z.array(queryRowSchema);
export type ScalarValue = z.infer<typeof scalarValueSchema>;
export type QueryRow = z.infer<typeof queryRowSchema>;

export const describeSchemaInputSchema = z.object({}).strict();
export const describeSchemaOutputSchema = z.object({
	schema: z.literal("public"),
	tables: z.array(
		z.object({
			name: z.string(),
			columns: z.array(
				z.object({
					name: z.string(),
					type: z.string(),
					nullable: z.boolean(),
				}),
			),
			primaryKey: z.array(z.string()),
			uniqueConstraints: z.array(z.array(z.string())),
			foreignKeys: z.array(
				z.object({
					name: z.string(),
					columns: z.array(z.string()),
					referencedTable: z.string(),
					referencedColumns: z.array(z.string()),
				}),
			),
		}),
	),
});

export const answerBusinessQuestionInputSchema = z
	.object({
		question: businessQuestionSchema.describe(
			"One of ten fixed sales questions. Raw SQL is never accepted; the company is taken from your signed-in session.",
		),
	})
	.strict();
export const answerBusinessQuestionOutputSchema = z.object({
	question: businessQuestionSchema,
	rowCount: z.number().int().nonnegative(),
	rows: queryRowsSchema,
});

export const compareDesignsInputSchema = z
	.object({
		question: compareQuestionSchema.describe(
			"Question to run on both staging.flat_sales (the spreadsheet) and the 3NF tables.",
		),
	})
	.strict();
export const compareDesignsOutputSchema = z.object({
	question: compareQuestionSchema,
	flat: queryRowsSchema,
	normalized: queryRowsSchema,
	revenueCheck: z.object({
		flatRevenue: z.number(),
		normalizedRevenue: z.number(),
		naiveSingleCellRevenue: z.number(),
		revenueLostByNaiveSum: z.number(),
	}),
	differences: z.array(z.string()),
	anomalies: z.array(
		z.object({
			kind: z.string(),
			count: z.number().int().nonnegative(),
			explanation: z.string(),
		}),
	),
});
