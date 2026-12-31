import { describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_DIR, applyMigrations } from "../../scripts/migrate.mjs";
import { withScratchDatabase } from "./db-helper";

const ROLE_NAME = "learn_mcp_step06_connector";
const BUSINESS_TABLES = [
	"customers",
	"categories",
	"products",
	"orders",
	"order_items",
];

describe("least-privilege connector role created by SQL migration 005", () => {
	it("has NOBYPASSRLS and cannot create databases, roles or bypass row-level security", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);

			const res = await client.query(
				`SELECT rolname, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolinherit
				 FROM pg_roles WHERE rolname = $1`,
				[ROLE_NAME],
			);
			expect(res.rows).toHaveLength(1);
			expect(res.rows[0]).toEqual({
				rolname: ROLE_NAME,
				rolbypassrls: false,
				rolsuper: false,
				rolcreatedb: false,
				rolcreaterole: false,
				rolinherit: false,
			});
		});
	});

	it("can read and write only the five business tables, with no schema changes or TRUNCATE", async () => {
		await withScratchDatabase(async ({ client }) => {
			await applyMigrations(client, DEFAULT_MIGRATIONS_DIR);

			for (const table of BUSINESS_TABLES) {
				const grants = await client.query(
					`SELECT
					   has_table_privilege($1, format('public.%I', $2), 'SELECT') AS can_select,
					   has_table_privilege($1, format('public.%I', $2), 'INSERT') AS can_insert,
					   has_table_privilege($1, format('public.%I', $2), 'UPDATE') AS can_update,
					   has_table_privilege($1, format('public.%I', $2), 'DELETE') AS can_delete,
					   has_table_privilege($1, format('public.%I', $2), 'TRUNCATE') AS can_truncate`,
					[ROLE_NAME, table],
				);
				expect(grants.rows[0]).toEqual({
					can_select: true,
					can_insert: true,
					can_update: true,
					can_delete: true,
					can_truncate: false,
				});
			}

			const migrationTable = await client.query(
				`SELECT
				   has_table_privilege($1, 'public.schema_migrations', 'SELECT') AS can_select,
				   has_table_privilege($1, 'public.schema_migrations', 'INSERT') AS can_insert`,
				[ROLE_NAME],
			);
			expect(migrationTable.rows[0]).toEqual({ can_select: false, can_insert: false });

			const schemaUsage = await client.query(
				`SELECT
				   has_schema_privilege($1, 'public', 'CREATE') AS can_create_public,
				   has_schema_privilege($1, 'staging', 'CREATE') AS can_create_staging`,
				[ROLE_NAME],
			);
			expect(schemaUsage.rows[0]).toEqual({
				can_create_public: false,
				can_create_staging: false,
			});
		});
	});
});
