import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	DEFAULT_MIGRATIONS_DIR,
	applyMigrations,
	listMigrations,
} from "../../scripts/migrate.mjs";
import { loadStagingDemo, seedCompany } from "../../scripts/seed-company.mjs";
import { buildDemoDataset } from "../../scripts/demo-data.mjs";
import { connectClient, expectSqlState, withScratchDatabase } from "./db-helper";

const EXPECTED_FILES = [
	"001_staging_flat_sales.sql",
	"002_categories_products_customers.sql",
	"003_orders_order_items.sql",
	"004_normalize_3nf.sql",
	"005_connector_role.sql",
	"006_rls.sql",
];

const scratchDirs: string[] = [];
afterAll(() => {
	for (const dir of scratchDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempMigrationDir(files: Record<string, string | null>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-step6-mig-"));
	scratchDirs.push(dir);
	if (files === null || Object.keys(files).length === 0) return dir;
	for (const [name, content] of Object.entries(files)) {
		if (content === null) {
			fs.copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, name), path.join(dir, name));
		} else {
			fs.writeFileSync(path.join(dir, name), content, "utf8");
		}
	}
	return dir;
}

function centsFromNumericText(text: string): number {
	return Math.round(Number(text) * 100);
}

describe("numbered SQL migrations on real Postgres (db/migrations, never D1)", () => {
	it("applies 001-006 on an empty database, records checksums, and is idempotent on re-run", async () => {
		await withScratchDatabase(async ({ client }) => {
			const before = await client.query(
				`SELECT to_regclass('public.schema_migrations') AS reg`,
			);
			expect(before.rows[0].reg).toBeNull();

			const first = await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			expect(first.applied).toEqual(EXPECTED_FILES);
			expect(first.skipped).toEqual([]);

			const recorded = await client.query(
				`SELECT filename FROM public.schema_migrations ORDER BY filename`,
			);
			expect(recorded.rows.map((r) => r.filename)).toEqual(EXPECTED_FILES);

			const publicTables = await client.query(
				`SELECT table_name FROM information_schema.tables
				 WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
			);
			expect(publicTables.rows.map((r) => r.table_name)).toEqual([
				"categories",
				"customers",
				"order_items",
				"orders",
				"products",
				"schema_migrations",
			]);

			const stagingTables = await client.query(
				`SELECT table_name FROM information_schema.tables
				 WHERE table_schema = 'staging' AND table_type = 'BASE TABLE' ORDER BY table_name`,
			);
			expect(stagingTables.rows.map((r) => r.table_name)).toEqual([
				"flat_sales",
				"order_lines_2nf",
				"orders_2nf",
				"sales_1nf",
			]);

			// Every staging table also carries org_id inside its primary key.
			for (const t of ["flat_sales", "sales_1nf", "orders_2nf", "order_lines_2nf"]) {
				const pk = await client.query(
					`SELECT a.attname AS col
					 FROM pg_constraint con
					 JOIN pg_class c ON c.oid = con.conrelid
					 JOIN pg_namespace n ON n.oid = c.relnamespace
					 JOIN unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord) ON true
					 JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.attnum
					 WHERE con.contype = 'p' AND n.nspname = 'staging' AND c.relname = $1
					 ORDER BY u.ord`,
					[t],
				);
				expect(pk.rows.map((r) => r.col)).toContain("org_id");
			}

			const second = await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			expect(second.applied).toEqual([]);
			expect(second.skipped).toEqual(EXPECTED_FILES);
		});
	});

	it("rejects a migration whose applied SQL file was edited (checksum mismatch)", async () => {
		await withScratchDatabase(async ({ client }) => {
			const dir = makeTempMigrationDir(
				Object.fromEntries(EXPECTED_FILES.map((f) => [f, null])),
			);
			await applyMigrations(client, dir);

			fs.appendFileSync(
				path.join(dir, "004_normalize_3nf.sql"),
				"\n-- sneaky edit after apply\n",
				"utf8",
			);
			await expect(applyMigrations(client, dir)).rejects.toThrow(
				/checksum mismatch/i,
			);
		});
	});

	it("rolls back all-or-nothing when a migration fails mid-batch", async () => {
		await withScratchDatabase(async ({ client }) => {
			const dir = makeTempMigrationDir({
				"001_first_ok.sql": "CREATE TABLE public.should_roll_back (id integer PRIMARY KEY);",
				"002_second_bad.sql":
					"CREATE TABLE public.also_roll_back (id integer PRIMARY KEY);\nSELECT 1 / 0;",
			});
			await expect(applyMigrations(client, dir)).rejects.toThrow(
				/rolled back/i,
			);
			const reg = await client.query(
				`SELECT
				   to_regclass('public.should_roll_back') AS first_t,
				   to_regclass('public.also_roll_back') AS second_t,
				   (SELECT count(*)::int FROM public.schema_migrations) AS mig_count`,
			);
			expect(reg.rows[0].first_t).toBeNull();
			expect(reg.rows[0].second_t).toBeNull();
			expect(reg.rows[0].mig_count).toBe(0);
		});
	});

	it("rejects bad filenames, duplicate numbers, 000_ and empty files before running SQL", async () => {
		await withScratchDatabase(async ({ client }) => {
			const badDirs = [
				makeTempMigrationDir({ "add_things.sql": "CREATE TABLE bad (id int);" }),
				makeTempMigrationDir({ "000_zero.sql": "CREATE TABLE bad (id int);" }),
				makeTempMigrationDir({
					"001_a.sql": "CREATE TABLE a (id int);",
					"001_b.sql": "CREATE TABLE b (id int);",
				}),
				makeTempMigrationDir({ "001_empty.sql": "   \n" }),
			];
			for (const dir of badDirs) {
				await expect(applyMigrations(client, dir)).rejects.toThrow();
			}
			const reg = await client.query(
				`SELECT to_regclass('public.schema_migrations') AS reg`,
			);
			expect(reg.rows[0].reg).toBeNull();
		});
	});

	it("runs the prompt-4 staging-first path (load staging -> see 1NF/2NF/3NF anomalies -> migrate to 3NF) and matches seedCompany", async () => {
		await withScratchDatabase(async ({ client }) => {
			const ORG_FROM_STAGING = "org_from_staging";
			const ORG_FROM_SEED = "org_from_seed_script";
			const dataset = buildDemoDataset();

			// 1) Apply ONLY 001 so staging.flat_sales exists, then load the raw demo spreadsheet.
			const dir001 = makeTempMigrationDir({
				"001_staging_flat_sales.sql": null,
			});
			const only001 = await applyMigrations(client, dir001);
			expect(only001.applied).toEqual(["001_staging_flat_sales.sql"]);

			const stagingResult = await loadStagingDemo(client, ORG_FROM_STAGING);
			expect(stagingResult).toEqual({
				orgId: ORG_FROM_STAGING,
				stagingRows: 90,
			});
			expect(dataset.flatRows).toHaveLength(90);

			const stagingCounts = await client.query(
				`SELECT
				   COUNT(*)::int AS total_rows,
				   COUNT(*) FILTER (WHERE position(',' in product_names) > 0)::int AS multi_value_rows,
				   COUNT(*) FILTER (WHERE position(',' in unit_prices) > 0)::int AS multi_price_rows
				 FROM staging.flat_sales WHERE org_id = $1`,
				[ORG_FROM_STAGING],
			);
			expect(stagingCounts.rows[0]).toEqual({
				total_rows: 90,
				multi_value_rows: 8,
				multi_price_rows: 8,
			});

			// Update/name anomalies on the flat sheet: 2 emails with >1 city, 1 email with >1 name.
			const updateAnomalies = await client.query(
				`SELECT
				   (SELECT COUNT(*)::int FROM (
				     SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
				     GROUP BY customer_email HAVING COUNT(DISTINCT customer_city) > 1
				   ) mc) AS multi_city_customers,
				   (SELECT COUNT(*)::int FROM (
				     SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
				     GROUP BY customer_email HAVING COUNT(DISTINCT customer_name) > 1
				   ) mn) AS multi_name_customers`,
				[ORG_FROM_STAGING],
			);
			expect(updateAnomalies.rows[0]).toEqual({
				multi_city_customers: 2,
				multi_name_customers: 1,
			});

			// Prompt-4 gotcha: naive casting of comma-separated cells fails outright in Postgres.
			await expectSqlState(
				client.query(
					`SELECT SUM(unit_prices::numeric) FROM staging.flat_sales WHERE org_id = $1`,
					[ORG_FROM_STAGING],
				),
				"22P02",
			);

			// Naive single-cell SUM silently skips multi-product rows and loses revenue.
			const naiveSum = await client.query(
				`SELECT COALESCE(SUM(unit_prices::numeric * quantities::numeric), 0)::float8 AS naive_total
				 FROM staging.flat_sales
				 WHERE org_id = $1 AND position(',' in unit_prices) = 0`,
				[ORG_FROM_STAGING],
			);

			// 2) Run full migrations: 001 is skipped (already applied), 002-005 run cleanly.
			const full = await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);
			expect(full.skipped).toEqual(["001_staging_flat_sales.sql"]);
			expect(full.applied).toEqual([
				"002_normalize_1nf.sql",
				"003_normalize_2nf.sql",
				"004_normalize_3nf.sql",
				"005_connector_role.sql",
			]);

			// 1NF expands 90 spreadsheet rows into 98 atomic item rows.
			const oneNf = await client.query(
				`SELECT
				   (SELECT COUNT(*)::int FROM staging.sales_1nf WHERE org_id = $1) AS s1,
				   (SELECT COUNT(*)::int FROM staging.order_lines_2nf WHERE org_id = $1) AS l2,
				   (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS oi`,
				[ORG_FROM_STAGING],
			);
			expect(oneNf.rows[0]).toEqual({
				s1: dataset.atomicItems.length,
				l2: dataset.atomicItems.length,
				oi: dataset.atomicItems.length,
			});
			expect(dataset.atomicItems).toHaveLength(98);

			// 2NF/3NF cardinalities and canonical values.
			const cardinalities = await client.query(
				`SELECT
				   (SELECT COUNT(*)::int FROM staging.orders_2nf WHERE org_id = $1) AS o2,
				   (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS o,
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS cu,
				   (SELECT COUNT(*)::int FROM public.products WHERE org_id = $1) AS p,
				   (SELECT COUNT(*)::int FROM public.categories WHERE org_id = $1) AS cat,
				   (SELECT COUNT(*)::int FROM public.products WHERE org_id = $1 AND position(',' in name) > 0) AS comma_names,
				   (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1 AND name LIKE '%Branch%') AS branch_names`,
				[ORG_FROM_STAGING],
			);
			expect(cardinalities.rows[0]).toEqual({
				o2: 36,
				o: 36,
				cu: 10,
				p: 12,
				cat: 4,
				comma_names: 0,
				branch_names: 0,
			});

			const customersRes = await client.query(
				`SELECT customer_id, name, email, city FROM public.customers
				 WHERE org_id = $1 ORDER BY customer_id`,
				[ORG_FROM_STAGING],
			);
			const expectedCustomers = [...dataset.customers]
				.map((c) => ({
					customer_id: c.customerId,
					name: c.name,
					email: c.email,
					city: c.city,
				}))
				.sort((a, b) => a.customer_id.localeCompare(b.customer_id));
			expect(customersRes.rows).toEqual(expectedCustomers);
			const cityMart = customersRes.rows.find(
				(r) => r.email === "orders@citymartstores.example",
			);
			expect(cityMart.city).toBe("Karachi");

			// Every historical line matches atomicItems cent-for-cent.
			const migratedItems = await client.query(
				`SELECT order_id, line_no, product_id, quantity, unit_price::text AS unit_price
				 FROM public.order_items WHERE org_id = $1
				 ORDER BY order_id, line_no`,
				[ORG_FROM_STAGING],
			);
			type AtomicItem = {
				orderId: string;
				lineNo: number;
				productId: string;
				quantity: number;
				unitPriceCents: number;
				unitPrice: string;
			};
			const atomicItems: AtomicItem[] = dataset.atomicItems;
			const expectedItems = atomicItems
				.map((it: AtomicItem) => ({
					order_id: it.orderId,
					line_no: it.lineNo,
					product_id: it.productId,
					quantity: it.quantity,
					unit_price: it.unitPrice,
				}))
				.sort((a, b) =>
					a.order_id === b.order_id
						? a.line_no - b.line_no
						: a.order_id.localeCompare(b.order_id),
				);
			expect(
				migratedItems.rows.map((r) => ({
					...r,
					unit_price: Number(r.unit_price).toFixed(2),
				})),
			).toEqual(expectedItems);

			// Catalog price equals full catalog price, while at least one historical unit_price differs (discount months).
			const priceComparison = await client.query(
				`SELECT
				   COUNT(*) FILTER (WHERE oi.unit_price <> p.price)::int AS discounted_lines,
				   SUM(oi.quantity * oi.unit_price) AS revenue_text
				 FROM public.order_items oi
				 JOIN public.products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
				 WHERE oi.org_id = $1`,
				[ORG_FROM_STAGING],
			);
			expect(Number(priceComparison.rows[0].discounted_lines)).toBeGreaterThan(0);
			const revenueCents = Math.round(
				Number(priceComparison.rows[0].revenue_text) * 100,
			);
			const expectedRevenueCents = atomicItems.reduce(
				(acc: number, it: AtomicItem) => acc + it.quantity * it.unitPriceCents,
				0,
			);
			expect(revenueCents).toBe(expectedRevenueCents);
			expect(Number(naiveSum.rows[0].naive_total)).toBeLessThan(
				expectedRevenueCents / 100,
			);

			// 3) Independent seedCompany() path into another org yields IDENTICAL 3NF rows.
			const seeded = await seedCompany(client, ORG_FROM_SEED);
			expect(seeded).toMatchObject({
				categories: 4,
				products: 12,
				customers: 10,
				orders: 36,
				orderItems: 98,
				stagingRows: 90,
			});

			for (const [queryText, orderBy] of [
				[`SELECT category_id, name FROM public.categories WHERE org_id = $1`, "ORDER BY category_id"],
				[`SELECT product_id, name, category_id, price::text AS price FROM public.products WHERE org_id = $1`, "ORDER BY product_id"],
				[`SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1`, "ORDER BY customer_id"],
				[`SELECT order_id, order_date::text AS order_date, customer_id FROM public.orders WHERE org_id = $1`, "ORDER BY order_id"],
				[`SELECT order_id, line_no, product_id, quantity, unit_price::text AS unit_price FROM public.order_items WHERE org_id = $1`, "ORDER BY order_id, line_no"],
			] as const) {
				const fromSql = await client.query(
					`${queryText} ${orderBy}`,
					[ORG_FROM_STAGING],
				);
				const fromSeed = await client.query(
					`${queryText} ${orderBy}`,
					[ORG_FROM_SEED],
				);
				const norm = (rows: Record<string, unknown>[]) =>
					rows.map((r) =>
						Object.fromEntries(
							Object.entries(r).map(([k, v]) => [
								k,
								k === "price" || k === "unit_price"
									? Number(v).toFixed(2)
									: v,
							]),
						),
					);
				expect(norm(fromSeed.rows)).toEqual(norm(fromSql.rows));
			}

			// And seedCompany itself is idempotent when re-run.
			await seedCompany(client, ORG_FROM_SEED);
			const countsAfter = await client.query(
				`SELECT COUNT(*)::int AS n FROM public.order_items WHERE org_id = $1`,
				[ORG_FROM_SEED],
			);
			expect(countsAfter.rows[0].n).toBe(98);
			expect(centsFromNumericText("4.50")).toBe(450);
		});
	});

	it("listMigrations sorts numerically and computes 64-char SHA-256 checksums", async () => {
		const migrations = listMigrations(DEFAULT_MIGRATIONS_DIR);
		expect(migrations.map((m) => m.number)).toEqual([1, 2, 3, 4, 5]);
		for (const m of migrations) {
			expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
		}
	});

	it("can also connect cleanly via connectClient on the run branch", async () => {
		const client = await connectClient();
		try {
			const res = await client.query("SELECT 1::int AS ok");
			expect(res.rows[0].ok).toBe(1);
		} finally {
			await client.end();
		}
	});
});
