export const DEMO_ORG_ID = "demo-stockroom";

export function slug60(value) {
	return String(value)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 60)
		.replace(/^-+|-+$/g, "");
}

export function toCents(decimalText) {
	const [whole, frac = ""] = String(decimalText).split(".");
	const frac2 = (frac + "0").slice(0, 2);
	return Number(whole) * 100 + Number(frac2);
}

export function fromCents(cents) {
	const sign = cents < 0 ? "-" : "";
	const abs = Math.abs(cents);
	const whole = Math.floor(abs / 100);
	const frac = String(abs % 100).padStart(2, "0");
	return `${sign}${whole}.${frac}`;
}

const CATEGORIES = ["Stationery", "Lighting", "Packaging", "Furniture"];

const PRODUCTS = [
	{ name: "A4 Notebook", category: "Stationery", price: "4.50" },
	{ name: "Spiral Notebook", category: "Stationery", price: "6.00" },
	{ name: "Gel Pen Pack", category: "Stationery", price: "3.25" },
	{ name: "LED Desk Lamp", category: "Lighting", price: "24.00" },
	{ name: "Clamp Work Light", category: "Lighting", price: "32.00" },
	{ name: "USB Reading Light", category: "Lighting", price: "15.50" },
	{ name: "Kraft Mailer Box", category: "Packaging", price: "2.40" },
	{ name: "Bubble Mailer Pack", category: "Packaging", price: "5.75" },
	{ name: "Heavy Cardboard Box", category: "Packaging", price: "3.80" },
	{ name: "Monitor Stand", category: "Furniture", price: "45.00" },
	{ name: "Cable Tray", category: "Furniture", price: "18.00" },
	{ name: "Foot Rest", category: "Furniture", price: "28.00" },
].map((p, index) => ({
	...p,
	priceCents: toCents(p.price),
	categoryIndex: CATEGORIES.indexOf(p.category),
	productIndex: index,
}));

const CUSTOMERS = [
	{ name: "City Mart Stores", email: "orders@citymartstores.example", city: "Karachi" },
	{ name: "Green Valley Mart", email: "orders@greenvalleymart.example", city: "Islamabad" },
	{ name: "Al-Madina Traders", email: "orders@almadinatraders.example", city: "Lahore" },
	{ name: "Bright Office Supplies", email: "info@brightoffice.example", city: "Islamabad" },
	{ name: "Metro Retail Group", email: "accounts@metroretail.example", city: "Faisalabad" },
	{ name: "Hilltop Distributors", email: "hello@hilltopdist.example", city: "Multan" },
	{ name: "Crescent Wholesale", email: "sales@crescentwholesale.example", city: "Lahore" },
	{ name: "Sunrise General Store", email: "buyer@sunrisegeneral.example", city: "Peshawar" },
	{ name: "Pearl Home & Office", email: "contact@pearlhomeoffice.example", city: "Karachi" },
	{ name: "North Star Supplies", email: "orders@northstarsupplies.example", city: "Sialkot" },
].map((c) => ({
	...c,
	customerId: slug60(c.email),
	nameVariant: `${c.name} Branch`,
}));

const MONTHS = [
	"2025-12",
	"2026-01",
	"2026-02",
	"2026-03",
	"2026-04",
	"2026-05",
	"2026-06",
	"2026-07",
	"2026-08",
	"2026-09",
	"2026-10",
	"2026-11",
];

function monthIndexOf(orderDate) {
	const key = orderDate.slice(0, 7);
	return MONTHS.indexOf(key);
}

function salePriceCents(product, orderDate) {
	// First four months sold at roughly 90% of today's list price (early-year discount),
	// later months at full list price — so catalog price (MAX) is today's price while
	// historical unit_price copies differ on older orders.
	if (monthIndexOf(orderDate) < 4) {
		return Math.round(product.priceCents * 0.9);
	}
	return product.priceCents;
}

// Pure, deterministic demo company dataset:
// - 12 months of orders (one spreadsheet row per order line, customer and product repeated)
// - 1NF break: a few rows hold two comma-separated products in one cell
// - update/name anomalies: minority of rows carry an old city or a name variant for the same email
let cached = null;

