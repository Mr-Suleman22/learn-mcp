import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { forTenant, withClient } from "../../src/db";
import { setConnectorPassword } from "../../scripts/set-connector-password.mjs";
import { DEFAULT_MIGRATIONS_DIR, applyMigrations } from "../../scripts/migrate.mjs";
import { slug60 } from "../../scripts/demo-data.mjs";
import { B_MARKERS, ORG_A, ORG_B } from "../fixtures";
import { withScratchDatabase } from "./db-helper";

const ROLE_NAME = "learn_mcp_step06_connector";
const TENANT_POLICY = "tenant_isolation_all";
const TABLES_WITH_ORG = [
	"public.customers",
	"public.categories",
	"public.products",
	"public.orders",
	"public.order_items",
	"staging.flat_sales",
	"staging.sales_1nf",
	"staging.orders_2nf",
	"staging.order_lines_2nf",
] as const;
const EXPECTED_POLICY_EXPR = "(org_id = current_setting('app.tenant_id'::text, true))";

async function connectorDatabaseUrl(): Promise<string> {
	const base = process.env.TEST_DATABASE_URL;
	if (!base) throw new Error("TEST_DATABASE_URL is not set.");
	const password = crypto.randomBytes(24).toString("base64url");
	const adminUrl = new URL(base);
	adminUrl.hostname = adminUrl.hostname.replace("-pooler", "");
	await setConnectorPassword({ databaseUrl: adminUrl.toString(), password });
	const url = new URL(base);
	url.username = ROLE_NAME;
	url.password = password;
	return url.toString();
}

function assertOnlyOrgA(rows: Record<string, unknown>[], table: string): void {
	expect(rows.length, `${table} has rows for ORG_A`).toBeGreaterThan(0);
	for (const row of rows) {
		expect(row.org_id, `${table} row org_id`).toBe(ORG_A);
	}
	const serialized = JSON.stringify(rows);
	for (const marker of B_MARKERS) {
		expect(serialized, `${table} contains no other company's marker "${marker}"`).not.toContain(marker);
	}
}

