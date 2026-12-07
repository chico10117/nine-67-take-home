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

-- Prevent ungranted roles (including Supabase anon/authenticated) from inheriting public schema access via PUBLIC.
REVOKE CREATE, USAGE ON SCHEMA public FROM PUBLIC;

-- Lock down managed-provider API roles (e.g. Supabase PostgREST anon/authenticated) when present.
DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.revoke_user_sessions(uuid, uuid) FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', api_role);
    END IF;
  END LOOP;
END;
$$;

-- Enable Row Level Security on every table in public so no ungranted role can access data via Data APIs.
DO $$
DECLARE
  ro_table text;
BEGIN
  FOREACH ro_table IN ARRAY ARRAY[
    'tenants', 'users', 'suppliers', 'products', 'product_suppliers',
    'daily_sales_channel', 'daily_inventory', 'purchase_orders',
    'purchase_order_lines', 'po_receipts', 'planning_snapshots', 'sku_metrics'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', ro_table);
    EXECUTE format('DROP POLICY IF EXISTS meridian_app_select ON public.%I', ro_table);
    EXECUTE format('CREATE POLICY meridian_app_select ON public.%I FOR SELECT TO meridian_app USING (true)', ro_table);
  END LOOP;
END;
$$;

ALTER TABLE public.rate_buckets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meridian_app_select ON public.rate_buckets;
DROP POLICY IF EXISTS meridian_app_insert ON public.rate_buckets;
DROP POLICY IF EXISTS meridian_app_update ON public.rate_buckets;
CREATE POLICY meridian_app_select ON public.rate_buckets FOR SELECT TO meridian_app USING (true);
CREATE POLICY meridian_app_insert ON public.rate_buckets FOR INSERT TO meridian_app WITH CHECK (true);
CREATE POLICY meridian_app_update ON public.rate_buckets FOR UPDATE TO meridian_app USING (true) WITH CHECK (true);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS meridian_app_insert ON public.audit_logs;
CREATE POLICY meridian_app_insert ON public.audit_logs FOR INSERT TO meridian_app WITH CHECK (true);

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO meridian_app;
GRANT SELECT ON tenants, suppliers, products, product_suppliers, daily_sales_channel,
  daily_inventory, purchase_orders, purchase_order_lines, po_receipts, planning_snapshots,
  sku_metrics, v_open_po_lines TO meridian_app;
GRANT SELECT (id, tenant_id, email, display_name, password_hash, role, is_active, session_version,
  created_at, updated_at) ON users TO meridian_app;
REVOKE ALL ON FUNCTION public.revoke_user_sessions(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.revoke_user_sessions(uuid, uuid) TO meridian_app;
GRANT SELECT, INSERT, UPDATE ON rate_buckets TO meridian_app;
-- Runtime role is strictly write-only (INSERT) on audit_logs; no SELECT, UPDATE, or DELETE.
GRANT INSERT ON audit_logs TO meridian_app;
GRANT USAGE ON SEQUENCE audit_logs_id_seq TO meridian_app;