export function buildDemoDataset() {
	if (cached) return cached;

	const categories = CATEGORIES.map((name) => ({
		categoryId: slug60(name),
		name,
	}));

	const products = PRODUCTS.map((p) => ({
		productId: slug60(p.name),
		name: p.name,
		categoryId: categories[p.categoryIndex].categoryId,
		categoryName: p.category,
		price: p.price,
		priceCents: p.priceCents,
	}));

	const customers = CUSTOMERS.map((c) => ({
		customerId: c.customerId,
		name: c.name,
		email: c.email,
		city: c.city,
	}));

	const orders = [];
	const atomicItems = [];
	const baseRows = [];

	for (let m = 0; m < MONTHS.length; m += 1) {
		const days = ["05", "14", "23"];
		for (let k = 0; k < days.length; k += 1) {
			const idx = m * 3 + k;
			const orderDate = `${MONTHS[m]}-${days[k]}`;
			const orderId = `ord-${orderDate}`;
			const customer = CUSTOMERS[(m * 2 + k * 3) % CUSTOMERS.length];
			const itemCount = 2 + (idx % 2);
			orders.push({
				orderId,
				orderDate,
				customerId: customer.customerId,
			});

			for (let i = 0; i < itemCount; i += 1) {
				// gcd(7, 12) = 1: every block of 12 consecutive orders sells all 12 products.
				const product = PRODUCTS[(idx * 7 + i * 5) % PRODUCTS.length];
				const quantity = 1 + ((idx + i * 2) % 6);
				const unitPriceCents = salePriceCents(product, orderDate);
				baseRows.push({
					orderRef: orderId,
					orderDate,
					customer,
					primaryProduct: product,
					items: [{ product, quantity, unitPriceCents }],
				});
			}
		}
	}

	// 1NF anomaly: pack two same-category products into one spreadsheet cell on selected rows.
	const multiRowIndices = [];
	for (let i = 0; i < baseRows.length && multiRowIndices.length < 8; i += 1) {
		if ((i + 3) % 10 === 0) {
			multiRowIndices.push(i);
		}
	}
	for (const rowIdx of multiRowIndices) {
		const row = baseRows[rowIdx];
		const primary = row.items[0].product;
		const sameCategoryAlternatives = PRODUCTS.filter(
			(p) => p.category === primary.category && p.name !== primary.name,
		);
		const partner =
			sameCategoryAlternatives[rowIdx % sameCategoryAlternatives.length];
		const partnerQty = 1 + (rowIdx % 3);
		const partnerPriceCents = salePriceCents(partner, row.orderDate);
		row.items.push({
			product: partner,
			quantity: partnerQty,
			unitPriceCents: partnerPriceCents,
		});
	}

	// Assign spreadsheet line_ids per row and contiguous line_no per order.
	const flatRows = [];
	const lineNoByOrder = new Map();
	baseRows.forEach((row, index) => {
		const lineId = index + 1;
		const currentLineNo = lineNoByOrder.get(row.orderRef) ?? 0;
		flatRows.push({
			line_id: lineId,
			order_ref: row.orderRef,
			order_date: row.orderDate,
			customer_name: row.customer.name,
			customer_email: row.customer.email,
			customer_city: row.customer.city,
			category_name: row.primaryProduct.category,
			product_names: row.items.map((it) => it.product.name).join(", "),
			quantities: row.items.map((it) => String(it.quantity)).join(", "),
			unit_prices: row.items.map((it) => fromCents(it.unitPriceCents)).join(", "),
		});
		lineNoByOrder.set(row.orderRef, currentLineNo + row.items.length);
		row.items.forEach((item, pos) => {
			atomicItems.push({
				orderId: row.orderRef,
				lineNo: currentLineNo + pos + 1,
				orderDate: row.orderDate,
				productId: slug60(item.product.name),
				productName: item.product.name,
				quantity: item.quantity,
				unitPriceCents: item.unitPriceCents,
				unitPrice: fromCents(item.unitPriceCents),
			});
		});
	});

	// Apply update anomalies on minority subsets (strictly <25% of each customer's rows)
	// so the canonical value stays the strict mode() winner in 004.
	const applyMinorityVariant = (predicate, limitRatio, mutate) => {
		const matching = flatRows.filter(predicate);
		const count = Math.max(1, Math.floor(matching.length * limitRatio));
		for (let i = 0; i < Math.min(count, matching.length); i += 1) {
			mutate(matching[i], i);
		}
	};

	const city0Email = CUSTOMERS[0].email;
	applyMinorityVariant(
		(r) => r.customer_email === city0Email,
		0.2,
		(row) => {
			row.customer_city = "Lahore";
		},
	);
	applyMinorityVariant(
		(r) => r.customer_email === city0Email,
		0.2,
		(row) => {
			row.customer_name = CUSTOMERS[0].nameVariant;
		},
	);
	applyMinorityVariant(
		(r) => r.customer_email === CUSTOMERS[1].email,
		0.2,
		(row) => {
			row.customer_city = "Rawalpindi";
		},
	);

	// Self-check: every customer's canonical name and city is still the strict majority.
	for (const customer of customers) {
		const rows = flatRows.filter((r) => r.customer_email === customer.email);
		const nameMajority =
			rows.filter((r) => r.customer_name === customer.name).length;
		const cityMajority =
			rows.filter((r) => r.customer_city === customer.city).length;
		if (nameMajority * 2 <= rows.length || cityMajority * 2 <= rows.length) {
			throw new Error(`Demo anomaly ratio broke canonical majority for ${customer.email}`);
		}
	}

	cached = { categories, products, customers, orders, flatRows, atomicItems };
	return cached;
}
