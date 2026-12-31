import { randomUUID } from "node:crypto";
import type {
	BusinessQuestion,
	CompareQuestion,
	CreateOrderInput,
	CreateOrderResult,
	ListOrdersInput,
	QueryRow,
	SalesSummaryGroupBy,
	ScalarValue,
} from "./schema";
import { BUSINESS_TABLES_ORDER } from "./table-order";
import { forTenant, type Queryable, type TenantDbContext } from "../db";

export type DescribeSchemaResult = {
	schema: "public";
	tables: Array<{
		name: string;
		columns: Array<{ name: string; type: string; nullable: boolean }>;
		primaryKey: string[];
		uniqueConstraints: string[][];
		foreignKeys: Array<{
			name: string;
			columns: string[];
			referencedTable: string;
			referencedColumns: string[];
		}>;
	}>;
};

export type CompareDesignsResult = {
	question: CompareQuestion;
	flat: QueryRow[];
	normalized: QueryRow[];
	revenueCheck: {
		flatRevenue: number;
		normalizedRevenue: number;
		naiveSingleCellRevenue: number;
		revenueLostByNaiveSum: number;
	};
	differences: string[];
	anomalies: Array<{ kind: string; count: number; explanation: string }>;
};

// Fixed SQL for each named question. Every query filters org_id = $1 and includes org_id
// in every join condition. Model input never becomes SQL text: question only selects a key
// from this map, and $1 is always the verified caller's company id.
export const ANSWER_SQL: Record<BusinessQuestion, string> = {
	total_revenue: `
SELECT
  COUNT(DISTINCT o.order_id)::int AS order_count,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_revenue,
  COALESCE(SUM(oi.quantity), 0)::int AS units_sold
FROM public.orders o
LEFT JOIN public.order_items oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
`,
	monthly_revenue: `
SELECT
  to_char(o.order_date, 'YYYY-MM') AS month,
  COUNT(DISTINCT o.order_id)::int AS order_count,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue,
  COALESCE(SUM(oi.quantity), 0)::int AS units_sold
FROM public.orders o
LEFT JOIN public.order_items oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY to_char(o.order_date, 'YYYY-MM')
ORDER BY month DESC
LIMIT 24
`,
	top_products: `
SELECT
  p.product_id,
  p.name AS product_name,
  c.name AS category_name,
  COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
FROM public.products p
JOIN public.categories c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
LEFT JOIN (
  SELECT org_id, product_id, quantity, unit_price
  FROM public.order_items
  WHERE org_id = $1
) oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.org_id = $1
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, p.product_id ASC
LIMIT 10
`,
	top_customers: `
SELECT
  cu.customer_id,
  cu.name AS customer_name,
  cu.city,
  COUNT(DISTINCT o.order_id)::int AS order_count,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total_spent
FROM public.customers cu
LEFT JOIN (
  SELECT org_id, order_id, customer_id
  FROM public.orders
  WHERE org_id = $1
) o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
LEFT JOIN (
  SELECT org_id, order_id, quantity, unit_price
  FROM public.order_items
  WHERE org_id = $1
) oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE cu.org_id = $1
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY total_spent DESC, cu.customer_id ASC
LIMIT 10
`,
	revenue_by_category: `
SELECT
  c.category_id,
  c.name AS category_name,
  COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
FROM public.categories c
LEFT JOIN (
  SELECT org_id, category_id, product_id
  FROM public.products
  WHERE org_id = $1
) p ON p.org_id = c.org_id AND p.category_id = c.category_id
LEFT JOIN (
  SELECT org_id, product_id, quantity, unit_price
  FROM public.order_items
  WHERE org_id = $1
) oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE c.org_id = $1
GROUP BY c.category_id, c.name
ORDER BY revenue DESC, c.category_id ASC
LIMIT 10
`,
	average_order_value: `
SELECT
  COUNT(t.order_id)::int AS order_count,
  COALESCE(AVG(t.order_total), 0)::float8 AS average_order_value,
  COALESCE(SUM(t.order_total), 0)::float8 AS total_revenue
FROM (
  SELECT
    o.order_id,
    COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS order_total
  FROM public.orders o
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
  GROUP BY o.order_id
) t
`,
	repeat_customers: `
SELECT
  COUNT(t.customer_id)::int AS customers_with_orders,
  COUNT(t.customer_id) FILTER (WHERE t.order_count = 1)::int AS one_time_customers,
  COUNT(t.customer_id) FILTER (WHERE t.order_count > 1)::int AS repeat_customers
FROM (
  SELECT cu.customer_id, COUNT(o.order_id)::int AS order_count
  FROM public.customers cu
  JOIN (
    SELECT org_id, order_id, customer_id
    FROM public.orders
    WHERE org_id = $1
  ) o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
  WHERE cu.org_id = $1
  GROUP BY cu.customer_id
) t
`,
	revenue_by_city: `
SELECT
  cu.city,
  COUNT(DISTINCT o.order_id)::int AS order_count,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
FROM public.customers cu
LEFT JOIN (
  SELECT org_id, order_id, customer_id
  FROM public.orders
  WHERE org_id = $1
) o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
LEFT JOIN (
  SELECT org_id, order_id, quantity, unit_price
  FROM public.order_items
  WHERE org_id = $1
) oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE cu.org_id = $1
GROUP BY cu.city
ORDER BY revenue DESC, cu.city ASC
LIMIT 50
`,
	recent_orders: `
SELECT
  o.order_id,
  o.order_date::text AS order_date,
  cu.name AS customer_name,
  cu.city,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS order_total
FROM public.orders o
JOIN public.customers cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
LEFT JOIN public.order_items oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY o.order_id, o.order_date, cu.name, cu.city
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT 20
`,
	products_without_sales: `
SELECT
  p.product_id,
  p.name AS product_name,
  c.name AS category_name,
  p.price::float8 AS catalog_price
FROM public.products p
JOIN public.categories c
  ON c.org_id = p.org_id AND c.category_id = p.category_id
LEFT JOIN (
  SELECT org_id, product_id, order_id
  FROM public.order_items
  WHERE org_id = $1
) oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.org_id = $1
GROUP BY p.product_id, p.name, c.name, p.price
HAVING COUNT(oi.order_id) = 0
ORDER BY p.product_id ASC
LIMIT 50
`,
};

