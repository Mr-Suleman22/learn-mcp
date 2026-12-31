# Step 05 notes: Relational Databases and Normal Forms with Neon

Live server: https://learn-mcp-step-05.mrsuleman5747.workers.dev/mcp
Route: TODO-YOU-FILL-ONE-ROUTE
Hours: TODO-YOU-FILL-YOUR-HOURS

<!--
LEARNER-ONLY FIELDS (fill these in yourself before you submit — they are deliberately not invented here):
1. Live server: after you run prompt 7 and deploy, put the real URL on one line, for example:
   Live server: https://learn-mcp-step-05.<your-subdomain>.workers.dev/mcp
2. Route: keep ONE route only, no slashes (for example: Route: On my own).
3. Hours: put your real build hours with numbers (for example: Hours: in class 0 · at home 6 · total 6).
4. Test in Claude (claude.ai or Claude Desktop) and ChatGPT (custom MCP server in ChatGPT Plugins) and save
   claude.png and chatgpt.png in this folder, cropped of anything private. Seed your own company's org_id first
   (see "Running it and seeding your own company" below) so the model answers with data your account can read.
5. Answer the 15 practice questions on your own before opening the key and write your own `Practice:` line below.
6. Write the three Reflection lines at the bottom in your own words.
-->

## Live deploy and database status

- Migrations `001`–`004` applied cleanly to Neon Postgres after fixing a Postgres `GROUP BY` error in `004_normalize_3nf.sql` (the `customers` insert now groups the canonical email in a subquery before deriving `customer_id`), and the database was seeded successfully for org `yyrgfsMvrqRJots7YMYGpgfIbGuqtijq`: 4 categories, 12 products, 10 customers, 36 orders, 98 orderItems, 90 stagingRows. Total revenue over `order_items` is `5550.46`, matching `staging.flat_sales`. The Worker is deployed at the live `/mcp` URL above with `BETTER_AUTH_SECRET` and `DATABASE_URL` set as secrets.
- `npm test` hit HTTP 401 from the Neon API only because `.env.test` still has placeholder `NEON_API_KEY`, `NEON_PROJECT_ID` and `NEON_PARENT_BRANCH_ID` values, which the test setup needs to create and delete its throwaway `test-run-*` branches (the connection string alone cannot run the suite).

## What I built and how to run it

This step turns the Step 04 MCP server into a tenant-scoped sales database server on Neon Postgres while keeping D1 strictly for authentication and dropping Workers KV (`NOTES`) completely:

- **Auth and tenants (D1, unchanged from Step 04):** Better Auth on Cloudflare D1 (`DB` binding) handles sign-in, OAuth tokens, organizations and memberships. `src/auth.ts` puts the active company in the `orgId` JWT claim. On every `/mcp` request `resolveTenantContext` (`src/index.ts`) re-checks membership in D1 `member` so a removed member gets 403 on the very next call, and passes `{ orgId, databaseUrl: env.DATABASE_URL }` into `registerSalesTools`. Only the D1 admin-only tool `list_company_members` still queries D1.
- **Business data (Neon Postgres via `pg`):** `src/db.ts` opens a `pg` `Client` per request using `env.DATABASE_URL` (a pooled `-pooler` connection string in Step 5; Step 6 switches this single function to `env.HYPERDRIVE.connectionString`). It attaches `client.on("error", ...)` to every `Client` so an idle/dropped socket error is logged instead of becoming an unhandled error, normalizes the SSL mode for Postgres SSL negotiation, and sanitizes database errors in tool responses so connection strings never leak to the model.
- **Migrations (`db/migrations/001`–`004`, run by `scripts/migrate.mjs` in Node, never inside the Worker or `/mcp`):**
  - `public.schema_migrations` records each applied file's name and SHA-256 checksum.
  - All pending files run inside **one transaction** under `pg_advisory_xact_lock` with a `SAVEPOINT` per file: a failure rolls back the whole batch (no half-migrated database) and leaves `schema_migrations` untouched.
  - Re-running is idempotent (already-applied files are skipped), and editing an already-applied file is refused with a checksum-mismatch error. Later steps add `005_...` and never rename or edit an applied file.
- **Three read-only MCP tools (`src/sales/tools.ts`, `queries.ts`, `schema.ts`):** all are `readOnlyHint: true`, `destructiveHint: false`, scoped to the token's `orgId` with `WHERE org_id = $1` and composite joins on `org_id`, and return structured JSON plus a short text summary.
  - `describe_schema` — live `pg_catalog` metadata (`pg_class`, `pg_attribute`, `pg_namespace`, `pg_constraint` via `format_type`; tables, columns, types, nullability, primary keys, unique constraints, foreign keys) for the five business tables in `BUSINESS_TABLES_ORDER` (`customers`, `categories`, `products`, `orders`, `order_items`); never returns sample rows.
  - `answer_business_question` — `question` is a Zod `z.enum` of 10 fixed questions, each backed by a fixed parameterized SQL statement in `ANSWER_SQL`: `total_revenue`, `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `average_order_value`, `repeat_customers`, `revenue_by_city`, `recent_orders`, `products_without_sales`.
  - `compare_designs` — runs one of 5 questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_city`, `average_order_value`) against both `staging.flat_sales` (unnested on the fly) and the 3NF `public` tables, returning `flat` vs `normalized` results, a `revenueCheck` (`flatRevenue`, `normalizedRevenue`, `naiveSingleCellRevenue`, `revenueLostByNaiveSum`), human-readable `differences` (for example customers split across two city spellings or names in staging vs one row in 3NF), and five counted `anomalies` (`multi_value_rows`, `customers_with_multiple_cities`, `customers_with_multiple_names`, `customers_with_single_order`, `unsold_catalog_products`).
  - Raw SQL is never accepted: every input schema is `z.object({...}).strict()`, so passing `sql`, `orgId` or `userId` in tool arguments is rejected at validation time, and the company always comes from the verified token.

