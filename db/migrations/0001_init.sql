CREATE OR REPLACE FUNCTION public.valid_price_tiers(tiers jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(tiers) <> 'array' THEN false ELSE
    jsonb_array_length(tiers) > 0 AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(tiers) WITH ORDINALITY AS t(tier, position)
      WHERE CASE WHEN jsonb_typeof(tier) = 'object'
                     AND jsonb_typeof(tier->'minQtyUnits') = 'number'
                     AND jsonb_typeof(tier->'unitCostCents') = 'number'
                 THEN (
                   SELECT (tier - 'minQtyUnits' - 'unitCostCents') <> '{}'::jsonb
                       OR qty NOT BETWEEN 1 AND 2147483647 OR qty <> trunc(qty)
                       OR cost NOT BETWEEN 1 AND 2147483647 OR cost <> trunc(cost)
                       OR (position > 1 AND qty <= previous_qty)
                   FROM (
                     SELECT (tier->>'minQtyUnits')::numeric AS qty,
                            (tier->>'unitCostCents')::numeric AS cost,
                            CASE WHEN jsonb_typeof(tiers->(position::int - 2)->'minQtyUnits') = 'number'
                                 THEN (tiers->(position::int - 2)->>'minQtyUnits')::numeric END AS previous_qty
                   ) AS quantities
                 ) ELSE true END
    ) END;
$$;

CREATE TABLE IF NOT EXISTS schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'demo_operator',
  is_active boolean NOT NULL DEFAULT true,
  session_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized_check CHECK (email = lower(email) AND email !~ '^[[:space:]]|[[:space:]]$'),
  CONSTRAINT users_role_check CHECK (role IN ('demo_operator', 'admin')),
  CONSTRAINT users_session_version_check CHECK (session_version >= 1),
  CONSTRAINT users_tenant_id_id_unique UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS rate_buckets (
  bucket_key text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  window_seconds integer NOT NULL,
  hit_count integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rate_buckets_window_seconds_check CHECK (window_seconds >= 1),
  CONSTRAINT rate_buckets_hit_count_check CHECK (hit_count >= 0)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  request_id text NOT NULL,
  tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  outcome text NOT NULL,
  http_status integer,
  latency_ms integer,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT audit_logs_outcome_check CHECK (outcome IN ('ok', 'denied', 'error', 'rate_limited')),
  CONSTRAINT audit_logs_latency_ms_check CHECK (latency_ms >= 0)
);

