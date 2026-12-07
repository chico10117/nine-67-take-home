import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, date, doublePrecision, foreignKey, index, integer, jsonb,
  pgTable, pgView, primaryKey, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import type { PriceTier } from "../src/contracts/inventory";

export const schemaMigrations = pgTable("schema_migrations", {
  filename: text("filename").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
});

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("demo_operator"),
  isActive: boolean("is_active").notNull().default(true),
  sessionVersion: integer("session_version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("users_email_normalized_check", sql`email = lower(email) AND email !~ '^[[:space:]]|[[:space:]]$'`),
  check("users_role_check", sql`role IN ('demo_operator', 'admin')`),
  check("users_session_version_check", sql`session_version >= 1`),
  unique("users_tenant_id_id_unique").on(t.tenantId, t.id),
]);

export const rateBuckets = pgTable("rate_buckets", {
  bucketKey: text("bucket_key").primaryKey(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  windowSeconds: integer("window_seconds").notNull(),
  hitCount: integer("hit_count").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, () => [
  check("rate_buckets_window_seconds_check", sql`window_seconds >= 1`),
  check("rate_buckets_hit_count_check", sql`hit_count >= 0`),
]);

export const auditLogs = pgTable("audit_logs", {
  id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  requestId: text("request_id").notNull(),
  tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  eventType: text("event_type").notNull(),
  outcome: text("outcome").notNull(),
  httpStatus: integer("http_status"),
  latencyMs: integer("latency_ms"),
  meta: jsonb("meta").notNull().default(sql`'{}'::jsonb`),
}, () => [
  check("audit_logs_outcome_check", sql`outcome IN ('ok', 'denied', 'error', 'rate_limited')`),
  check("audit_logs_latency_ms_check", sql`latency_ms >= 0`),
]);

export const suppliers = pgTable("suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  supplierCode: text("supplier_code").notNull(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  paymentTerms: text("payment_terms").notNull(),
  reliabilityTier: text("reliability_tier").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("suppliers_reliability_tier_check", sql`reliability_tier IN ('high', 'medium', 'watch')`),
  unique("suppliers_tenant_id_supplier_code_unique").on(t.tenantId, t.supplierCode),
  unique("suppliers_tenant_id_id_unique").on(t.tenantId, t.id),
]);

export const products = pgTable("products", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull(),
  standardCostCents: integer("standard_cost_cents").notNull(),
  defaultRetailNetPriceCents: integer("default_retail_net_price_cents").notNull(),
  defaultRetailVariableCostCents: integer("default_retail_variable_cost_cents").notNull(),
  defaultDtcNetPriceCents: integer("default_dtc_net_price_cents").notNull(),
  defaultDtcVariableCostCents: integer("default_dtc_variable_cost_cents").notNull(),
  reservedUnits: integer("reserved_units").notNull().default(0),
  isPinnedScenario: boolean("is_pinned_scenario").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("products_category_check", sql`category IN ('kitchen_cookware', 'bath_linens', 'home_organization', 'small_appliances', 'tableware_dining', 'outdoor_garden')`),
  check("products_standard_cost_cents_check", sql`standard_cost_cents >= 1`),
  check("products_default_retail_net_price_cents_check", sql`default_retail_net_price_cents >= 1`),
  check("products_default_dtc_net_price_cents_check", sql`default_dtc_net_price_cents >= 1`),
  check("products_default_retail_variable_cost_cents_check", sql`default_retail_variable_cost_cents >= 0`),
  check("products_default_dtc_variable_cost_cents_check", sql`default_dtc_variable_cost_cents >= 0`),
  check("products_reserved_units_check", sql`reserved_units >= 0`),
  unique("products_tenant_id_sku_unique").on(t.tenantId, t.sku),
  unique("products_tenant_id_id_unique").on(t.tenantId, t.id),
]);

