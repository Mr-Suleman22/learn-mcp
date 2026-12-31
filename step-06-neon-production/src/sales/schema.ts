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

export const isoDateSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use a calendar date in YYYY-MM-DD format.")
	.refine((value) => {
		const parsed = new Date(`${value}T00:00:00Z`);
		return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
	}, "Use a real calendar date in YYYY-MM-DD format.");

export const listOrdersInputSchema = z
	.object({
		dateFrom: isoDateSchema
			.optional()
			.describe("Only orders on or after this date (YYYY-MM-DD)."),
		dateTo: isoDateSchema
			.optional()
			.describe("Only orders on or before this date (YYYY-MM-DD)."),
		customer: z
			.string()
			.trim()
			.min(1)
			.max(120)
			.optional()
			.describe("Customer ID or exact customer name to filter by."),
		product: z
			.string()
			.trim()
			.min(1)
			.max(120)
			.optional()
			.describe("Product ID or exact product name to filter by."),
		limit: z
			.number()
			.int()
			.min(1)
			.max(50)
			.default(20)
			.describe("Maximum orders per page (1 to 50, default 20)."),
		cursor: z
			.string()
			.min(1)
			.max(256)
			.optional()
			.describe("Opaque nextCursor from the previous list_orders page."),
	})
	.strict()
	.refine((value) => !value.dateFrom || !value.dateTo || value.dateFrom <= value.dateTo, {
		message: "dateFrom must be on or before dateTo.",
		path: ["dateFrom"],
	});
export type ListOrdersInput = z.infer<typeof listOrdersInputSchema>;

export const orderRowSchema = z.object({
	order_id: z.string(),
	order_date: z.string(),
	customer_id: z.string(),
	customer_name: z.string(),
	city: z.string(),
	line_count: z.number().int().nonnegative(),
	order_total: z.number(),
});
export const listOrdersOutputSchema = z.object({
	rows: z.array(orderRowSchema),
	nextCursor: z.string().nullable(),
	hasMore: z.boolean(),
});

export const scalarValueSchema = z.union([z.string(), z.number(), z.null()]);
export const queryRowSchema = z.record(z.string(), scalarValueSchema);
export const queryRowsSchema = z.array(queryRowSchema);
export type ScalarValue = z.infer<typeof scalarValueSchema>;
export type QueryRow = z.infer<typeof queryRowSchema>;

export const salesSummaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SalesSummaryGroupBy = z.infer<typeof salesSummaryGroupBySchema>;
export const getSalesSummaryInputSchema = z
	.object({
		groupBy: salesSummaryGroupBySchema.describe(
			"Group totals by month, product or customer.",
		),
	})
	.strict();
export const getSalesSummaryOutputSchema = z.object({
	groupBy: salesSummaryGroupBySchema,
	rowCount: z.number().int().nonnegative(),
	rows: queryRowsSchema,
});

export const createOrderInputSchema = z
	.object({
		orderId: z
			.string()
			.trim()
			.regex(/^[A-Za-z0-9_-]{1,80}$/, "Use 1 to 80 letters, digits, underscores or hyphens.")
			.optional()
			.describe("Optional order ID; a UUID is generated when omitted."),
		orderDate: isoDateSchema
			.optional()
			.describe("Order date (YYYY-MM-DD); defaults to today in UTC."),
		customerId: z
			.string()
			.trim()
			.min(1)
			.max(120)
			.describe("ID of an existing customer in your company."),
		items: z
			.array(
				z
					.object({
						productId: z.string().trim().min(1).max(120),
						quantity: z.number().int().min(1).max(10_000),
					})
					.strict(),
			)
			.min(1)
			.max(50)
			.describe("Order lines: product ID and positive whole-number quantity."),
	})
	.strict();
export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;

export const createOrderOutputSchema = z.object({
	orderId: z.string(),
	orderDate: z.string(),
	customerId: z.string(),
	lineCount: z.number().int().positive(),
	total: z.number().nonnegative(),
});
export type CreateOrderResult = z.infer<typeof createOrderOutputSchema>;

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