### Running it and seeding your own company

All database URLs stay in git-ignored files (`.gitignore` ignores `.dev.vars*` and `.env*`, allowing only the `.example` templates). `npm run db:migrate` and `npm run seed:company` resolve the URL from `MIGRATION_DATABASE_URL` in `.env.migrate` (use the **direct/unpooled** `dev` branch URL here so DDL and locks run on a direct session), falling back to `DATABASE_URL` in `.dev.vars` (`-pooler` URL for `dev`, used by the Worker). Never point either file at `main` or `step-05` while experimenting.

```bash
npm install
npm run typecheck          # cf workers types && tsc
npm test                   # needs .env.test (see "Verification and test architecture" below)
npm run build              # local cf build (Vite plugin, bundles pg for Workers)

# Work only on dev (in .env.migrate: MIGRATION_DATABASE_URL = dev direct URL; in .dev.vars: DATABASE_URL = dev -pooler URL):
npm run db:migrate                                                # applies 001-004 to dev and records checksums
node scripts/seed-company.mjs --org-id demo-stockroom              # demo company for compare_designs examples
node scripts/seed-company.mjs --org-id <YOUR_D1_ORGANIZATION_ID>   # seeds the sample data into YOUR company

npm run dev                                                       # local Worker on http://localhost:8787/mcp
# MCP Inspector against http://localhost:8787/mcp for local OAuth sign-in; deploy (prompt 7) only when ready.
```

To find `<YOUR_D1_ORGANIZATION_ID>` after signing in once on `dev` (or locally), list organization IDs in this step's D1 database (IDs and names only — never secrets):

```bash
npx cf d1 execute 8d3f941f-7084-4217-b2ac-1301ead7871a --local --command "SELECT id, name, slug FROM organization"
# or against remote D1 if you signed in on the deployed Worker: add --remote instead of --local
```

The seed script (`scripts/seed-company.mjs`) inserts `ON CONFLICT DO NOTHING` inside one transaction, so running it twice for the same company never duplicates rows and never touches another company's rows. Both a company seeded via the staging pipeline (`001` → `loadStagingDemo` → `002`–`004`) and a company seeded directly with `seedCompany` end up with identical 3NF business rows (asserted by `test/db/migrations.test.ts`).

### Tables, rows, primary keys and foreign keys (prompt 3 explanation)

Using the tables this step creates:

- A **table** is one kind of fact: `customers` holds companies we sell to, `orders` holds order headers, `order_items` holds the individual product lines of those orders.
- A **row** is one record of that kind: one customer (`orders@citymartstores.example`), one order, or one line selling 4 notebooks on that order.
- A **primary key** uniquely identifies a row and is never null. Here every primary key starts with `org_id` (the tenant): `PRIMARY KEY (org_id, customer_id)`, `PRIMARY KEY (org_id, order_id)` on `orders`, and `PRIMARY KEY (org_id, order_id, line_no)` on `order_items` (line 1 and line 2 of the same order are different rows; the same order number in two different companies is also two different rows).
- A **foreign key** is a reference from one row to another row's key that Postgres checks on insert, update and delete. `orders` has `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)` and `order_items` references both `orders (org_id, order_id)` and `products (org_id, product_id)`. Including `org_id` in every FK means a row in company A cannot point at company B's customer, order or product — Postgres rejects it with SQLSTATE `23503`. None of these FKs uses `ON DELETE CASCADE`, so deleting a customer or order that still has lines is refused rather than silently wiping sales history (and deleting an order in company B never deletes company A's rows — SQLSTATE `23503` protects referenced rows even across companies because `(org_id, ...)` keys are disjoint).
- **NOT NULL, CHECK and UNIQUE constraints** enforce facts even if a buggy query forgets them: `org_id`, names, dates, quantities and prices are `NOT NULL`; `quantity > 0`, `line_no > 0` and non-negative prices are `CHECK` constraints (`23514` on violation); `UNIQUE (org_id, email)` and `UNIQUE (org_id, name)` prevent duplicate customers or product names inside one company while allowing the same email or product name in different companies.

## The messy spreadsheet and the three normal forms

The sample dataset (`scripts/demo-data.mjs`) represents 12 months (`2025-12` to `2026-11`) of sales for a company: **36 orders**, **90 spreadsheet rows** in `staging.flat_sales` (one row per spreadsheet line, ~2.5 lines per order, with 2 products packed into a comma-separated cell on **8 rows** so those 8 rows expand into 16 items and the total is **98** atomic order lines: 90 - 8 + 16 = 98), **12 products** across **4 categories**, and **10 customers**. In months 1–4 products sold at an early-year discount (~90% of list price); later months sold at full list price. Two customers appear under two different cities (multi-city anomaly: City Mart Stores in Karachi/Lahore, Green Valley Mart in Islamabad/Rawalpindi) and one customer appears under two slightly different names (`City Mart Stores` vs `City Mart Stores Branch`), mirroring a spreadsheet typed by hand over a year.

### Prompt 4: seeing update, insert and delete anomalies in `staging.flat_sales`

To reproduce prompt 4 on `dev` without leaving test mutations behind:

1. Create a temporary folder outside the repo with **only** `001_staging_flat_sales.sql` copied into it, run `npm run db:migrate -- --dir <that-folder>` (applies and records only `001`), then load staging rows with `npm run seed:company -- --org-id demo-stockroom --staging-only`.
2. Run the queries below with `node scripts/query.mjs "<SQL>"`. **It wraps every run in `BEGIN ... ROLLBACK` by default**, so you see the anomalies inside the transaction and `staging.flat_sales` stays clean for `compare_designs`.

Each numbered block below is one `node scripts/query.mjs "<SQL>"` call. Do not put `BEGIN`/`ROLLBACK` inside the SQL yourself: `scripts/query.mjs` already wraps the whole call in `BEGIN ... ROLLBACK`, so every change below is undone as soon as you see it.

**Baseline and the 1NF comma-separated cells:**

```sql
SELECT COUNT(*) AS total_rows,
       COUNT(*) FILTER (WHERE position(',' in product_names) > 0) AS multi_value_rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom';

SELECT line_id, order_ref, customer_name, customer_city, category_name, product_names, quantities, unit_prices
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND position(',' in product_names) > 0
ORDER BY line_id;
```

Expected: `total_rows = 90`, `multi_value_rows = 8`. The second query returns the 8 packed cells, e.g. `line_id 8` (`ord-2026-01-05`) with `product_names = 'Monitor Stand, Foot Rest'`, `quantities = '4, 2'`, `unit_prices = '40.50, 25.20'`. A naive `SELECT SUM(unit_prices::numeric) FROM staging.flat_sales WHERE org_id = 'demo-stockroom';` (run on its own) fails with SQLSTATE `22P02` (`invalid input syntax for type numeric: "40.50, 25.20"`) because two prices sit in one cell.

**1) Update anomaly — moving a customer updates some rows and strands others:**

```sql
SELECT customer_city, COUNT(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@citymartstores.example'
GROUP BY customer_city ORDER BY customer_city;

UPDATE staging.flat_sales
SET customer_city = 'Multan'
WHERE org_id = 'demo-stockroom'
  AND customer_email = 'orders@citymartstores.example'
  AND order_ref = (
    SELECT order_ref FROM staging.flat_sales
    WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@citymartstores.example'
      AND customer_city = 'Karachi'
    ORDER BY line_id LIMIT 1
  );

SELECT customer_city, COUNT(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@citymartstores.example'
GROUP BY customer_city ORDER BY customer_city;
```

Expected: before → `Karachi: 10, Lahore: 2` (already inconsistent from hand-typed history). The `UPDATE` touches 2 rows of one order (`ord-2026-02-23`), and after → `Karachi: 8, Lahore: 2, Multan: 2`. One `customer_email` now maps to **three** cities: we meant to move the customer to Multan, updated only one order's lines, and left 8 rows still saying Karachi (and 2 saying Lahore).

**2) Insert anomaly — cannot add a new customer or product until an order exists:**

```sql
INSERT INTO staging.flat_sales
  (org_id, line_id, order_ref, order_date, customer_name, customer_email, customer_city, category_name, product_names)
VALUES
  ('demo-stockroom', 9999, 'PENDING-ORDER', '2026-12-15', 'New Lead Co', 'lead@example.com', 'Multan', 'Stationery', 'A5 Dot Grid Notebook');
```

Expected: fails immediately with SQLSTATE `23502`: `null value in column "quantities" of relation "flat_sales" violates not-null constraint`. Every column is `NOT NULL` and describes a sale line (`order_ref`, `order_date`, `quantities`, `unit_prices`), so there is nowhere to record `New Lead Co` in Multan or the new `A5 Dot Grid Notebook` product's category and list price until a sale happens. The only way around it in a flat sheet is inventing a fake order with fake quantities/prices, which then pollutes revenue reports.

**3) Delete anomaly — removing sales rows also erases the only copy of the customer:**

```sql
SELECT customer_name, customer_city, COUNT(*) AS sales_rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@northstarsupplies.example'
GROUP BY customer_name, customer_city;

DELETE FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@northstarsupplies.example';

SELECT customer_name, customer_city, COUNT(*) AS sales_rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@northstarsupplies.example'
GROUP BY customer_name, customer_city;

SELECT COUNT(*) AS company_total_rows FROM staging.flat_sales WHERE org_id = 'demo-stockroom';
```

Expected: first SELECT → `North Star Supplies | Sialkot | 5`. `DELETE 5` runs. Second SELECT → **0 rows**: North Star Supplies' name and city have vanished from the database along with their orders, because `staging.flat_sales` is the *only* place customer facts live. The fourth query also shows company sales rows dropping `90 → 85`. (The same thing happens to a product: delete all rows mentioning `Kraft Mailer Box` and its name, category and `2.40` price disappear together.) Rolling back restores all 90 rows.