export const productSuppliers = pgTable("product_suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  isPrimary: boolean("is_primary").notNull().default(false),
  quotedStandardLeadDays: integer("quoted_standard_lead_days").notNull(),
  standardFreightCents: integer("standard_freight_cents").notNull(),
  expediteAvailable: boolean("expedite_available").notNull().default(false),
  quotedExpediteLeadDays: integer("quoted_expedite_lead_days"),
  expediteFreightCents: integer("expedite_freight_cents"),
  expediteUnitSurchargeCents: integer("expedite_unit_surcharge_cents").notNull().default(0),
  moqUnits: integer("moq_units").notNull(),
  packSizeUnits: integer("pack_size_units").notNull(),
  priceTiers: jsonb("price_tiers").$type<PriceTier[]>().notNull(),
}, (t) => [
  check("product_suppliers_quoted_standard_lead_days_check", sql`quoted_standard_lead_days >= 1`),
  check("product_suppliers_quoted_expedite_lead_days_check", sql`quoted_expedite_lead_days >= 1`),
  check("product_suppliers_moq_units_check", sql`moq_units >= 1`),
  check("product_suppliers_pack_size_units_check", sql`pack_size_units >= 1`),
  check("product_suppliers_standard_freight_cents_check", sql`standard_freight_cents >= 0`),
  check("product_suppliers_expedite_freight_cents_check", sql`expedite_freight_cents >= 0`),
  check("product_suppliers_expedite_unit_surcharge_cents_check", sql`expedite_unit_surcharge_cents >= 0`),
  check("product_suppliers_expedite_fields_check", sql`NOT expedite_available OR (quoted_expedite_lead_days IS NOT NULL AND expedite_freight_cents IS NOT NULL)`),
  check("product_suppliers_price_tiers_check", sql`public.valid_price_tiers(price_tiers)`),
  unique("product_suppliers_tenant_id_product_id_supplier_id_unique").on(t.tenantId, t.productId, t.supplierId),
  foreignKey({ name: "product_suppliers_product_id_fk", columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }).onDelete("cascade"),
  foreignKey({ name: "product_suppliers_supplier_id_fk", columns: [t.tenantId, t.supplierId], foreignColumns: [suppliers.tenantId, suppliers.id] }).onDelete("cascade"),
  uniqueIndex("product_suppliers_one_primary_idx").on(t.tenantId, t.productId).where(sql`is_primary = true`),
]);

export const dailySalesChannel = pgTable("daily_sales_channel", {
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  saleDate: date("sale_date").notNull(),
  channel: text("channel").notNull(),
  requestedUnits: integer("requested_units").notNull(),
  shippedUnits: integer("shipped_units").notNull(),
  netRevenueCents: bigint("net_revenue_cents", { mode: "number" }).notNull(),
  standardCogsCents: bigint("standard_cogs_cents", { mode: "number" }).notNull(),
  variableCostCents: bigint("variable_cost_cents", { mode: "number" }).notNull(),
}, (t) => [
  check("daily_sales_channel_channel_check", sql`channel IN ('retail', 'dtc')`),
  check("daily_sales_channel_requested_units_check", sql`requested_units >= 0`),
  check("daily_sales_channel_shipped_units_check", sql`shipped_units >= 0`),
  check("daily_sales_channel_net_revenue_cents_check", sql`net_revenue_cents >= 0`),
  check("daily_sales_channel_standard_cogs_cents_check", sql`standard_cogs_cents >= 0`),
  check("daily_sales_channel_variable_cost_cents_check", sql`variable_cost_cents >= 0`),
  check("daily_sales_channel_fulfilled_check", sql`shipped_units <= requested_units`),
  primaryKey({ name: "daily_sales_channel_pkey", columns: [t.tenantId, t.productId, t.saleDate, t.channel] }),
  foreignKey({ name: "daily_sales_channel_product_id_fk", columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }).onDelete("cascade"),
  index("daily_sales_channel_date_channel_idx").on(t.tenantId, t.saleDate, t.channel),
]);

export const dailyInventory = pgTable("daily_inventory", {
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  invDate: date("inv_date").notNull(),
  openingUnits: integer("opening_units").notNull(),
  receiptUnits: integer("receipt_units").notNull(),
  shipmentUnits: integer("shipment_units").notNull(),
  adjustmentUnits: integer("adjustment_units").notNull().default(0),
  closingUnits: integer("closing_units").notNull(),
}, (t) => [
  check("daily_inventory_opening_units_check", sql`opening_units >= 0`),
  check("daily_inventory_receipt_units_check", sql`receipt_units >= 0`),
  check("daily_inventory_shipment_units_check", sql`shipment_units >= 0`),
  check("daily_inventory_closing_units_check", sql`closing_units >= 0`),
  check("daily_inventory_balance_check", sql`closing_units = opening_units::bigint + receipt_units - shipment_units + adjustment_units`),
  primaryKey({ name: "daily_inventory_pkey", columns: [t.tenantId, t.productId, t.invDate] }),
  foreignKey({ name: "daily_inventory_product_id_fk", columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }).onDelete("cascade"),
  index("daily_inventory_date_idx").on(t.tenantId, t.invDate),
]);

