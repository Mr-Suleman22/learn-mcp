-- 006: Database-enforced tenant isolation with forced row-level security.
-- Every business table (public 3NF tables plus staging tables that carry org_id) gets
-- ENABLE + FORCE RLS and one policy FOR ALL TO PUBLIC whose USING and WITH CHECK both
-- compare org_id to current_setting('app.tenant_id', true). Forensic rule: with no
-- company set, current_setting(..., true) is NULL, so the policy fails closed.
-- src/db.ts forTenant(ctx, fn) sets app.tenant_id per transaction from the verified
-- token, and seed/migration scripts set it the same way.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_all ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_all ON %s FOR ALL TO PUBLIC ' ||
      'USING (org_id = current_setting(''app.tenant_id'', true)) ' ||
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
    -- RLS does not apply to TRUNCATE, so close that right explicitly for every role.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC', tbl);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM learn_mcp_step06_connector', tbl);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM CURRENT_USER', tbl);
  END LOOP;
END
$$;

-- No SECURITY DEFINER function in the business schemas is reachable by the connector role.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;