// The spreadsheet (staging.flat_sales) expands comma-separated cells at query time so it can
// be asked the same five questions. Its results keep the same row keys as normalized so they compare directly.
const FLAT_EXPANDED_CTE = `
WITH expanded AS (
  SELECT
    f.order_ref,
    f.order_date,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    f.category_name,
    trim(p.product_name) AS product_name,
    trim(q.qty_text)::integer AS quantity,
    trim(pr.price_text)::numeric AS unit_price
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ',')) WITH ORDINALITY AS p(product_name, ord)
  CROSS JOIN LATERAL unnest(string_to_array(f.quantities, ',')) WITH ORDINALITY AS q(qty_text, q_ord)
  CROSS JOIN LATERAL unnest(string_to_array(f.unit_prices, ',')) WITH ORDINALITY AS pr(price_text, p_ord)
  WHERE f.org_id = $1 AND q.q_ord = p.ord AND pr.p_ord = p.ord
)
`;

const SLUG_SQL = (expr: string) =>
	`trim(both '-' from left(lower(regexp_replace(${expr}, '[^a-zA-Z0-9]+', '-', 'g')), 60))`;

export const FLAT_QUESTION_SQL: Record<CompareQuestion, string> = {
	monthly_revenue: `${FLAT_EXPANDED_CTE}
SELECT
  to_char(order_date::date, 'YYYY-MM') AS month,
  COUNT(DISTINCT order_ref)::int AS order_count,
  COALESCE(SUM(quantity * unit_price), 0)::float8 AS revenue,
  COALESCE(SUM(quantity), 0)::int AS units_sold
FROM expanded
GROUP BY to_char(order_date::date, 'YYYY-MM')
ORDER BY month DESC
LIMIT 24
`,
	top_products: `${FLAT_EXPANDED_CTE}
SELECT
  ${SLUG_SQL("product_name")} AS product_id,
  product_name,
  category_name,
  COALESCE(SUM(quantity), 0)::int AS units_sold,
  COALESCE(SUM(quantity * unit_price), 0)::float8 AS revenue
FROM expanded
GROUP BY ${SLUG_SQL("product_name")}, product_name, category_name
ORDER BY revenue DESC, product_id ASC
LIMIT 10
`,
	top_customers: `${FLAT_EXPANDED_CTE}
SELECT
  ${SLUG_SQL("min(customer_email)")} AS customer_id,
  customer_name,
  mode() WITHIN GROUP (ORDER BY customer_city) AS city,
  COUNT(DISTINCT order_ref)::int AS order_count,
  COALESCE(SUM(quantity * unit_price), 0)::float8 AS total_spent
FROM expanded
GROUP BY customer_name
ORDER BY total_spent DESC, customer_id ASC, customer_name ASC
LIMIT 10
`,
	revenue_by_city: `${FLAT_EXPANDED_CTE}
SELECT
  customer_city AS city,
  COUNT(DISTINCT order_ref)::int AS order_count,
  COALESCE(SUM(quantity * unit_price), 0)::float8 AS revenue
FROM expanded
GROUP BY customer_city
ORDER BY revenue DESC, city ASC
LIMIT 50
`,
	average_order_value: `${FLAT_EXPANDED_CTE}
SELECT
  COUNT(t.order_ref)::int AS order_count,
  COALESCE(AVG(t.order_total), 0)::float8 AS average_order_value,
  COALESCE(SUM(t.order_total), 0)::float8 AS total_revenue
FROM (
  SELECT order_ref, COALESCE(SUM(quantity * unit_price), 0) AS order_total
  FROM expanded
  GROUP BY order_ref
) t
`,
};