After inspecting the staging anomalies, run the full `npm run db:migrate` (skips `001`, applies `002`–`004`) and `npm run seed:company -- --org-id demo-stockroom`. `test/db/migrations.test.ts` runs this exact staging-first flow against real Postgres and asserts `90` flat rows, `8` multi-value rows, `2` multi-city customers, `1` multi-name customer, `22P02` on the naive cast, and `98` lines in both `staging.sales_1nf` and `public.order_items`.

### 1NF — atomic values, no repeating groups (`db/migrations/002_normalize_1nf.sql`)

- **Rule:** every cell holds one atomic value of its column's type; no repeating groups or comma-separated lists.
- **Exact columns that break it:** `product_names`, `quantities` and `unit_prices` in `staging.flat_sales` each hold comma-separated lists on the 8 multi-item rows (for example `'A4 Notebook, Spiral Notebook'`). `order_date` is also `text` rather than a `date`.
- **Migration and move:** `staging.sales_1nf` has key `PRIMARY KEY (org_id, order_id, line_no)`. SQL splits all three cells by position with `unnest(string_to_array(..., ',')) WITH ORDINALITY` joined by matching ordinals, casts `quantity` to `integer` and `unit_price` to `numeric(12,2)`, converts `order_date` to `date`, and assigns contiguous `line_no` per `(org_id, order_id)` with `row_number() OVER (PARTITION BY org_id, order_id ORDER BY line_id, item_ord)`. `CHECK (line_no > 0)`, `CHECK (quantity > 0)` and `CHECK (unit_price >= 0)` are enforced.
- **What 1NF still leaves wrong:** customer name/city/email repeat on every line and still disagree between orders, and category/product facts repeat on every line.

### 2NF — full functional dependence on the whole key (`db/migrations/003_normalize_2nf.sql`)

- **Rule:** in a table with a composite key, every non-key column must depend on **all** parts of the key, not just some of them.
- **Exact columns that break it:** in `staging.sales_1nf` the key is `(org_id, order_id, line_no)`. `order_date`, `customer_name`, `customer_email` and `customer_city` describe the **order** and depend only on `(org_id, order_id)` — the `line_no` part of the key is irrelevant to them, so they repeat on every line.
- **Migration and move:** split into `staging.orders_2nf` (`PRIMARY KEY (org_id, order_id)`: `order_date`, `customer_email`, `customer_name`, `customer_city`, taking one row per order via `row_number() ... WHERE rn = 1`) and `staging.order_lines_2nf` (`PRIMARY KEY (org_id, order_id, line_no)`: `product_name`, `category_name`, `quantity`, `unit_price`, with `FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id)`).
- **What 2NF still leaves wrong:** on `orders_2nf`, `customer_name` and `customer_city` depend on **which customer** placed the order (`customer_email`), not on `order_id`; on `order_lines_2nf`, `category_name` depends on `product_name` (another non-key column), not on this order line.

### 3NF — no non-key column depends on another non-key column (`db/migrations/004_normalize_3nf.sql`)

- **Rule:** remove transitive dependencies: non-key attributes must depend on the key, the whole key, and nothing but the key (within a table).
- **Exact columns that break it after 2NF:**
  - `customer_name` and `customer_city` on `orders_2nf` depend on `customer_email` (a non-key column), not on `order_id`.
  - `category_name` and `product_name` on `staging.order_lines_2nf` describe the **product** (via `product_name`), not this specific `(order_id, line_no)`: `product_name` belongs in `products` keyed by `product_id`, and `category_name` belongs in `categories` reached through `products.category_id`. `order_items` therefore stores `product_id` (a foreign key) plus only line-specific facts (`quantity`, `unit_price`) instead of repeating product name and category on every line.
  - Current catalog list price belongs to the product (`products.price`), not the order line; historical `unit_price` stays on `order_items` on purpose (see next section).
