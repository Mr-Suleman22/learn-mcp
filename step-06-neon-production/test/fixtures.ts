import { slug60 } from "../scripts/demo-data.mjs";

export const ORG_A = "org_alpha_sales";
export const ORG_B = "org_beta_sales";

export const A_MARKERS = [
	"Alpha",
	"alpha",
	"Contoso",
	"Fabrikam",
	"Old Alpha Town",
	"580",
];

export const B_MARKERS = [
	"Beta",
	"beta",
	"Umbrella",
	"Propeller",
	"Copper",
	"Marine",
	"1725",
	"1650",
];

export const A_EXPECTED = {
	totalRevenue: 580,
	orderCount: 3,
	unitsSold: 10,
	monthly: [
		{ month: "2026-11", order_count: 1, revenue: 160, units_sold: 4 },
		{ month: "2026-10", order_count: 2, revenue: 420, units_sold: 6 },
	],
	topProductIds: ["alpha-hydraulic-pump", "alpha-steel-gear", "alpha-unused-gasket"],
	topCustomerNames: ["Alpha Contoso Retail", "Alpha Fabrikam Shop"],
	unsoldProductIds: ["alpha-unused-gasket"],
	compareRevenueCheck: {
		flatRevenue: 580,
		normalizedRevenue: 580,
		naiveSingleCellRevenue: 260,
		revenueLostByNaiveSum: 320,
	},
	anomalyCounts: {
		multi_value_rows: 1,
		customers_with_multiple_cities: 1,
		customers_with_multiple_names: 1,
		customers_with_single_order: 1,
		unsold_catalog_products: 1,
	},
};

export const B_EXPECTED = {
	totalRevenue: 1725,
	orderCount: 2,
	unitsSold: 6,
};

type ClientLike = {
	query(text: string, values?: unknown[]): Promise<unknown>;
};

async function withTenant(
	client: ClientLike,
	orgId: string,
	fn: () => Promise<void>,
): Promise<void> {
	await client.query("BEGIN", []);
	try {
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		await fn();
		await client.query("COMMIT", []);
	} catch (error) {
		await client.query("ROLLBACK", []).catch(() => {});
		throw error;
	}
}