async function runAnswerSql(
	client: Queryable,
	orgId: string,
	question: BusinessQuestion,
): Promise<QueryRow[]> {
	const result = await client.query(ANSWER_SQL[question], [orgId]);
	return result.rows.map((row) => ({ ...(row as QueryRow) }));
}

export async function runBusinessQuestion(
	ctx: TenantDbContext,
	question: BusinessQuestion,
): Promise<QueryRow[]> {
	return forTenant(ctx, (client) =>
		runAnswerSql(client, ctx.orgId, question),
	);
}

const SUMMARY_QUESTION: Record<SalesSummaryGroupBy, BusinessQuestion> = {
	month: "monthly_revenue",
	product: "top_products",
	customer: "top_customers",
};

export async function getSalesSummary(
	ctx: TenantDbContext,
	groupBy: SalesSummaryGroupBy,
): Promise<QueryRow[]> {
	return runBusinessQuestion(ctx, SUMMARY_QUESTION[groupBy]);
}

export type OrderCursor = { orderDate: string; orderId: string };

export function parseOrderCursor(raw: string): OrderCursor | null {
	try {
		const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
		const parsed: unknown = JSON.parse(atob(padded));
		if (typeof parsed !== "object" || parsed === null) return null;
		const obj = parsed as Record<string, unknown>;
		if (
			typeof obj.orderDate !== "string" ||
			!/^\d{4}-\d{2}-\d{2}$/.test(obj.orderDate) ||
			typeof obj.orderId !== "string" ||
			obj.orderId.length === 0
		) {
			return null;
		}
		return { orderDate: obj.orderDate, orderId: obj.orderId };
	} catch {
		return null;
	}
}

function encodeOrderCursor(cursor: OrderCursor): string {
	const json = JSON.stringify(cursor);
	if (typeof btoa === "function") {
		return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	}
	return Buffer.from(json, "utf8").toString("base64url");
}