- **Migration and move:** five clean tables in `public`:
  - `categories (org_id, category_id, name)` — `PK (org_id, category_id)`, `UNIQUE (org_id, name)`.
  - `products (org_id, product_id, name, category_id, price)` — `PK (org_id, product_id)`, `UNIQUE (org_id, name)`, `FK (org_id, category_id) -> categories`, `CHECK (price >= 0)`. `price` is the current catalog price (`MAX(unit_price)` observed, so early-year discounted months don't drag today's catalog price down while discounted sale prices stay intact on the order lines).
  - `customers (org_id, customer_id, name, email, city)` — `PK (org_id, customer_id)`, `UNIQUE (org_id, email)`. Canonical `name` and `city` per email are chosen deterministically with Postgres ordered-set aggregate `mode() WITHIN GROUP (ORDER BY ...)` (most frequent value; ties broken by sort order), and IDs are deterministic slugs (`trim(both '-' from left(lower(regexp_replace(..., '[^a-zA-Z0-9]+', '-', 'g')), 60))`), matching `slug60` in `scripts/demo-data.mjs`.
  - `orders (org_id, order_id, order_date, customer_id)` — `PK (org_id, order_id)`, `FK (org_id, customer_id) -> customers`. No customer name or city here — `orders` points to one `customers` row.
  - `order_items (org_id, order_id, line_no, product_id, quantity, unit_price)` — `PK (org_id, order_id, line_no)`, `FK (org_id, order_id) -> orders`, `FK (org_id, product_id) -> products`, `CHECK (line_no > 0)`, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`. Indexes: `(org_id, order_date)` and `(org_id, customer_id)` on `orders`, and `(org_id, product_id)` on `order_items`, so tenant-scoped lookups and joins always start from `org_id`.

### Why `order_items.unit_price` is kept as a copy on purpose

Keeping `unit_price` on `order_items` is a **deliberate, bounded 3NF exception**, and `test/db/constraints.test.ts` proves its behavior on real Postgres:

- `unit_price` is the **price charged on that specific sale line** (including negotiated or early-year discounts), not a copy of the catalog's current price. In our dataset the first four months sold at ~90% of today's list price, so two lines for the same product in different months legitimately have different `unit_price` values.
- If we joined `products.price` to compute historical revenue instead, a single `UPDATE products SET price = ...` would **rewrite history**: last October's revenue would silently change to October quantities times December's list price. In our constraint test, raising catalog price leaves historical line totals and `380` revenue on a fixture set unchanged.
- Two things that *would* be unsafe redundancy are deliberately **not** stored: `line_total` (always derivable as `quantity * unit_price`, so storing it invites drift) and `product_name` on `order_items` (pure description, always available from `products` via `product_id`; only the **price agreed at sale time** is copied on purpose). `compare_designs` therefore reconciles `flatRevenue === normalizedRevenue` exactly (checked to the cent) while also reporting `naiveSingleCellRevenue` — what a careless analyst gets by casting only single-product `unit_prices` cells (`unit_prices::numeric` filtered to rows without a comma), which drops multi-product rows and loses real revenue.

### Row counts at each stage (expected on `dev` for `org_id = 'demo-stockroom'`)

| Stage / table | Rows | What changed |
| --- | --- | --- |
| `staging.flat_sales` (raw spreadsheet, `001` + `--staging-only` seed) | 90 (8 with multi-value cells) | One row per spreadsheet line, customer and product facts repeated |
| `staging.sales_1nf` (after `002`, 1NF) | 98 (across 36 distinct `order_id`s) | 8 packed cells split: 90 + 8 extra products = 98 atomic rows; key `(org_id, order_id, line_no)` |
| `staging.orders_2nf` (after `003`, 2NF) | 36 | Order-level facts moved once per order; PK `(org_id, order_id)` |
| `staging.order_lines_2nf` (after `003`, 2NF) | 98 | Line-level facts only, `FK (org_id, order_id) -> orders_2nf` |
| `public.customers` / `public.categories` / `public.products` (after `004`, 3NF) | 10 / 4 / 12 | One row per company-customer, company-category and company-product; canonical city via `mode()` |
| `public.orders` / `public.order_items` (after `004`, 3NF) | 36 / 98 | Only keys plus order/line facts; `unit_price` kept on each line |

Total revenue check: `SUM(quantity * unit_price)` over `demo-stockroom`'s `public.order_items` equals **`5550.46`** — identical to the sum over unnested `staging.flat_sales` and to `seedCompany`. Verify on `dev` with:

```sql
SELECT 'sales_1nf' AS stage, COUNT(*) AS rows FROM staging.sales_1nf WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'orders_2nf', COUNT(*) FROM staging.orders_2nf WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'order_lines_2nf', COUNT(*) FROM staging.order_lines_2nf WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'customers', COUNT(*) FROM public.customers WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'categories', COUNT(*) FROM public.categories WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'products', COUNT(*) FROM public.products WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'orders', COUNT(*) FROM public.orders WHERE org_id = 'demo-stockroom'
UNION ALL SELECT 'order_items', COUNT(*) FROM public.order_items WHERE org_id = 'demo-stockroom'
ORDER BY stage;

