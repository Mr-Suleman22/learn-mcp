-- 005: Least-privilege connector role for the Worker.
-- Created by SQL (never in the Neon console/API) so the role does NOT inherit
-- neon_superuser and therefore has no BYPASSRLS, which would skip every RLS policy.
-- The role starts NOLOGIN; set its password out of band on each branch with
-- `npm run db:connector-password` (reads CONNECTOR_ROLE_PASSWORD from git-ignored .env.migrate).
-- Owner role continues to run migrations; connector role only reads/writes business rows.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learn_mcp_step06_connector') THEN
    CREATE ROLE learn_mcp_step06_connector
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS
      NOREPLICATION;
  ELSE
    ALTER ROLE learn_mcp_step06_connector
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION;
  END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO learn_mcp_step06_connector', current_database());
END
$$;

GRANT USAGE ON SCHEMA public, staging TO learn_mcp_step06_connector;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.customers, public.categories, public.products, public.orders, public.order_items
  TO learn_mcp_step06_connector;
GRANT SELECT ON staging.flat_sales TO learn_mcp_step06_connector;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO learn_mcp_step06_connector;