const LIST_ORDERS_SQL = `
SELECT
  o.order_id,
  o.order_date::text AS order_date,
  cu.customer_id,
  cu.name AS customer_name,
  cu.city,
  COUNT(oi.line_no)::int AS line_count,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS order_total
FROM public.orders o
JOIN public.customers cu
  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
LEFT JOIN public.order_items oi
  ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2)
  AND ($3::date IS NULL OR o.order_date <= $3)
  AND ($4::text IS NULL OR cu.customer_id = $4 OR lower(cu.name) = lower($4))
  AND ($5::text IS NULL OR EXISTS (
    SELECT 1
    FROM public.order_items line
    JOIN public.products prod
      ON prod.org_id = line.org_id AND prod.product_id = line.product_id
    WHERE line.org_id = o.org_id AND line.order_id = o.order_id
      AND (prod.product_id = $5 OR lower(prod.name) = lower($5))
  ))
  AND ($6::date IS NULL OR $7::text IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
GROUP BY o.order_id, o.order_date, cu.customer_id, cu.name, cu.city
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT $8
`;

export type ListOrdersResult = {
	rows: QueryRow[];
	nextCursor: string | null;
	hasMore: boolean;
};

export async function listOrders(
	ctx: TenantDbContext,
	input: ListOrdersInput,
): Promise<ListOrdersResult> {
	const cursor = input.cursor ? parseOrderCursor(input.cursor) : null;
	return forTenant(ctx, async (client) => {
		const result = await client.query(LIST_ORDERS_SQL, [
			ctx.orgId,
			input.dateFrom ?? null,
			input.dateTo ?? null,
			input.customer ?? null,
			input.product ?? null,
			cursor?.orderDate ?? null,
			cursor?.orderId ?? null,
			input.limit + 1,
		]);
		const fetched = result.rows.map((row) => ({ ...(row as QueryRow) }));
		const hasMore = fetched.length > input.limit;
		const rows = hasMore ? fetched.slice(0, input.limit) : fetched;
		const last = rows[rows.length - 1];
		const nextCursor =
			hasMore && last && typeof last.order_date === "string" && typeof last.order_id === "string"
				? encodeOrderCursor({ orderDate: last.order_date, orderId: last.order_id })
				: null;
		return { rows, nextCursor, hasMore };
	});
}

export class OrderValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OrderValidationError";
	}
}

export async function createOrder(
	ctx: TenantDbContext,
	input: CreateOrderInput,
): Promise<CreateOrderResult> {
	const orderId = input.orderId ?? randomUUID();
	const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
	const productIds = [...new Set(input.items.map((item) => item.productId))];

	return forTenant(ctx, async (client) => {
		try {
			const customer = await client.query(
				"SELECT 1 FROM public.customers WHERE org_id = $1 AND customer_id = $2",
				[ctx.orgId, input.customerId],
			);
			if (customer.rowCount === 0) {
				throw new OrderValidationError("Customer not found for your company.");
			}

			const productRes = await client.query<{ product_id: string; price: string }>(
				`SELECT product_id, price::text AS price
				 FROM public.products
				 WHERE org_id = $1 AND product_id = ANY($2::text[])`,
				[ctx.orgId, productIds],
			);
			const priceById = new Map(productRes.rows.map((r) => [r.product_id, r.price]));
			for (const productId of productIds) {
				if (!priceById.has(productId)) {
					throw new OrderValidationError(
						`Product "${productId}" was not found for your company.`,
					);
				}
			}

			await client.query(
				`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
				 VALUES ($1, $2, $3, $4)`,
				[ctx.orgId, orderId, orderDate, input.customerId],
			);

			let totalCents = 0;
			for (const [index, item] of input.items.entries()) {
				const priceText = priceById.get(item.productId) as string;
				await client.query(
					`INSERT INTO public.order_items
					   (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ($1, $2, $3, $4, $5, $6)`,
					[ctx.orgId, orderId, index + 1, item.productId, item.quantity, priceText],
				);
				totalCents += Math.round(Number(priceText) * 100) * item.quantity;
			}

			return {
				orderId,
				orderDate,
				customerId: input.customerId,
				lineCount: input.items.length,
				total: totalCents / 100,
			};
		} catch (error) {
			if (error && typeof error === "object" && "code" in error) {
				const code = (error as { code?: string }).code;
				if (code === "23505") {
					throw new OrderValidationError(
						"An order with this ID already exists for your company.",
					);
				}
				if (code === "23503") {
					throw new OrderValidationError(
						"Customer or product not found for your company.",
					);
				}
			}
			throw error;
		}
	});
}