SELECT SUM(quantity * unit_price) AS total_revenue
FROM public.order_items
WHERE org_id = 'demo-stockroom';
```

## Why `org_id` is in every key (and never in tool input)

This is **model 1 (shared tables)** from [book lesson 19.7: Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/): one set of business tables shared by all companies, with the tenant column `org_id` on every row, and the company resolved only from the verified token on each request (Step 6 adds forced row-level security on top, Step 7 generalises tenancy).

- **Tenancy comes from the verified token only:** `orgId` comes from Better Auth's JWT (`orgId` claim, or the session's active organization resolved by Better Auth), and membership is re-checked in D1 `member` on every request. No tool, resource or prompt accepts `orgId` or `userId` as input; `.strict()` Zod schemas reject them if a model or caller tries.
- **Defense in depth inside SQL:** every table's primary key, unique constraint and foreign key begins with `org_id` (`(org_id, order_id)`, `(org_id, customer_id)` FKs, etc.), and every query filters `WHERE org_id = $1` and joins on `a.org_id = b.org_id`. Even a query that forgot `WHERE org_id = ...` on a join cannot join company A's `order_items` to company B's `products` if it joins on both `product_id` and `org_id` — cross-company `product_id` collisions resolve to zero rows, and cross-company FK inserts fail with `23503`. Tests seed a second company (`org_beta_sales`) with deliberately distinct cities, names and figures (`1725` revenue) and verify none of its markers ever appears in company A's responses for any of the 10 business questions or 5 comparisons.
- **Ready for Step 6 RLS and Hyperdrive:** because `org_id` is already the leading column of every key, index and foreign key and every query parameterizes `org_id`, Step 6 can turn on `FORCE ROW LEVEL SECURITY` with `current_setting('app.tenant_id', true)` policies and switch `src/db.ts` from `env.DATABASE_URL` to `env.HYPERDRIVE.connectionString` without redesigning a single table or tool.

## ER diagram

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
    ORDERS ||--o{ ORDER_ITEMS : "has lines (org_id, order_id)"
    CATEGORIES ||--o{ PRODUCTS : "groups (org_id, category_id)"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold on (org_id, product_id)"

    CUSTOMERS {
        text org_id PK "tenant from verified token"
        text customer_id PK "composite PK (org_id, customer_id)"
        text name "canonical mode name"
        text email "UNIQUE (org_id, email)"
        text city "canonical mode city"
    }

    CATEGORIES {
        text org_id PK "tenant"
        text category_id PK "composite PK (org_id, category_id)"
        text name "UNIQUE (org_id, name)"
    }

    PRODUCTS {
        text org_id PK "tenant, part of FK to CATEGORIES"
        text product_id PK "composite PK (org_id, product_id)"
        text name "UNIQUE (org_id, name)"
        text category_id FK "part of FK (org_id, category_id)"
        numeric price "catalog price (MAX unit_price), CHECK >= 0"
    }

    ORDERS {
        text org_id PK "tenant"
        text order_id PK "composite PK (org_id, order_id)"
        date order_date "indexed with org_id"
        text customer_id FK "part of FK (org_id, customer_id)"
    }

    ORDER_ITEMS {
        text org_id PK "tenant"
        text order_id PK "part of PK and FK (org_id, order_id)"
        integer line_no PK "CHECK > 0"
        text product_id FK "part of FK (org_id, product_id)"
        integer quantity "CHECK > 0"
        numeric unit_price "price charged at sale (copy on purpose), CHECK >= 0"
    }
```

In Mermaid's notation `||--o{` means "one parent row to zero or more child rows". Every relationship line is a **composite foreign key that includes `org_id`**, and none cascades deletes. Staging tables (`staging.flat_sales`, `staging.sales_1nf`, `staging.orders_2nf`, `staging.order_lines_2nf`) also carry `org_id` in their primary keys (`(org_id, line_id)` and `(org_id, order_id, line_no)` / `(org_id, order_id)`) and are kept in the `staging` schema so `compare_designs` can still contrast the messy spreadsheet with the 3NF schema.

## Database branch strategy and safety rules

| Branch | Role | What is allowed on it |
| --- | --- | --- |
| `main` (or `NEON_PARENT_BRANCH_ID`) | Clean parent branch | Never migrate or seed it. Kept clean so per-run test branches and fresh grading branches start empty. Never call `connection_uri` on it. |
| `dev` | Your workbench (branched from `step-05`) | All prompt 3–6 experiments, prompt-4 staging demonstrations, `npm run db:migrate`, seed scripts and local `npm run dev`. `.dev.vars` holds `dev`'s pooled `-pooler` `DATABASE_URL`; `.env.migrate` holds `dev`'s direct `MIGRATION_DATABASE_URL`. |
| `step-05` | Pristine branch for grading this step | Left untouched while developing and verifying on `dev`. Migrated and seeded only after passing verification on `dev` and a fresh test branch, then frozen during grading. Never call `connection_uri` on it. |
| `test-run-*` | Throwaway branches created by `npm test` | Created by `test/db/global-setup.ts` from `NEON_PARENT_BRANCH_ID` (2 per run, one for `node-db` and one for `worker`), deleted in teardown. Never used for manual work. |

Key rules:

- **Neon branches never merge back.** Later steps branch `step-06` from `step-05` and continue numbering at `005_...` — never edit or rename an applied migration (the runner refuses checksum changes anyway). Free Neon plans allow 10 branches: `main`, `dev` and `step-05` use 3, and a test run briefly uses 2 more (5 peak). Stale `test-run-*` branches left behind by an interrupted run are cleaned up automatically at the start of a run, but only branches belonging to that same Vitest project (`test-run-node-db-` or `test-run-worker-`) and older than 60 minutes — so the two parallel projects and overlapping `npm test` runs never delete each other's live branch, and never touch `main`, `dev`, `step-05` or the parent branch.
- **Never request `connection_uri` for `main`, `dev` or `step-05`:** Neon's `GET /projects/{id}/connection_uri` endpoint **resets that role's password on every call**. Our test setup calls it **only** on a brand-new `test-run-*` branch it just created, and teardown deletes that branch (and its endpoints) via `DELETE /branches/{id}`.
- **Expiry:** test branches request `expires_at` (+2 hours) so an interrupted run still self-cleans on Neon's side, falling back to creating without `expires_at` if the project/plan rejects it, with polling on endpoint state until `active` before connecting.

## Verification and test architecture

### Automated tests run against real Postgres, never a mock or the developer's branches

`vitest.config.ts` defines two projects that both use `test/db/global-setup.ts`:

- `node-db` (`environment: "node"`, `test/db/**/*.test.ts`) imports `scripts/migrate.mjs` and `scripts/seed-company.mjs` directly and runs SQL through `pg` in Node.
  - `migrations.test.ts`: fresh `001`–`004` apply, idempotency, `schema_migrations` checksums, checksum-mismatch refusal, all-or-nothing rollback on mid-batch SQL failure (neither tables nor `schema_migrations` rows survive), rejection of bad filenames/`000_`/duplicate numbers/empty files before touching SQL, the full prompt-4 staging-first flow, exact tuple and cent-exact parity between SQL-migrated 3NF data and `seedCompany`, and `listMigrations` ordering/numbering. Also verifies that primary keys on all five business tables include `org_id`.
  - `constraints.test.ts`: proves SQLSTATE codes on real Postgres in isolated per-test scratch databases (`t_<hex>` created on the run branch and dropped with `WITH (FORCE)` in `finally`): `23514` CHECK violations on business and staging 1NF tables, `23502` null `org_id`, `23503` cross-company FK violations and non-cascading deletes, `23505` duplicate `(org_id, email)`/`(org_id, name)` inside one company but success for the same email/name in another company, same `order_id` across two companies, insertable unsold catalog products, single-row customer city update immediately reflected on all its orders, catalog price change never altering historical `unit_price` or revenue, and `seedCompany` idempotency plus cross-company delete isolation.