export const purchaseOrders = pgTable("purchase_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  poNumber: text("po_number").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  orderDate: date("order_date").notNull(),
  status: text("status").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("purchase_orders_status_check", sql`status IN ('open', 'partial', 'closed', 'cancelled')`),
  unique("purchase_orders_tenant_id_po_number_unique").on(t.tenantId, t.poNumber),
  unique("purchase_orders_tenant_id_id_unique").on(t.tenantId, t.id),
  foreignKey({ name: "purchase_orders_supplier_id_fk", columns: [t.tenantId, t.supplierId], foreignColumns: [suppliers.tenantId, suppliers.id] }).onDelete("cascade"),
]);

export const purchaseOrderLines = pgTable("purchase_order_lines", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  purchaseOrderId: uuid("purchase_order_id").notNull(),
  lineNumber: integer("line_number").notNull(),
  productId: uuid("product_id").notNull(),
  orderedUnits: integer("ordered_units").notNull(),
  receivedUnits: integer("received_units").notNull().default(0),
  unitCostCents: integer("unit_cost_cents").notNull(),
  originalPromiseDate: date("original_promise_date").notNull(),
  confirmedEtaDate: date("confirmed_eta_date"),
  completedDate: date("completed_date"),
  isCancellable: boolean("is_cancellable").notNull().default(false),
  status: text("status").notNull(),
}, (t) => [
  check("purchase_order_lines_line_number_check", sql`line_number >= 1`),
  check("purchase_order_lines_ordered_units_check", sql`ordered_units >= 1`),
  check("purchase_order_lines_unit_cost_cents_check", sql`unit_cost_cents >= 1`),
  check("purchase_order_lines_received_units_check", sql`received_units >= 0`),
  check("purchase_order_lines_status_check", sql`status IN ('open', 'partial', 'received', 'cancelled')`),
  check("purchase_order_lines_received_limit_check", sql`received_units <= ordered_units`),
  check("purchase_order_lines_received_complete_check", sql`status <> 'received' OR (received_units = ordered_units AND completed_date IS NOT NULL)`),
  unique("purchase_order_lines_tenant_id_purchase_order_id_line_number_unique").on(t.tenantId, t.purchaseOrderId, t.lineNumber),
  unique("purchase_order_lines_tenant_id_id_unique").on(t.tenantId, t.id),
  foreignKey({ name: "purchase_order_lines_purchase_order_id_fk", columns: [t.tenantId, t.purchaseOrderId], foreignColumns: [purchaseOrders.tenantId, purchaseOrders.id] }).onDelete("cascade"),
  foreignKey({ name: "purchase_order_lines_product_id_fk", columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }).onDelete("cascade"),
  index("purchase_order_lines_product_status_idx").on(t.tenantId, t.productId, t.status),
  index("purchase_order_lines_promise_date_idx").on(t.tenantId, t.originalPromiseDate),
]);

export const poReceipts = pgTable("po_receipts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  poLineId: uuid("po_line_id").notNull(),
  receiptDate: date("receipt_date").notNull(),
  receivedUnits: integer("received_units").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("po_receipts_received_units_check", sql`received_units >= 1`),
  foreignKey({ name: "po_receipts_po_line_id_fk", columns: [t.tenantId, t.poLineId], foreignColumns: [purchaseOrderLines.tenantId, purchaseOrderLines.id] }).onDelete("cascade"),
  index("po_receipts_line_date_idx").on(t.tenantId, t.poLineId, t.receiptDate),
]);

export const planningSnapshots = pgTable("planning_snapshots", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  snapshotKey: text("snapshot_key").notNull(),
  asOfDate: date("as_of_date").notNull(),
  seed: integer("seed").notNull(),
  policyVersion: text("policy_version").notNull(),
  summaryJson: jsonb("summary_json").notNull(),
  isCurrent: boolean("is_current").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("planning_snapshots_tenant_id_snapshot_key_unique").on(t.tenantId, t.snapshotKey),
  unique("planning_snapshots_tenant_id_id_unique").on(t.tenantId, t.id),
  uniqueIndex("planning_snapshots_one_current_idx").on(t.tenantId).where(sql`is_current = true`),
]);