type ColumnRow = {
	table_name: string;
	column_name: string;
	data_type: string;
	nullable: boolean;
};

type ConstraintRow = {
	table_name: string;
	constraint_name: string;
	constraint_type: string;
	columns: string[] | null;
	referenced_table: string | null;
	referenced_columns: string[] | null;
};

export async function describeBusinessSchema(
	ctx: TenantDbContext,
): Promise<DescribeSchemaResult> {
	return forTenant(ctx, async (client) => {
		const tableNames = [...BUSINESS_TABLES_ORDER];
		const columnRes = await client.query<ColumnRow>(
			`SELECT
			   c.relname AS table_name,
			   a.attname AS column_name,
			   format_type(a.atttypid, a.atttypmod) AS data_type,
			   NOT a.attnotnull AS nullable
			 FROM pg_attribute a
			 JOIN pg_class c ON c.oid = a.attrelid
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 WHERE n.nspname = 'public'
			   AND c.relkind = 'r'
			   AND a.attnum > 0
			   AND NOT a.attisdropped
			   AND c.relname = ANY($1::text[])
			 ORDER BY c.relname, a.attnum`,
			[tableNames],
		);
		const constraintRes = await client.query<ConstraintRow>(
			`SELECT
			   c.relname AS table_name,
			   con.conname AS constraint_name,
			   con.contype::text AS constraint_type,
			   (
			     SELECT array_agg(att.attname ORDER BY u.ord)
			     FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
			     JOIN pg_attribute att
			       ON att.attrelid = con.conrelid AND att.attnum = u.attnum
			   ) AS columns,
			   CASE WHEN con.contype = 'f' THEN ref_rel.relname ELSE NULL END AS referenced_table,
			   CASE WHEN con.contype = 'f' THEN (
			     SELECT array_agg(att.attname ORDER BY u.ord)
			     FROM unnest(con.confkey) WITH ORDINALITY AS u(attnum, ord)
			     JOIN pg_attribute att
			       ON att.attrelid = con.confrelid AND att.attnum = u.attnum
			   ) ELSE NULL END AS referenced_columns
			 FROM pg_constraint con
			 JOIN pg_class c ON c.oid = con.conrelid
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 LEFT JOIN pg_class ref_rel ON ref_rel.oid = con.confrelid
			 WHERE n.nspname = 'public'
			   AND con.contype IN ('p', 'u', 'f')
			   AND c.relname = ANY($1::text[])
			 ORDER BY c.relname, con.conname`,
			[tableNames],
		);

		const tables = BUSINESS_TABLES_ORDER.map((tableName) => {
			const columns = columnRes.rows
				.filter((r) => r.table_name === tableName)
				.map((r) => ({ name: r.column_name, type: r.data_type, nullable: r.nullable }));
			const constraints = constraintRes.rows.filter((r) => r.table_name === tableName);
			const primaryKey =
				constraints.find((r) => r.constraint_type === "p")?.columns ?? [];
			const uniqueConstraints = constraints
				.filter((r) => r.constraint_type === "u")
				.map((r) => r.columns ?? [])
				.sort((a, b) => (a.join(",") < b.join(",") ? -1 : 1));
			const foreignKeys = constraints
				.filter((r) => r.constraint_type === "f" && r.referenced_table !== null)
				.map((r) => ({
					name: r.constraint_name,
					columns: r.columns ?? [],
					referencedTable: r.referenced_table as string,
					referencedColumns: r.referenced_columns ?? [],
				}))
				.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			return { name: tableName, columns, primaryKey, uniqueConstraints, foreignKeys };
		});

		return { schema: "public" as const, tables };
	});
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function num(value: ScalarValue | undefined): number {
	return typeof value === "number" ? value : Number(value ?? 0);
}

const COMPARE_KEY: Record<CompareQuestion, { field: string; label: string }> = {
	monthly_revenue: { field: "month", label: "month" },
	top_products: { field: "product_name", label: "product" },
	top_customers: { field: "customer_name", label: "customer name" },
	revenue_by_city: { field: "city", label: "city" },
	average_order_value: { field: "order_count", label: "all orders" },
};

function computeDifferences(
	question: CompareQuestion,
	flat: QueryRow[],
	normalized: QueryRow[],
): string[] {
	const differences: string[] = [];
	const keyField = COMPARE_KEY[question].field;
	const label = COMPARE_KEY[question].label;
	const push = (line: string) => {
		if (differences.length < 10 && !differences.includes(line)) {
			differences.push(line);
		}
	};

	const flatByKey = new Map(flat.map((r) => [String(r[keyField]), r]));
	const normByKey = new Map(normalized.map((r) => [String(r[keyField]), r]));

	for (const key of [...normByKey.keys()].sort()) {
		if (!flatByKey.has(key)) {
			push(`Missing from flat result: ${label} "${key}".`);
		}
	}
	for (const key of [...flatByKey.keys()].sort()) {
		if (!normByKey.has(key)) {
			push(`Extra row in flat result (not a single normalized group): ${label} "${key}".`);
		}
	}
	for (const [key, normRow] of normByKey.entries()) {
		const flatRow = flatByKey.get(key);
		if (!flatRow) continue;
		for (const field of Object.keys(normRow).sort()) {
			const normVal = normRow[field];
			const flatVal = flatRow[field];
			const differs =
				typeof normVal === "number" || typeof flatVal === "number"
					? round2(num(flatVal)) !== round2(num(normVal))
					: String(flatVal) !== String(normVal);
			if (differs) {
				push(`${label} "${key}" has ${field} = ${String(flatVal)} in flat vs ${String(normVal)} in 3NF.`);
			}
		}
	}
	if (differences.length === 0) {
		push(
			"Once comma cells are expanded, this question gives the same numbers on both designs; the anomalies below still break single-name/city grouping and writes.",
		);
	}
	return differences;
}

export async function compareFlatAndNormalized(
	ctx: TenantDbContext,
	question: CompareQuestion,
): Promise<CompareDesignsResult> {
	return forTenant(ctx, async (client) => {
		const flatRes = await client.query(FLAT_QUESTION_SQL[question], [ctx.orgId]);
		const flat = flatRes.rows.map((row) => ({ ...(row as QueryRow) }));
		const normalized = await runAnswerSql(client, ctx.orgId, question);

		const totalsRes = await client.query<{
			flat_revenue: number;
			naive_single_cell_revenue: number;
		}>(
			`SELECT
			   (SELECT COALESCE(SUM(quantity * unit_price), 0)::float8 FROM (
			     SELECT trim(q.qty_text)::numeric AS quantity, trim(pr.price_text)::numeric AS unit_price
			     FROM staging.flat_sales f
			     CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ',')) WITH ORDINALITY AS p(product_name, ord)
			     CROSS JOIN LATERAL unnest(string_to_array(f.quantities, ',')) WITH ORDINALITY AS q(qty_text, q_ord)
			     CROSS JOIN LATERAL unnest(string_to_array(f.unit_prices, ',')) WITH ORDINALITY AS pr(price_text, p_ord)
			     WHERE f.org_id = $1 AND q.q_ord = p.ord AND pr.p_ord = p.ord
			   ) expanded_items) AS flat_revenue,
			   (SELECT COALESCE(SUM(CASE WHEN position(',' in unit_prices) = 0
			                  THEN unit_prices::numeric * quantities::numeric ELSE 0 END), 0)::float8
			    FROM staging.flat_sales WHERE org_id = $1) AS naive_single_cell_revenue`,
			[ctx.orgId],
		);
		const flatRevenue = round2(Number(totalsRes.rows[0]?.flat_revenue ?? 0));
		const naiveSingleCellRevenue = round2(
			Number(totalsRes.rows[0]?.naive_single_cell_revenue ?? 0),
		);
		const normTotalRes = await runAnswerSql(client, ctx.orgId, "total_revenue");
		const normalizedRevenue = round2(num(normTotalRes[0]?.total_revenue));

		const anomalyRes = await client.query<Record<string, number>>(
			`SELECT
			   (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1 AND position(',' in product_names) > 0) AS multi_value_rows,
			   (SELECT COUNT(*)::int FROM (
			     SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
			     GROUP BY customer_email HAVING COUNT(DISTINCT customer_city) > 1
			   ) mc) AS customers_with_multiple_cities,
			   (SELECT COUNT(*)::int FROM (
			     SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
			     GROUP BY customer_email HAVING COUNT(DISTINCT customer_name) > 1
			   ) mn) AS customers_with_multiple_names,
			   (SELECT COUNT(*)::int FROM (
			     SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
			     GROUP BY customer_email HAVING COUNT(DISTINCT order_ref) = 1
			   ) so) AS customers_with_single_order,
			   (SELECT COUNT(*)::int FROM public.products p WHERE p.org_id = $1 AND NOT EXISTS (
			     SELECT 1 FROM staging.flat_sales f
			     CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ',')) AS item(product_name)
			     WHERE f.org_id = $1 AND trim(item.product_name) = p.name
			   )) AS unsold_catalog_products`,
			[ctx.orgId],
		);
		const a = anomalyRes.rows[0] ?? {};

		const anomalies = [
			{
				kind: "multi_value_rows",
				count: Number(a.multi_value_rows ?? 0),
				explanation:
					"Rows packing several products/quantities/prices into one cell (1NF violation). A naive spreadsheet SUM skips or miscounts these cells (see revenueCheck.revenueLostByNaiveSum); 1NF splits them into atomic rows and 3NF gives each its own order_items row.",
			},
			{
				kind: "customers_with_multiple_cities",
				count: Number(a.customers_with_multiple_cities ?? 0),
				explanation:
					"Customers recorded with different cities on different rows (update anomaly). Updating one row leaves stale cities elsewhere; 3NF stores city once on customers so one UPDATE changes it for every order.",
			},
			{
				kind: "customers_with_multiple_names",
				count: Number(a.customers_with_multiple_names ?? 0),
				explanation:
					"Same customer email written under more than one display name (entity split). Grouping by customer name on the flat sheet splits one customer's spend into several buckets (see flat vs normalized); 3NF links orders to one customers.customer_id.",
			},
			{
				kind: "customers_with_single_order",
				count: Number(a.customers_with_single_order ?? 0),
				explanation:
					"Customers appearing on only one order in the sheet (delete anomaly risk). Deleting that order's rows from a flat sheet deletes the customer's contact details too; in 3NF the customers row stays, and a foreign key blocks deleting a customer who still has orders.",
			},
			{
				kind: "unsold_catalog_products",
				count: Number(a.unsold_catalog_products ?? 0),
				explanation:
					"Catalog products with no rows in the sales sheet (insert anomaly). A sales-line sheet has nowhere to store a new product before its first sale; 3NF inserts directly into products, and products_without_sales lists catalog items with zero sales.",
			},
		];

		return {
			question,
			flat,
			normalized,
			revenueCheck: {
				flatRevenue,
				normalizedRevenue,
				naiveSingleCellRevenue,
				revenueLostByNaiveSum: round2(flatRevenue - naiveSingleCellRevenue),
			},
			differences: computeDifferences(question, flat, normalized),
			anomalies,
		};
	});
}