// Idempotent SQL fixture seeder using only client.query($1...) — runs from Node (pg.Client)
// and from workerd (node-postgres on cloudflare:sockets).
export async function seedFixturesOnClient(client: ClientLike): Promise<void> {
	const exec = (sql: string, values: unknown[]) =>
		client.query(sql, values);

	await withTenant(client, ORG_A, async () => {
	// Company A catalog and customers
	await exec(
		`INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		[ORG_A, "alpha-industrial", "Alpha Industrial"],
	);
	const aProducts = [
		["alpha-hydraulic-pump", "Alpha Hydraulic Pump", "100.00"],
		["alpha-steel-gear", "Alpha Steel Gear", "40.00"],
		["alpha-unused-gasket", "Alpha Unused Gasket", "12.50"],
	] as const;
	for (const [productId, name, price] of aProducts) {
		await exec(
			`INSERT INTO public.products (org_id, product_id, name, category_id, price)
			VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
			[ORG_A, productId, name, "alpha-industrial", price],
		);
	}
	const aCustomers = [
		[slug60("alpha-buyer@alpha.example"), "Alpha Contoso Retail", "alpha-buyer@alpha.example", "Alpha City North"],
		[slug60("fabrikam@alpha.example"), "Alpha Fabrikam Shop", "fabrikam@alpha.example", "Alpha City South"],
	] as const;
	for (const [customerId, name, email, city] of aCustomers) {
		await exec(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city)
			VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
			[ORG_A, customerId, name, email, city],
		);
	}
	const aOrders = [
		["a-ord-1", "2026-10-05", slug60("alpha-buyer@alpha.example")],
		["a-ord-2", "2026-10-20", slug60("alpha-buyer@alpha.example")],
		["a-ord-3", "2026-11-02", slug60("fabrikam@alpha.example")],
	] as const;
	for (const [orderId, orderDate, customerId] of aOrders) {
		await exec(
			`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
			VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
			[ORG_A, orderId, orderDate, customerId],
		);
	}
	const aItems = [
		["a-ord-1", 1, "alpha-hydraulic-pump", 2, "100.00"],
		["a-ord-1", 2, "alpha-steel-gear", 3, "40.00"],
		["a-ord-2", 1, "alpha-hydraulic-pump", 1, "100.00"],
		["a-ord-3", 1, "alpha-steel-gear", 4, "40.00"],
	] as const;
	for (const [orderId, lineNo, productId, qty, price] of aItems) {
		await exec(
			`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
			VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
			[ORG_A, orderId, lineNo, productId, qty, price],
		);
	}

	// Company A spreadsheet (with a multi-product cell, name variant, and old city variant)
	const aFlat = [
		[1, "a-ord-1", "2026-10-05", "Alpha Contoso Retail", "alpha-buyer@alpha.example", "Alpha City North", "Alpha Industrial", "Alpha Hydraulic Pump, Alpha Steel Gear", "2, 3", "100.00, 40.00"],
		[2, "a-ord-2", "2026-10-20", "Alpha Contoso Branch", "alpha-buyer@alpha.example", "Old Alpha Town", "Alpha Industrial", "Alpha Hydraulic Pump", "1", "100.00"],
		[3, "a-ord-3", "2026-11-02", "Alpha Fabrikam Shop", "fabrikam@alpha.example", "Alpha City South", "Alpha Industrial", "Alpha Steel Gear", "4", "40.00"],
	] as const;
	for (const row of aFlat) {
		await exec(
			`INSERT INTO staging.flat_sales (
				org_id, line_id, order_ref, order_date,
				customer_name, customer_email, customer_city,
				category_name, product_names, quantities, unit_prices
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
			[ORG_A, ...row],
		);
	}
	});

	await withTenant(client, ORG_B, async () => {
	// Company B catalog, customers, orders and spreadsheet (completely different names and totals)
	await exec(
		`INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		[ORG_B, "beta-marine", "Beta Marine"],
	);
	for (const [productId, name, price] of [
		["beta-titanium-propeller", "Beta Titanium Propeller", "500.00"],
		["beta-copper-valve", "Beta Copper Valve", "75.00"],
	] as const) {
		await exec(
			`INSERT INTO public.products (org_id, product_id, name, category_id, price)
			VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
			[ORG_B, productId, name, "beta-marine", price],
		);
	}
	await exec(
		`INSERT INTO public.customers (org_id, customer_id, name, email, city)
		VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
		[ORG_B, slug60("contact@beta-umbrella.example"), "Beta Umbrella Marine", "contact@beta-umbrella.example", "Beta Harbor"],
	);
	for (const [orderId, orderDate] of [
		["b-ord-1", "2026-11-10"],
		["b-ord-2", "2026-11-15"],
	] as const) {
		await exec(
			`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
			VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
			[ORG_B, orderId, orderDate, slug60("contact@beta-umbrella.example")],
		);
	}
	for (const [orderId, lineNo, productId, qty, price] of [
		["b-ord-1", 1, "beta-titanium-propeller", 3, "500.00"],
		["b-ord-1", 2, "beta-copper-valve", 2, "75.00"],
		["b-ord-2", 1, "beta-copper-valve", 1, "75.00"],
	] as const) {
		await exec(
			`INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
			VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
			[ORG_B, orderId, lineNo, productId, qty, price],
		);
	}
	const bFlat = [
		[1, "b-ord-1", "2026-11-10", "Beta Umbrella Marine", "contact@beta-umbrella.example", "Beta Harbor", "Beta Marine", "Beta Titanium Propeller, Beta Copper Valve", "3, 2", "500.00, 75.00"],
		[2, "b-ord-2", "2026-11-15", "Beta Umbrella Marine", "contact@beta-umbrella.example", "Beta Harbor", "Beta Marine", "Beta Copper Valve", "1", "75.00"],
	] as const;
	for (const row of bFlat) {
		await exec(
			`INSERT INTO staging.flat_sales (
				org_id, line_id, order_ref, order_date,
				customer_name, customer_email, customer_city,
				category_name, product_names, quantities, unit_prices
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT DO NOTHING`,
			[ORG_B, ...row],
		);
	}
	});
}
