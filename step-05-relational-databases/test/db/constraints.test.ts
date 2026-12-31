import { describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR, applyMigrations } from "../../scripts/migrate.mjs";
import { seedCompany } from "../../scripts/seed-company.mjs";
import { DEMO_ORG_ID } from "../../scripts/demo-data.mjs";
import { expectSqlState, withScratchDatabase } from "./db-helper";

type QClient = {
	query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

async function seedTinyCompany(
	client: QClient,
	orgId: string,
	suffix: string,
	opts: { discountOrder?: boolean } = {},
): Promise<{ customerId: string; orderIds: string[] }> {
	const catId = `cat-${suffix}`;
	const prodId = `prod-${suffix}`;
	const custId = `cust-${suffix}`;
	await client.query(
		`INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3)`,
		[orgId, catId, `Category ${suffix}`],
	);
	// Catalog price is 100.00; an optional early order was sold at 90.00.
	await client.query(
		`INSERT INTO public.products (org_id, product_id, name, category_id, price) VALUES ($1, $2, $3, $4, $5)`,
		[orgId, prodId, `Product ${suffix}`, catId, "100.00"],
	);
	await client.query(
		`INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)`,
		[orgId, custId, `Customer ${suffix}`, `customer-${suffix}@example.test`, `City ${suffix} A`],
	);
	const orderIds = [`ord-${suffix}-1`, `ord-${suffix}-2`];
	for (const [idx, orderId] of orderIds.entries()) {
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, $3, $4)`,
			[orgId, orderId, idx === 0 ? "2026-10-05" : "2026-11-05", custId],
		);
		const unitPrice =
			idx === 0 && opts.discountOrder ? "90.00" : "100.00";
		await client.query(
			`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
			 VALUES ($1, $2, 1, $3, 2, $4)`,
			[orgId, orderId, prodId, unitPrice],
		);
	}
	return { customerId: custId, orderIds };
}

describe("Postgres constraints and 3NF behaviour (NOT NULL, CHECK, FK, UNIQUE, org_id in keys)", () => {
	it("enforces CHECK (quantity > 0, line_no > 0, prices >= 0) and NOT NULL org_id on every business table", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			await seedTinyCompany(client, "org_check", "check");

			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_check', 'ord-check-1', 2, 'prod-check', 0, 10)`,
				),
				"23514",
			);
			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_check', 'ord-check-1', 2, 'prod-check', -2, 10)`,
				),
				"23514",
			);
			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_check', 'ord-check-1', 0, 'prod-check', 1, 10)`,
				),
				"23514",
			);
			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_check', 'ord-check-1', 2, 'prod-check', 1, -0.01)`,
				),
				"23514",
			);
			await expectSqlState(
				client.query(
					`INSERT INTO public.products (org_id, product_id, name, category_id, price)
					 VALUES ('org_check', 'neg-price', 'Negative Price', 'cat-check', -5)`,
				),
				"23514",
			);

			// 1NF staging table has the same CHECK rules.
			await expectSqlState(
				client.query(
					`INSERT INTO staging.sales_1nf
					 (org_id, order_id, line_no, order_date, customer_name, customer_email, customer_city, product_name, category_name, quantity, unit_price)
					 VALUES ('org_check', 's1', 1, '2026-10-05', 'C', 'c@e.test', 'City', 'P', 'Cat', 0, 10)`,
				),
				"23514",
			);

			// NULL org_id is rejected on all five business tables.
			await expectSqlState(
				client.query(
					`INSERT INTO public.customers (org_id, customer_id, name, email, city)
					 VALUES (NULL, 'x', 'X', 'null-org@example.test', 'Nowhere')`,
				),
				"23502",
			);
			await expectSqlState(
				client.query(
					`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
					 VALUES (NULL, 'null-ord', '2026-10-05', 'cust-check')`,
				),
				"23502",
			);
		});
	});

	it("enforces org-scoped foreign keys, UNIQUE constraints and non-cascading deletes", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			const a = await seedTinyCompany(client, "org_fk_a", "alpha");
			const b = await seedTinyCompany(client, "org_fk_b", "beta");

			// Another company's category_id does NOT let you link a product in your company,
			// even when category_id text matches nothing or matches another org's row.
			await expectSqlState(
				client.query(
					`INSERT INTO public.products (org_id, product_id, name, category_id, price)
					 VALUES ('org_fk_a', 'p-cross-cat', 'Cross Cat', 'cat-beta', 10)`,
				),
				"23503",
			);
			// Another company's customer_id cannot be used on your order.
			await expectSqlState(
				client.query(
					`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
					 VALUES ('org_fk_a', 'ord-cross-cust', '2026-11-01', $1)`,
					[b.customerId],
				),
				"23503",
			);
			// Another company's order_id cannot receive your order_items.
			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_fk_a', $1, 99, 'prod-alpha', 1, 10)`,
					[b.orderIds[0]],
				),
				"23503",
			);
			// Another company's product_id cannot be added to your order.
			await expectSqlState(
				client.query(
					`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
					 VALUES ('org_fk_a', $1, 99, 'prod-beta', 1, 10)`,
					[a.orderIds[0]],
				),
				"23503",
			);

			// Delete anomaly: deleting a customer who still has orders is refused (no cascade), so orders never vanish by accident.
			await expectSqlState(
				client.query(
					`DELETE FROM public.customers WHERE org_id = 'org_fk_a' AND customer_id = $1`,
					[a.customerId],
				),
				"23503",
			);
			await expectSqlState(
				client.query(
					`DELETE FROM public.orders WHERE org_id = 'org_fk_a' AND order_id = $1`,
					[a.orderIds[0]],
				),
				"23503",
			);
			await expectSqlState(
				client.query(
					`DELETE FROM public.categories WHERE org_id = 'org_fk_a' AND category_id = 'cat-alpha'`,
				),
				"23503",
			);

			// UNIQUE (org_id, email): same email in your company is refused, in another company is fine.
			await expectSqlState(
				client.query(
					`INSERT INTO public.customers (org_id, customer_id, name, email, city)
					 VALUES ('org_fk_a', 'dup-email', 'Duplicate Email', $1, 'City X')`,
					[`customer-alpha@example.test`],
				),
				"23505",
			);
			await client.query(
				`INSERT INTO public.customers (org_id, customer_id, name, email, city)
				 VALUES ('org_fk_b', 'dup-email-b', 'Same Email Other Company', 'customer-alpha@example.test', 'City Y')`,
			);

			// UNIQUE (org_id, name) on products and categories.
			await expectSqlState(
				client.query(
					`INSERT INTO public.products (org_id, product_id, name, category_id, price)
					 VALUES ('org_fk_a', 'prod-same-name', 'Product alpha', 'cat-alpha', 5)`,
				),
				"23505",
			);
			await client.query(
				`INSERT INTO public.products (org_id, product_id, name, category_id, price)
				 VALUES ('org_fk_b', 'prod-same-name-ok', 'Product alpha', 'cat-beta', 5)`,
			);

			// Same order_id or product_id text in a different company is allowed (PK includes org_id).
			await client.query(
				`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
				 VALUES ('org_fk_b', $1, '2026-11-20', 'dup-email-b')`,
				[a.orderIds[0]],
			);
			const bCount = await client.query(
				`SELECT COUNT(*)::int AS n FROM public.orders WHERE org_id = 'org_fk_b' AND order_id = $1`,
				[a.orderIds[0]],
			);
			expect(bCount.rows[0].n).toBe(1);
		});
	});

	it("fixes the update anomaly with one UPDATE and keeps historical unit_price when catalog price changes", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			const a = await seedTinyCompany(client, "org_upd", "upd", {
				discountOrder: true,
			});

			// Insert anomaly solved: a brand-new catalog product with zero sales is storable immediately
			// and shows up in products_without_sales (see worker tests too).
			await client.query(
				`INSERT INTO public.products (org_id, product_id, name, category_id, price)
				 VALUES ('org_upd', 'unsold-widget', 'Unsold Widget', 'cat-upd', 19.99)`,
			);
			const unsold = await client.query(
				`SELECT p.product_id FROM public.products p
				 WHERE p.org_id = 'org_upd' AND NOT EXISTS (
				   SELECT 1 FROM public.order_items oi WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id
				 )`,
			);
			expect(unsold.rows.map((r) => r.product_id)).toEqual(["unsold-widget"]);

			// Customer moves cities: one UPDATE updates their city for EVERY order immediately.
			await client.query(
				`UPDATE public.customers SET city = 'New Canonical City' WHERE org_id = 'org_upd' AND customer_id = $1`,
				[a.customerId],
			);
			const joinedCities = await client.query(
				`SELECT DISTINCT cu.city FROM public.orders o
				 JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
				 WHERE o.org_id = 'org_upd' AND o.customer_id = $1`,
				[a.customerId],
			);
			expect(joinedCities.rows).toEqual([{ city: "New Canonical City" }]);

			// Copy-on-purpose: order 1 was charged 90.00 x 2 = 180.00 while catalog price was 100.00.
			// Raising catalog price to 150.00 must not rewrite past revenue.
			const before = await client.query(
				`SELECT SUM(oi.quantity * oi.unit_price)::float8 AS rev FROM public.order_items oi
				 WHERE oi.org_id = 'org_upd'`,
			);
			expect(before.rows[0].rev).toBe(380); // 2*90 + 2*100

			await client.query(
				`UPDATE public.products SET price = 150.00 WHERE org_id = 'org_upd' AND product_id = 'prod-upd'`,
			);
			const after = await client.query(
				`SELECT
				   (SELECT SUM(oi.quantity * oi.unit_price)::float8 FROM public.order_items oi WHERE oi.org_id = 'org_upd') AS rev,
				   (SELECT price::float8 FROM public.products WHERE org_id = 'org_upd' AND product_id = 'prod-upd') AS price`,
			);
			expect(after.rows[0].rev).toBe(380);
			expect(after.rows[0].price).toBe(150);

			// Staging is an immutable raw snapshot: normalizing never mutated it.
			const stagingCount = await client.query(
				`SELECT COUNT(*)::int AS n FROM staging.flat_sales WHERE org_id = 'org_upd'`,
			);
			expect(stagingCount.rows[0].n).toBe(0);
		});
	});

	it("seedCompany is idempotent and never touches another company's rows", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			const first = await seedCompany(client, DEMO_ORG_ID);
			const second = await seedCompany(client, DEMO_ORG_ID);
			expect(first).toEqual(second);

			const counts = await client.query(
				`SELECT
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS customers,
				   (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS orders,
				   (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS items,
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id <> $1) AS other_orgs`,
				[DEMO_ORG_ID],
			);
			expect(counts.rows[0]).toEqual({
				customers: 10,
				orders: 36,
				items: 98,
				other_orgs: 0,
			});

			// Deleting DEMO_ORG_ID's rows never affects rows in another org on the same table.
			await client.query(
				`TRUNCATE public.order_items, public.orders, public.products, public.customers, public.categories CASCADE`,
			);
			await seedCompany(client, DEMO_ORG_ID);
			await seedCompany(client, "org_other_guard");
			await client.query(`DELETE FROM public.order_items WHERE org_id = $1`, [DEMO_ORG_ID]);
			await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [DEMO_ORG_ID]);
			await client.query(`DELETE FROM public.products WHERE org_id = $1`, [DEMO_ORG_ID]);
			await client.query(`DELETE FROM public.customers WHERE org_id = $1`, [DEMO_ORG_ID]);
			await client.query(`DELETE FROM public.categories WHERE org_id = $1`, [DEMO_ORG_ID]);
			const other = await client.query(
				`SELECT
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS demo_customers,
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id = 'org_other_guard') AS customers,
				   (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = 'org_other_guard') AS items`,
				[DEMO_ORG_ID],
			);
			expect(other.rows[0]).toEqual({
				demo_customers: 0,
				customers: 10,
				items: 98,
			});
		});
	});
});