CREATE TABLE IF NOT EXISTS suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  supplier_code text NOT NULL,
  name text NOT NULL,
  country text NOT NULL,
  payment_terms text NOT NULL,
  reliability_tier text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT suppliers_reliability_tier_check CHECK (reliability_tier IN ('high', 'medium', 'watch')),
  CONSTRAINT suppliers_tenant_id_supplier_code_unique UNIQUE (tenant_id, supplier_code),
  CONSTRAINT suppliers_tenant_id_id_unique UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sku text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  category text NOT NULL,
  standard_cost_cents integer NOT NULL,
  default_retail_net_price_cents integer NOT NULL,
  default_retail_variable_cost_cents integer NOT NULL,
  default_dtc_net_price_cents integer NOT NULL,
  default_dtc_variable_cost_cents integer NOT NULL,
  reserved_units integer NOT NULL DEFAULT 0,
  is_pinned_scenario boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT products_category_check CHECK (category IN ('kitchen_cookware', 'bath_linens', 'home_organization', 'small_appliances', 'tableware_dining', 'outdoor_garden')),
  CONSTRAINT products_standard_cost_cents_check CHECK (standard_cost_cents >= 1),
  CONSTRAINT products_default_retail_net_price_cents_check CHECK (default_retail_net_price_cents >= 1),
  CONSTRAINT products_default_dtc_net_price_cents_check CHECK (default_dtc_net_price_cents >= 1),
  CONSTRAINT products_default_retail_variable_cost_cents_check CHECK (default_retail_variable_cost_cents >= 0),
  CONSTRAINT products_default_dtc_variable_cost_cents_check CHECK (default_dtc_variable_cost_cents >= 0),
  CONSTRAINT products_reserved_units_check CHECK (reserved_units >= 0),
  CONSTRAINT products_tenant_id_sku_unique UNIQUE (tenant_id, sku),
  CONSTRAINT products_tenant_id_id_unique UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS product_suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  product_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  quoted_standard_lead_days integer NOT NULL,
  standard_freight_cents integer NOT NULL,
  expedite_available boolean NOT NULL DEFAULT false,
  quoted_expedite_lead_days integer,
  expedite_freight_cents integer,
  expedite_unit_surcharge_cents integer NOT NULL DEFAULT 0,
  moq_units integer NOT NULL,
  pack_size_units integer NOT NULL,
  price_tiers jsonb NOT NULL,
  CONSTRAINT product_suppliers_quoted_standard_lead_days_check CHECK (quoted_standard_lead_days >= 1),
  CONSTRAINT product_suppliers_quoted_expedite_lead_days_check CHECK (quoted_expedite_lead_days >= 1),
  CONSTRAINT product_suppliers_moq_units_check CHECK (moq_units >= 1),
  CONSTRAINT product_suppliers_pack_size_units_check CHECK (pack_size_units >= 1),
  CONSTRAINT product_suppliers_standard_freight_cents_check CHECK (standard_freight_cents >= 0),
  CONSTRAINT product_suppliers_expedite_freight_cents_check CHECK (expedite_freight_cents >= 0),
  CONSTRAINT product_suppliers_expedite_unit_surcharge_cents_check CHECK (expedite_unit_surcharge_cents >= 0),
  CONSTRAINT product_suppliers_expedite_fields_check CHECK (NOT expedite_available OR (quoted_expedite_lead_days IS NOT NULL AND expedite_freight_cents IS NOT NULL)),
  CONSTRAINT product_suppliers_price_tiers_check CHECK (public.valid_price_tiers(price_tiers)),
  CONSTRAINT product_suppliers_tenant_id_product_id_supplier_id_unique UNIQUE (tenant_id, product_id, supplier_id),
  CONSTRAINT product_suppliers_product_id_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT product_suppliers_supplier_id_fk FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS product_suppliers_one_primary_idx ON product_suppliers (tenant_id, product_id) WHERE is_primary = true;

