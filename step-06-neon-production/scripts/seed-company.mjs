import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describeDatabaseTarget, normalizeDatabaseUrl } from "../src/db.ts";
import { resolveMigrationDatabaseUrl } from "./db-env.mjs";
import { buildDemoDataset } from "./demo-data.mjs";

const { Client } = pg;

export function assertValidOrgId(orgId) {
	if (typeof orgId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
		throw new Error(
			"orgId must be 1-128 letters, digits, '_' or '-' (a Better Auth organization ID from D1).",
		);
	}
}

// Inserts demo rows into staging.flat_sales only (used on a fresh branch before 1NF-3NF migrations run).
export async function loadStagingDemo(client, targetOrgId) {
	assertValidOrgId(targetOrgId);
	const dataset = buildDemoDataset();
	await client.query("BEGIN");
	try {
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);
		for (const row of dataset.flatRows) {
			await client.query(
				`INSERT INTO staging.flat_sales (
					org_id, line_id, order_ref, order_date,
					customer_name, customer_email, customer_city,
					category_name, product_names, quantities, unit_prices
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
				ON CONFLICT DO NOTHING`,
				[
					targetOrgId,
					row.line_id,
					row.order_ref,
					row.order_date,
					row.customer_name,
					row.customer_email,
					row.customer_city,
					row.category_name,
					row.product_names,
					row.quantities,
					row.unit_prices,
				],
			);
		}
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}
	return { orgId: targetOrgId, stagingRows: dataset.flatRows.length };
}

// Copies the demo company into targetOrgId in the normalized 3NF tables AND staging.flat_sales.
// Idempotent: ON CONFLICT DO NOTHING means running it twice never duplicates rows.
export async function seedCompany(client, targetOrgId) {
	assertValidOrgId(targetOrgId);
	const dataset = buildDemoDataset();

	await client.query("BEGIN");
	try {
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);
		for (const row of dataset.flatRows) {
			await client.query(
				`INSERT INTO staging.flat_sales (
					org_id, line_id, order_ref, order_date,
					customer_name, customer_email, customer_city,
					category_name, product_names, quantities, unit_prices
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
				ON CONFLICT DO NOTHING`,
				[
					targetOrgId,
					row.line_id,
					row.order_ref,
					row.order_date,
					row.customer_name,
					row.customer_email,
					row.customer_city,
					row.category_name,
					row.product_names,
					row.quantities,
					row.unit_prices,
				],
			);
		}

		for (const c of dataset.categories) {
			await client.query(
				`INSERT INTO public.categories (org_id, category_id, name)
				VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
				[targetOrgId, c.categoryId, c.name],
			);
		}

		for (const p of dataset.products) {
			await client.query(
				`INSERT INTO public.products (org_id, product_id, name, category_id, price)
				VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
				[targetOrgId, p.productId, p.name, p.categoryId, p.price],
			);
		}

		for (const c of dataset.customers) {
			await client.query(
				`INSERT INTO public.customers (org_id, customer_id, name, email, city)
				VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
				[targetOrgId, c.customerId, c.name, c.email, c.city],
			);
		}

		for (const o of dataset.orders) {
			await client.query(
				`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
				VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
				[targetOrgId, o.orderId, o.orderDate, o.customerId],
			);
		}

		for (const item of dataset.atomicItems) {
			await client.query(
				`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
				VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
				[
					targetOrgId,
					item.orderId,
					item.lineNo,
					item.productId,
					item.quantity,
					item.unitPrice,
				],
			);
		}

		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}

	return {
		orgId: targetOrgId,
		categories: dataset.categories.length,
		products: dataset.products.length,
		customers: dataset.customers.length,
		orders: dataset.orders.length,
		orderItems: dataset.atomicItems.length,
		stagingRows: dataset.flatRows.length,
	};
}

function parseSeedArgs(argv) {
	const options = { orgId: null, stagingOnly: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--org-id") {
			options.orgId = argv[i + 1] ?? null;
			i += 1;
		} else if (arg === "--staging-only") {
			options.stagingOnly = true;
		} else {
			throw new Error(
				`Unknown argument "${arg}". Usage: npm run seed:company -- --org-id <ORG_ID> [--staging-only]`,
			);
		}
	}
	assertValidOrgId(options.orgId);
	return options;
}

const isMain =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
	try {
		const options = parseSeedArgs(process.argv.slice(2));
		const url = resolveMigrationDatabaseUrl();
		const client = new Client({ connectionString: normalizeDatabaseUrl(url) });
		client.on("error", (error) => {
			console.error(`[seed:company] database client error: ${error.message}`);
		});
		await client.connect();
		try {
			const result = options.stagingOnly
				? await loadStagingDemo(client, options.orgId)
				: await seedCompany(client, options.orgId);
			console.log(`Seeded database ${describeDatabaseTarget(url)}:`, result);
		} finally {
			await client.end().catch(() => {});
		}
	} catch (error) {
		console.error(`Seed failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