describe("database-enforced row-level security (migration 006)", () => {
	it("enables and forces RLS with symmetric USING/WITH CHECK policies on every business table", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);

			const rls = await client.query<{
				relname: string;
				nspname: string;
				relrowsecurity: boolean;
				relforcerowsecurity: boolean;
			}>(
				`SELECT c.relname, n.nspname, c.relrowsecurity, c.relforcerowsecurity
				 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE (n.nspname = 'public' OR n.nspname = 'staging') AND c.relkind = 'r'
				   AND EXISTS (
				     SELECT 1 FROM pg_attribute a
				     WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
				   )
				 ORDER BY n.nspname, c.relname`,
			);
			expect(rls.rows.length).toBe(TABLES_WITH_ORG.length);
			for (const row of rls.rows) {
				expect(row.relrowsecurity, `${row.nspname}.${row.relname} ENABLE RLS`).toBe(true);
				expect(row.relforcerowsecurity, `${row.nspname}.${row.relname} FORCE RLS`).toBe(true);
			}

			const policies = await client.query<{
				relname: string;
				polname: string;
				polcmd: string;
				qual: string;
				with_check: string;
			}>(
				`SELECT c.relname, p.polname, p.polcmd::text AS polcmd,
				        pg_get_expr(p.polqual, p.polrelid) AS qual,
				        pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
				 FROM pg_policy p
				 JOIN pg_class c ON c.oid = p.polrelid
				 JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE (n.nspname = 'public' OR n.nspname = 'staging') AND c.relkind = 'r'
				   AND EXISTS (
				     SELECT 1 FROM pg_attribute a
				     WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
				   )
				 ORDER BY c.relname`,
			);
			expect(policies.rows.length).toBe(TABLES_WITH_ORG.length);
			for (const policy of policies.rows) {
				expect(policy.polname).toBe(TENANT_POLICY);
				expect(policy.polcmd).toBe("a");
				expect(policy.qual).toBe(EXPECTED_POLICY_EXPR);
				expect(policy.with_check).toBe(EXPECTED_POLICY_EXPR);
			}
		});
	});

	it("closes escalation gaps: no BYPASSRLS connector, no SECURITY DEFINER, no insecure views, no TRUNCATE", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);

			const role = await client.query(
				`SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin
				 FROM pg_roles WHERE rolname = $1`,
				[ROLE_NAME],
			);
			expect(role.rows[0]).toMatchObject({
				rolbypassrls: false,
				rolsuper: false,
				rolcreatedb: false,
				rolcreaterole: false,
				rolcanlogin: false,
			});

			const definer = await client.query(
				`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
				 WHERE n.nspname IN ('public', 'staging') AND p.prosecdef = true`,
			);
			expect(definer.rows).toEqual([]);

			const views = await client.query(
				`SELECT c.relname, c.relkind, c.reloptions
				 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				 WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')`,
			);
			for (const view of views.rows) {
				const options = (view.reloptions ?? []) as string[];
				expect(options, `view ${String(view.relname)} must use security_invoker=true`).toContain("security_invoker=true");
				expect(view.relkind).not.toBe("m");
			}

			for (const table of TABLES_WITH_ORG) {
				const grants = await client.query(
					`SELECT
					   has_table_privilege($1, $2, 'TRUNCATE') AS connector_truncate,
					   has_table_privilege(CURRENT_USER, $2, 'TRUNCATE') AS owner_truncate`,
					[ROLE_NAME, table],
				);
				expect(grants.rows[0], `${table} TRUNCATE rights`).toEqual({
					connector_truncate: false,
					owner_truncate: false,
				});
			}
		});
	});

	it("data matrix: as ORG_A, every business table and write check stay inside ORG_A", async () => {
		const connectorUrl = await connectorDatabaseUrl();

		await forTenant({ databaseUrl: connectorUrl, orgId: ORG_A }, async (client) => {
			for (const table of TABLES_WITH_ORG) {
				const res = await client.query(`SELECT * FROM ${table}`);
				assertOnlyOrgA(res.rows as Record<string, unknown>[], table);
			}

			await expect(
				client.query(
					`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
					 VALUES ($1, $2, $3, $4)`,
					[ORG_B, "b-must-be-blocked", "2026-12-01", slug60("contact@beta-umbrella.example")],
				),
			).rejects.toMatchObject({ code: "42501" });
		});

		await withClient(connectorUrl, async (client) => {
			const res = await client.query("SELECT * FROM public.orders");
			expect(res.rowCount).toBe(0);
		});
	});

	it("planted WITH CHECK (true) bug is detected and removed (scratch branch)", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);

			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_B]);
			await client.query(
				`INSERT INTO public.customers (org_id, customer_id, name, email, city)
				 VALUES ($1, $2, $3, $4, $5)`,
				[ORG_B, "b-plant-customer", "Planted Customer", "plant@beta.example", "Beta Harbor"],
			);
			await client.query("COMMIT");

			await client.query(
				`DROP POLICY tenant_isolation_all ON public.orders;
				 CREATE POLICY tenant_isolation_all ON public.orders FOR ALL TO PUBLIC
				 USING (org_id = current_setting('app.tenant_id', true))
				 WITH CHECK (true);`,
			);
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
			const leaked = await client.query(
				`INSERT INTO public.orders (org_id, order_id, order_date, customer_id)
				 VALUES ($1, $2, $3, $4) RETURNING org_id`,
				[ORG_B, "b-planted-bug", "2026-12-01", "b-plant-customer"],
			);
			await client.query("ROLLBACK");
			expect(leaked.rows[0].org_id).toBe(ORG_B);

			await client.query(
				`DROP POLICY tenant_isolation_all ON public.orders;
				 CREATE POLICY tenant_isolation_all ON public.orders FOR ALL TO PUBLIC
				 USING (org_id = current_setting('app.tenant_id', true))
				 WITH CHECK (org_id = current_setting('app.tenant_id', true));`,
			);
		});
	});
});