CREATE TABLE IF NOT EXISTS daily_sales_channel (
  tenant_id uuid NOT NULL,
  product_id uuid NOT NULL,
  sale_date date NOT NULL,
  channel text NOT NULL,
  requested_units integer NOT NULL,
  shipped_units integer NOT NULL,
  net_revenue_cents bigint NOT NULL,
  standard_cogs_cents bigint NOT NULL,
  variable_cost_cents bigint NOT NULL,
  CONSTRAINT daily_sales_channel_channel_check CHECK (channel IN ('retail', 'dtc')),
  CONSTRAINT daily_sales_channel_requested_units_check CHECK (requested_units >= 0),
  CONSTRAINT daily_sales_channel_shipped_units_check CHECK (shipped_units >= 0),
  CONSTRAINT daily_sales_channel_net_revenue_cents_check CHECK (net_revenue_cents >= 0),
  CONSTRAINT daily_sales_channel_standard_cogs_cents_check CHECK (standard_cogs_cents >= 0),
  CONSTRAINT daily_sales_channel_variable_cost_cents_check CHECK (variable_cost_cents >= 0),
  CONSTRAINT daily_sales_channel_fulfilled_check CHECK (shipped_units <= requested_units),
  PRIMARY KEY (tenant_id, product_id, sale_date, channel),
  CONSTRAINT daily_sales_channel_product_id_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS daily_sales_channel_date_channel_idx ON daily_sales_channel (tenant_id, sale_date, channel);

CREATE TABLE IF NOT EXISTS daily_inventory (
  tenant_id uuid NOT NULL,
  product_id uuid NOT NULL,
  inv_date date NOT NULL,
  opening_units integer NOT NULL,
  receipt_units integer NOT NULL,
  shipment_units integer NOT NULL,
  adjustment_units integer NOT NULL DEFAULT 0,
  closing_units integer NOT NULL,
  CONSTRAINT daily_inventory_opening_units_check CHECK (opening_units >= 0),
  CONSTRAINT daily_inventory_receipt_units_check CHECK (receipt_units >= 0),
  CONSTRAINT daily_inventory_shipment_units_check CHECK (shipment_units >= 0),
  CONSTRAINT daily_inventory_closing_units_check CHECK (closing_units >= 0),
  CONSTRAINT daily_inventory_balance_check CHECK (closing_units = opening_units::bigint + receipt_units - shipment_units + adjustment_units),
  PRIMARY KEY (tenant_id, product_id, inv_date),
  CONSTRAINT daily_inventory_product_id_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS daily_inventory_date_idx ON daily_inventory (tenant_id, inv_date);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  po_number text NOT NULL,
  supplier_id uuid NOT NULL,
  order_date date NOT NULL,
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_orders_status_check CHECK (status IN ('open', 'partial', 'closed', 'cancelled')),
  CONSTRAINT purchase_orders_tenant_id_po_number_unique UNIQUE (tenant_id, po_number),
  CONSTRAINT purchase_orders_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT purchase_orders_supplier_id_fk FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  line_number integer NOT NULL,
  product_id uuid NOT NULL,
  ordered_units integer NOT NULL,
  received_units integer NOT NULL DEFAULT 0,
  unit_cost_cents integer NOT NULL,
  original_promise_date date NOT NULL,
  confirmed_eta_date date,
  completed_date date,
  is_cancellable boolean NOT NULL DEFAULT false,
  status text NOT NULL,
  CONSTRAINT purchase_order_lines_line_number_check CHECK (line_number >= 1),
  CONSTRAINT purchase_order_lines_ordered_units_check CHECK (ordered_units >= 1),
  CONSTRAINT purchase_order_lines_unit_cost_cents_check CHECK (unit_cost_cents >= 1),
  CONSTRAINT purchase_order_lines_received_units_check CHECK (received_units >= 0),
  CONSTRAINT purchase_order_lines_status_check CHECK (status IN ('open', 'partial', 'received', 'cancelled')),
  CONSTRAINT purchase_order_lines_received_limit_check CHECK (received_units <= ordered_units),
  CONSTRAINT purchase_order_lines_received_complete_check CHECK (status <> 'received' OR (received_units = ordered_units AND completed_date IS NOT NULL)),
  CONSTRAINT purchase_order_lines_tenant_id_purchase_order_id_line_number_unique UNIQUE (tenant_id, purchase_order_id, line_number),
  CONSTRAINT purchase_order_lines_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT purchase_order_lines_purchase_order_id_fk FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES purchase_orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT purchase_order_lines_product_id_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS purchase_order_lines_product_status_idx ON purchase_order_lines (tenant_id, product_id, status);

CREATE INDEX IF NOT EXISTS purchase_order_lines_promise_date_idx ON purchase_order_lines (tenant_id, original_promise_date);

CREATE TABLE IF NOT EXISTS po_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  po_line_id uuid NOT NULL,
  receipt_date date NOT NULL,
  received_units integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_receipts_received_units_check CHECK (received_units >= 1),
  CONSTRAINT po_receipts_po_line_id_fk FOREIGN KEY (tenant_id, po_line_id) REFERENCES purchase_order_lines (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS po_receipts_line_date_idx ON po_receipts (tenant_id, po_line_id, receipt_date);

CREATE TABLE IF NOT EXISTS planning_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  snapshot_key text NOT NULL,
  as_of_date date NOT NULL,
  seed integer NOT NULL,
  policy_version text NOT NULL,
  summary_json jsonb NOT NULL,
  is_current boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT planning_snapshots_tenant_id_snapshot_key_unique UNIQUE (tenant_id, snapshot_key),
  CONSTRAINT planning_snapshots_tenant_id_id_unique UNIQUE (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS planning_snapshots_one_current_idx ON planning_snapshots (tenant_id) WHERE is_current = true;

CREATE TABLE IF NOT EXISTS sku_metrics (
  tenant_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  product_id uuid NOT NULL,
  sku text NOT NULL,
  category text NOT NULL,
  primary_supplier_code text NOT NULL,
  primary_channel text NOT NULL,
  priority_score double precision NOT NULL,
  primary_reason text NOT NULL,
  secondary_flags text[] NOT NULL DEFAULT '{}',
  recommended_action text NOT NULL,
  recommended_qty_units integer NOT NULL,
  recommended_supplier_code text,
  first_deficit_day integer,
  days_of_supply double precision,
  available_units integer NOT NULL,
  exposure_30d_cents bigint NOT NULL,
  excess_units integer NOT NULL,
  excess_value_cents bigint NOT NULL,
  oldest_days_late integer NOT NULL DEFAULT 0,
  late_units integer NOT NULL DEFAULT 0,
  is_pinned_scenario boolean NOT NULL DEFAULT false,
  summary_json jsonb NOT NULL,
  detail_json jsonb NOT NULL,
  CONSTRAINT sku_metrics_primary_channel_check CHECK (primary_channel IN ('retail', 'dtc', 'balanced')),
  CONSTRAINT sku_metrics_priority_score_check CHECK (priority_score BETWEEN 0 AND 100),
  CONSTRAINT sku_metrics_days_of_supply_check CHECK (days_of_supply >= 0 AND days_of_supply < 'Infinity'::double precision),
  CONSTRAINT sku_metrics_recommended_qty_units_check CHECK (recommended_qty_units >= 0),
  CONSTRAINT sku_metrics_available_units_check CHECK (available_units >= 0),
  CONSTRAINT sku_metrics_exposure_30d_cents_check CHECK (exposure_30d_cents >= 0),
  CONSTRAINT sku_metrics_excess_units_check CHECK (excess_units >= 0),
  CONSTRAINT sku_metrics_excess_value_cents_check CHECK (excess_value_cents >= 0),
  CONSTRAINT sku_metrics_oldest_days_late_check CHECK (oldest_days_late >= 0),
  CONSTRAINT sku_metrics_late_units_check CHECK (late_units >= 0),
  CONSTRAINT sku_metrics_first_deficit_day_check CHECK (first_deficit_day >= 1),
  PRIMARY KEY (tenant_id, snapshot_id, product_id),
  CONSTRAINT sku_metrics_snapshot_id_fk FOREIGN KEY (tenant_id, snapshot_id) REFERENCES planning_snapshots (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT sku_metrics_product_id_fk FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS sku_metrics_priority_idx ON sku_metrics (tenant_id, snapshot_id, priority_score DESC, first_deficit_day ASC NULLS LAST, sku ASC);

CREATE INDEX IF NOT EXISTS sku_metrics_sku_idx ON sku_metrics (tenant_id, snapshot_id, sku);

CREATE OR REPLACE VIEW v_open_po_lines AS
SELECT l.tenant_id, l.id AS po_line_id, l.purchase_order_id, l.line_number,
       l.product_id, p.sku, o.po_number, o.order_date, o.supplier_id,
       s.supplier_code, s.name AS supplier_name, l.ordered_units, l.received_units,
       l.ordered_units - l.received_units AS remaining_units, l.unit_cost_cents,
       l.original_promise_date, l.confirmed_eta_date, l.is_cancellable, l.status
FROM purchase_order_lines l
JOIN purchase_orders o ON (o.tenant_id, o.id) = (l.tenant_id, l.purchase_order_id)
JOIN suppliers s ON (s.tenant_id, s.id) = (o.tenant_id, o.supplier_id)
JOIN products p ON (p.tenant_id, p.id) = (l.tenant_id, l.product_id)
WHERE l.status IN ('open', 'partial') AND l.received_units < l.ordered_units;

CREATE OR REPLACE FUNCTION public.revoke_user_sessions(p_user_id uuid, p_tenant_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new_version integer;
BEGIN
  UPDATE public.users
  SET session_version = session_version + 1,
      updated_at = now()
  WHERE id = p_user_id AND tenant_id = p_tenant_id
  RETURNING session_version INTO v_new_version;
  RETURN v_new_version;
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_user_sessions(uuid, uuid) FROM PUBLIC;