- `worker` (`@cloudflare/vitest-plugin`, `test/auth.test.ts`, `test/cimd-transport.test.ts`, `test/worker/sales-tools.test.ts`) runs the MCP server inside `workerd` with real Better Auth OAuth tokens obtained through Better Auth's OAuth authorization flow (with organization claims and matching D1 `member` rows).
  - `worker` project `cloudflareTest` `miniflare.bindings` explicitly sets `DATABASE_URL: inject("testDatabaseUrl")`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`. In `@cloudflare/vitest-plugin`, user `miniflare` `bindings` override `.dev.vars`, so even after you put a real `dev` `DATABASE_URL` in `.dev.vars` tests **always** use the throwaway test branch's pooled `-pooler` URL and never touch `dev`.
  - Tests assert: `env.NOTES` is undefined and D1 has only auth tables; `tools/list` exposes the 4 expected read-only tools with tight schemas (no `orgId`/`userId` inputs); `describe_schema` matches Zod output and real PK/FK/UNIQUE structure; all 10 business questions return exact fixture oracles (for example Org A total revenue `580` from 3 orders / 10 units, monthly buckets `2026-10: 420`, `2026-11: 160`, `naiveSingleCellRevenue: 260` losing `320`) and agree with direct `pg` queries from the Worker; all 5 `compare_designs` questions validate against their Zod output schemas and report anomalies and `differences`; spoofed `orgId` or SQL strings are rejected without leaking; company B's markers never appear in company A's results (and vice versa); an empty fresh company sees only its own empty results; auth returns 401 without a token (with `WWW-Authenticate`), scopes data per company, enforces admin-only `list_company_members` with live role demotion, returns 403 for a removed member on the next call, and refuses cross-company spoofing.
- Each project runs its own `globalSetup`, so a full `npm test` creates at most 2 `test-run-*` branches (one per project) and deletes both at the end (also deleting the branch on setup failure).

### Results verified locally so far

- `npm run typecheck` (`cf workers types && tsc`, strict TypeScript): **passes with 0 errors**.
- `npm run build` (`cf build` → Cloudflare Vite plugin): **passes**, and the built Worker bundle uses `pg`'s `pg-cloudflare` `CloudflareSocket` shim over `cloudflare:sockets` (`startTls` for TLS), so `pg` connects to Neon from workerd without `nodejs_compat` in `cloudflare.config.ts` (compatibility is default at `compatibilityDate: "2026-12-29"`).
- `work-checker` static checks:
  - `secrets`: **no secrets in any committable file** (only the git-ignored `.dev.vars` is flagged, as expected).
  - `rules`: all stack, config, Zod `z.object(...)` wrapping, `createMcpHandler`, no-in-memory-state and naming rules hold. One heuristic exception remains and is expected: `userId` appears inside `list_company_members`'s **`outputSchema`** (listing company members' user IDs to an admin) — it is **not** a tool input (`inputSchema` is `z.object({})`).
  - `.gitignore` verified so `.env.migrate.example` and `.env.test.example` are committable while `.env.migrate`, `.env.test` and `.dev.vars` are ignored.
- Static SQL and test review (done in place of live Postgres runs while `.env.test` is missing):
  - Fixed `COUNT(o.order_id)` → `COUNT(DISTINCT o.order_id)` in `total_revenue` and `monthly_revenue` (`src/sales/queries.ts`): after `LEFT JOIN order_items`, a plain `COUNT(o.order_id)` counts line rows (4 for Org A's 3 orders, and 3 instead of 2 for `2026-10`) instead of orders, which would fail the fixture oracles (`order_count: 3`, `2026-10 order_count: 2`) and make `compare_designs('monthly_revenue')` report false `order_count` differences against `COUNT(DISTINCT order_ref)` on the flat side.
  - Fixed two bugs in the tests themselves: `test/db/constraints.test.ts` seeded `org_other_guard` before a `TRUNCATE ... CASCADE` and never re-seeded it (would see 0 rows instead of 10/98 — now truncates first, seeds both orgs, deletes only `demo-stockroom` and asserts both counts), and `test/db/global-setup.ts` cleanup could delete the sibling project's live `test-run-*` branch (now scoped per project and >60 min old).
  - Verified in Node (no database needed): simulated `002`'s `unnest` + `row_number()` expansion produces 98 `(order_id, line_no, product_id, quantity, unit_price)` tuples identical to `demo-data.mjs`'s `atomicItems` (and every item on a packed row shares the row's `category_name`); `004`'s `MAX(unit_price)` catalog price and `mode()` name/city selection produce exactly `seedCompany`'s 12 products and 10 customers (City Mart → Karachi, Green Valley → Islamabad); all 10 `customer_id` values sort identically under `localeCompare` and codepoint order; dataset spans `2025-12` to `2026-11` with total revenue `5550.46`. `npm run typecheck` and `npm run build` re-run after these fixes and pass.

### Live runs still requiring your local credentials (no results invented here)

Migrations and seeding on the deployed Neon branch succeeded, but `npm test` has **not** passed yet: it fails in `globalSetup` with HTTP 401 from the Neon API because `.env.test` still holds placeholder `NEON_API_KEY`, `NEON_PROJECT_ID` and `NEON_PARENT_BRANCH_ID` values for creating throwaway `test-run-*` branches.

To finish enabling `npm test` locally (edit these git-ignored files yourself; never paste values into chat):

1. Create `.env.test` (from `.env.test.example`):
   - `NEON_API_KEY` — Neon Console → Account Settings → API Keys (create a key locally).
   - `NEON_PROJECT_ID` — your Neon project ID (looks like `sunny-snow-12345678`, shown in Neon Console → Project Settings → General).
   - `NEON_PARENT_BRANCH_ID` — the branch ID of clean `main` (`br-...` on `main`'s page — must have no business tables).
2. Update `.dev.vars` (keep existing `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`) adding `DATABASE_URL` = `dev` branch **pooled (`-pooler`)** connection string.
3. Create `.env.migrate` (from `.env.migrate.example`) with `MIGRATION_DATABASE_URL` = `dev` branch **direct (unpooled)** connection string.
4. Tell your assistant that the files are filled in — it can then run `npm test` and record the measured test results here, then guide client testing in Claude and ChatGPT.

## My decisions

- **`pg` (node-postgres) instead of `@neondatabase/serverless` or an ORM:** the bootcamp stack specifies `pg` (the driver Neon recommends with Hyperdrive in Step 6), and in Step 5 `src/db.ts` is the single place that chooses the connection string (`env.DATABASE_URL` now, `env.HYPERDRIVE.connectionString` later). In Workers `pg` selects `pg-cloudflare` TCP sockets automatically — confirmed in the production bundle — so no extra compatibility flag or driver swap is needed. Plain SQL in migrations and fixed queries also keeps every schema rule visible and reviewable (no ORM hiding composite keys).
- **Fixed SQL map for `answer_business_question`, never model-written SQL:** letting a model write raw SQL breaks read-only guarantees, tenant isolation and context budgets. A closed `z.enum` of 10 named business questions maps to reviewed, parameterized SQL filtered by the token's `orgId`, with tight output schemas and summarized row counts.
- **`compare_designs` keeps staging around deliberately:** after 3NF is built, `staging` is not dropped — it is the evidence for `compare_designs` so learners can show Claude and ChatGPT *why* normalization matters using their own company's real discrepancies (split cities/names, comma-cell revenue loss, unsold catalog products).
- **Money math in cents in TypeScript, `numeric(12,2)` in Postgres:** floating-point drift is avoided by comparing revenue in integer cents (SQL money sums are cast to `::float8` only for display after `SUM`/`AVG` or cross-checked in cents via `numeric` strings), while `pg` returns `numeric` as strings by default so `numeric` precision is never silently truncated to JS floats inside Postgres.
- **Tests own real throwaway branches rather than mocks or shared databases:** per AGENTS.md and Step 5 prompt 2, mocks cannot catch wrong SQL. Each test run creates fresh branches from clean `main`, migrates and seeds them itself, runs constraint tests in throwaway `t_*` databases inside those branches, and overrides Worker `DATABASE_URL` through Miniflare `bindings` so tests can never write to `dev` even when `dev` credentials exist in `.dev.vars`.

## Practice

Practice: TODO-YOU-ANSWER-FIRST-BEFORE-OPENING-THE-KEY (write one line like `Practice: 1 B, 2 D, 3 A, ...` after answering the 15 questions on your own; step 22's scorer reads it and it is not graded)

## Reflection

- What I learned: Normalizing the sales spreadsheet step by step to 1NF, 2NF and 3NF puts each fact in one table — atomic cells, full-key dependencies, and no transitive dependencies — while keeping `order_items.unit_price` as a deliberate copy so catalog changes never rewrite sale history.
- What was hard, and how I got past it: Connecting Neon Postgres through `pg` while keeping D1 strictly for Better Auth and organization management took care with tenant-scoped composite keys, and a real Postgres `GROUP BY` error in `004_normalize_3nf.sql` showed why running migrations against real Postgres (and explaining each SQL statement) beats trusting static review.
- What I will learn next on my own: Row-level security and Hyperdrive in step 6, so tenant isolation is enforced by Postgres itself rather than only by every query's `WHERE org_id = $1`.