export const skuMetrics = pgTable("sku_metrics", {
  tenantId: uuid("tenant_id").notNull(),
  snapshotId: uuid("snapshot_id").notNull(),
  productId: uuid("product_id").notNull(),
  sku: text("sku").notNull(),
  category: text("category").notNull(),
  primarySupplierCode: text("primary_supplier_code").notNull(),
  primaryChannel: text("primary_channel").notNull(),
  priorityScore: doublePrecision("priority_score").notNull(),
  primaryReason: text("primary_reason").notNull(),
  secondaryFlags: text("secondary_flags").array().notNull().default(sql`'{}'::text[]`),
  recommendedAction: text("recommended_action").notNull(),
  recommendedQtyUnits: integer("recommended_qty_units").notNull(),
  recommendedSupplierCode: text("recommended_supplier_code"),
  firstDeficitDay: integer("first_deficit_day"),
  daysOfSupply: doublePrecision("days_of_supply"),
  availableUnits: integer("available_units").notNull(),
  exposure30DCents: bigint("exposure_30d_cents", { mode: "number" }).notNull(),
  excessUnits: integer("excess_units").notNull(),
  excessValueCents: bigint("excess_value_cents", { mode: "number" }).notNull(),
  oldestDaysLate: integer("oldest_days_late").notNull().default(0),
  lateUnits: integer("late_units").notNull().default(0),
  isPinnedScenario: boolean("is_pinned_scenario").notNull().default(false),
  summaryJson: jsonb("summary_json").notNull(),
  detailJson: jsonb("detail_json").notNull(),
}, (t) => [
  check("sku_metrics_primary_channel_check", sql`primary_channel IN ('retail', 'dtc', 'balanced')`),
  check("sku_metrics_priority_score_check", sql`priority_score BETWEEN 0 AND 100`),
  check("sku_metrics_days_of_supply_check", sql`days_of_supply >= 0 AND days_of_supply < 'Infinity'::double precision`),
  check("sku_metrics_recommended_qty_units_check", sql`recommended_qty_units >= 0`),
  check("sku_metrics_available_units_check", sql`available_units >= 0`),
  check("sku_metrics_exposure_30d_cents_check", sql`exposure_30d_cents >= 0`),
  check("sku_metrics_excess_units_check", sql`excess_units >= 0`),
  check("sku_metrics_excess_value_cents_check", sql`excess_value_cents >= 0`),
  check("sku_metrics_oldest_days_late_check", sql`oldest_days_late >= 0`),
  check("sku_metrics_late_units_check", sql`late_units >= 0`),
  check("sku_metrics_first_deficit_day_check", sql`first_deficit_day >= 1`),
  primaryKey({ name: "sku_metrics_pkey", columns: [t.tenantId, t.snapshotId, t.productId] }),
  foreignKey({ name: "sku_metrics_snapshot_id_fk", columns: [t.tenantId, t.snapshotId], foreignColumns: [planningSnapshots.tenantId, planningSnapshots.id] }).onDelete("cascade"),
  foreignKey({ name: "sku_metrics_product_id_fk", columns: [t.tenantId, t.productId], foreignColumns: [products.tenantId, products.id] }).onDelete("cascade"),
  index("sku_metrics_priority_idx").on(t.tenantId, t.snapshotId, t.priorityScore.desc(), t.firstDeficitDay.asc().nullsLast(), t.sku.asc()),
  index("sku_metrics_sku_idx").on(t.tenantId, t.snapshotId, t.sku),
]);

export const vOpenPoLines = pgView("v_open_po_lines", {
  tenantId: uuid("tenant_id").notNull(),
  poLineId: uuid("po_line_id").notNull(),
  purchaseOrderId: uuid("purchase_order_id").notNull(),
  lineNumber: integer("line_number").notNull(),
  productId: uuid("product_id").notNull(),
  sku: text("sku").notNull(),
  poNumber: text("po_number").notNull(),
  orderDate: date("order_date").notNull(),
  supplierId: uuid("supplier_id").notNull(),
  supplierCode: text("supplier_code").notNull(),
  supplierName: text("supplier_name").notNull(),
  orderedUnits: integer("ordered_units").notNull(),
  receivedUnits: integer("received_units").notNull(),
  remainingUnits: integer("remaining_units").notNull(),
  unitCostCents: integer("unit_cost_cents").notNull(),
  originalPromiseDate: date("original_promise_date").notNull(),
  confirmedEtaDate: date("confirmed_eta_date"),
  isCancellable: boolean("is_cancellable").notNull(),
  status: text("status").notNull(),
}).existing();
