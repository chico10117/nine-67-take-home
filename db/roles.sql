REVOKE ALL ON ALL TABLES IN SCHEMA public FROM meridian_app;
REVOKE ALL ON SEQUENCE public.audit_logs_id_seq FROM meridian_app;

-- Table-level revocation leaves explicit column-level grants in place.
DO $$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT table_name, string_agg(DISTINCT quote_ident(column_name), ', ') AS columns
    FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND grantee = 'meridian_app'
    GROUP BY table_name
  LOOP
    EXECUTE format('REVOKE ALL (%s) ON public.%I FROM meridian_app', relation.columns, relation.table_name);
  END LOOP;
END;
$$;

GRANT USAGE ON SCHEMA public TO meridian_app;
GRANT SELECT ON tenants, suppliers, products, product_suppliers, daily_sales_channel,
  daily_inventory, purchase_orders, purchase_order_lines, po_receipts, planning_snapshots,
  sku_metrics, v_open_po_lines TO meridian_app;
GRANT SELECT (id, tenant_id, email, display_name, password_hash, role, is_active, session_version,
  created_at, updated_at) ON users TO meridian_app;
GRANT EXECUTE ON FUNCTION public.revoke_user_sessions(uuid, uuid) TO meridian_app;
GRANT SELECT, INSERT, UPDATE ON rate_buckets TO meridian_app;
GRANT INSERT, SELECT ON audit_logs TO meridian_app;
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO meridian_app;
