import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { type TransactionSql } from "postgres";
import { z } from "zod";
import { LoginRequestSchema } from "../src/contracts/auth";
import { COMPANY_NAME, DEFAULT_TENANT_SLUG, HISTORY_START_DATE } from "../src/contracts/constants";
import { generateSeed, seedId } from "../src/seed/generate";
import { DbCommandError, runDbCommand } from "./cli";
import { getMigrationSql, loadLocalEnv } from "./client";

const reviewerSchema = LoginRequestSchema.extend({ name: z.string().trim().min(1) });
type Reviewer = z.infer<typeof reviewerSchema>;
type Seed = ReturnType<typeof generateSeed>;

function reviewerFromEnv(): Reviewer {
  const reviewer = reviewerSchema.safeParse({
    email: process.env.DEMO_USER_EMAIL?.trim().toLowerCase(),
    password: process.env.DEMO_USER_PASSWORD,
    name: process.env.DEMO_USER_NAME,
  });
  if (!reviewer.success) {
    throw new DbCommandError("Set valid DEMO_USER_EMAIL, DEMO_USER_PASSWORD and DEMO_USER_NAME before seeding.");
  }
  return reviewer.data;
}

const hashPrefix = "scrypt$16384$8$1";
function reviewerHash(password: string, existingHash?: string): string {
  const [, saltHex, hashHex] = /^(?:scrypt\$16384\$8\$1)\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(existingHash ?? "") ?? [];
  const derive = (salt: Buffer) => scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  if (existingHash && saltHex && hashHex && timingSafeEqual(derive(Buffer.from(saltHex, "hex")), Buffer.from(hashHex, "hex"))) {
    return existingHash;
  }
  const salt = randomBytes(16);
  return `${hashPrefix}$${salt.toString("hex")}$${derive(salt).toString("hex")}`;
}

async function provisionReviewer(tx: TransactionSql, tenantId: string, reviewer: Reviewer): Promise<void> {
  const [existing] = await tx<{ tenant_id: string; password_hash: string }[]>`
    SELECT tenant_id, password_hash FROM public.users WHERE email = ${reviewer.email}
  `;
  if (existing && existing.tenant_id !== tenantId) {
    throw new DbCommandError("The reviewer email belongs to another tenant.");
  }
  const passwordHash = reviewerHash(reviewer.password, existing?.password_hash);
  const updated = await tx`
    INSERT INTO public.users (tenant_id, email, password_hash, display_name, role, is_active)
    VALUES (${tenantId}, ${reviewer.email}, ${passwordHash}, ${reviewer.name}, 'demo_operator', true)
    ON CONFLICT (email) DO UPDATE SET
      password_hash = EXCLUDED.password_hash, display_name = EXCLUDED.display_name,
      role = EXCLUDED.role, is_active = EXCLUDED.is_active,
      session_version = users.session_version + CASE
        WHEN (users.password_hash, users.role, users.is_active)
          IS DISTINCT FROM (EXCLUDED.password_hash, EXCLUDED.role, EXCLUDED.is_active)
        THEN 1 ELSE 0 END,
      updated_at = CASE WHEN (users.password_hash, users.display_name, users.role, users.is_active)
        IS DISTINCT FROM (EXCLUDED.password_hash, EXCLUDED.display_name, EXCLUDED.role, EXCLUDED.is_active)
        THEN now() ELSE users.updated_at END
    WHERE users.tenant_id = EXCLUDED.tenant_id
  `;
  if (updated.count !== 1) throw new DbCommandError("The reviewer email belongs to another tenant.");
}

type SeedTable = "suppliers" | "products" | "product_suppliers" | "purchase_orders" |
  "purchase_order_lines" | "po_receipts";

async function insertRows(tx: TransactionSql, table: SeedTable, rows: object[]): Promise<void> {
  const first = rows[0];
  if (!first) return;
  const columns = tx(Object.keys(first));
  const relation = tx(`public.${table}`);
  await tx`
    INSERT INTO ${relation} (${columns})
    SELECT ${columns} FROM jsonb_populate_recordset(NULL::${relation}, ${JSON.stringify(rows)}::text::jsonb)
  `;
}

async function writeDimensions(tx: TransactionSql, tenantId: string, data: Seed): Promise<void> {
  const masterId = (code: string) => seedId(`${tenantId}:${code}`);
  const created_at = `${HISTORY_START_DATE}T00:00:00Z`;
  await insertRows(tx, "suppliers", data.suppliers.map((supplier) => ({
    id: masterId(supplier.code), tenant_id: tenantId, supplier_code: supplier.code, name: supplier.name,
    country: supplier.country, payment_terms: supplier.terms, reliability_tier: supplier.tier, created_at,
  })));
  await insertRows(tx, "products", data.products.map(({ product, prices, variableCosts, reservedUnits }) => ({
    id: masterId(product.sku), tenant_id: tenantId, sku: product.sku, name: product.name,
    description: product.description, category: product.category, standard_cost_cents: product.standardCostCents,
    default_retail_net_price_cents: prices.retail, default_dtc_net_price_cents: prices.dtc,
    default_retail_variable_cost_cents: variableCosts.retail, default_dtc_variable_cost_cents: variableCosts.dtc,
    reserved_units: reservedUnits, is_pinned_scenario: product.isPinnedScenario, created_at,
  })));
  await insertRows(tx, "product_suppliers", data.products.flatMap(({ product, sources }) => sources.map((source) => ({
    id: masterId(`${product.sku}:${source.supplier.code}`), tenant_id: tenantId,
    product_id: masterId(product.sku), supplier_id: masterId(source.supplier.code), is_primary: source.isPrimary,
    quoted_standard_lead_days: source.leadDays, standard_freight_cents: source.freightCents,
    expedite_available: source.expediteLeadDays !== null, quoted_expedite_lead_days: source.expediteLeadDays,
    expedite_freight_cents: source.expediteFreightCents, expedite_unit_surcharge_cents: source.expediteSurchargeCents,
    moq_units: source.moqUnits, pack_size_units: source.packSizeUnits, price_tiers: source.priceTiers,
  }))));

  const orders = data.products.flatMap(({ product, orders }) => orders.map((order, index) => {
    const number = `PO-${product.sku.slice(4)}-${String(index + 1).padStart(2, "0")}`;
    return { order, number, orderId: masterId(number), lineId: masterId(`${number}:1`), productId: masterId(product.sku) };
  }));

  await insertRows(tx, "purchase_orders", orders.map(({ order, number, orderId }) => ({
    id: orderId, tenant_id: tenantId, po_number: number, supplier_id: masterId(order.source.supplier.code),
    order_date: order.orderDate, status: order.status === "received" ? "closed" : order.status,
    created_at: `${order.orderDate}T00:00:00Z`,
  })));
  await insertRows(tx, "purchase_order_lines", orders.map(({ order, orderId, lineId, productId }) => ({
    id: lineId, tenant_id: tenantId, purchase_order_id: orderId, line_number: 1, product_id: productId,
    ordered_units: order.units, received_units: order.received, unit_cost_cents: order.unitCostCents,
    original_promise_date: order.promiseDate, confirmed_eta_date: order.confirmedDate,
    completed_date: order.completedDate, is_cancellable: order.cancellable, status: order.status,
  })));
  await insertRows(tx, "po_receipts", orders.flatMap(({ order, lineId }) => order.receipts.map((receipt, index) => ({
    id: masterId(`${lineId}:receipt:${index}`), tenant_id: tenantId, po_line_id: lineId,
    receipt_date: receipt.date, received_units: receipt.units, created_at: `${receipt.date}T00:00:00Z`,
  }))));
}

async function writeHistoricalFacts(tx: TransactionSql, tenantId: string, data: Seed): Promise<void> {
  const skusPerBatch = 20;
  for (let offset = 0; offset < data.products.length; offset += skusPerBatch) {
    const batch = data.products.slice(offset, offset + skusPerBatch).flatMap(
      ({ product, inventory, requested, prices, variableCosts }) => {
        const productId = seedId(`${tenantId}:${product.sku}`);
        return inventory.map((stock, day) => ({
          ...stock, productId, prices, variableCosts, standardCost: product.standardCostCents,
          requestedRetail: requested.retail[day]!, requestedDtc: requested.dtc[day]!,
        }));
      },
    );
    const productIds = tx.array(batch.map((day) => day.productId));
    const dates = tx.array(batch.map((day) => day.date));
    const values = (getValue: (day: (typeof batch)[number]) => number) => tx.array(batch.map(getValue));
    await tx`
      INSERT INTO public.daily_inventory
        (tenant_id, product_id, inv_date, opening_units, receipt_units, shipment_units, closing_units)
      SELECT ${tenantId}::uuid, day.*
      FROM unnest(${productIds}::uuid[], ${dates}::date[], ${values((d) => d.opening)}::int[],
        ${values((d) => d.receipt)}::int[], ${values((d) => d.shippedRetail + d.shippedDtc)}::int[],
        ${values((d) => d.closing)}::int[]) AS day
    `;
    await tx`
      INSERT INTO public.daily_sales_channel
        (tenant_id, product_id, sale_date, channel, requested_units, shipped_units,
         net_revenue_cents, standard_cogs_cents, variable_cost_cents)
      SELECT ${tenantId}::uuid, d.product_id, d.sale_date, c.channel, c.requested, c.shipped,
        c.shipped::bigint * c.price, c.shipped::bigint * d.standard_cost, c.shipped::bigint * c.variable_cost
      FROM unnest(${productIds}::uuid[], ${dates}::date[], ${values((d) => d.standardCost)}::int[],
        ${values((d) => d.requestedRetail)}::int[], ${values((d) => d.shippedRetail)}::int[],
        ${values((d) => d.prices.retail)}::int[], ${values((d) => d.variableCosts.retail)}::int[],
        ${values((d) => d.requestedDtc)}::int[], ${values((d) => d.shippedDtc)}::int[],
        ${values((d) => d.prices.dtc)}::int[], ${values((d) => d.variableCosts.dtc)}::int[])
        AS d(product_id, sale_date, standard_cost, retail_requested, retail_shipped, retail_price, retail_cost,
             dtc_requested, dtc_shipped, dtc_price, dtc_cost)
      CROSS JOIN LATERAL (VALUES
        ('retail', d.retail_requested, d.retail_shipped, d.retail_price, d.retail_cost),
        ('dtc', d.dtc_requested, d.dtc_shipped, d.dtc_price, d.dtc_cost)
      ) AS c(channel, requested, shipped, price, variable_cost)
    `;
  }
}

async function seed(): Promise<void> {
  const start = performance.now();
  loadLocalEnv();
  const reviewer = reviewerFromEnv();
  const sql = getMigrationSql();
  const data = generateSeed();

  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`meridian:seed:${DEFAULT_TENANT_SLUG}`}))`;
    const [tenant] = await tx<{ id: string }[]>`
      INSERT INTO public.tenants (id, slug, name)
      VALUES (${seedId(DEFAULT_TENANT_SLUG)}, ${DEFAULT_TENANT_SLUG}, ${COMPANY_NAME})
      ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
      RETURNING id
    `;
    if (!tenant) throw new DbCommandError("Unable to provision the demo tenant.");
    await provisionReviewer(tx, tenant.id, reviewer);
    await tx`DELETE FROM public.planning_snapshots WHERE tenant_id = ${tenant.id}`;
    await tx`DELETE FROM public.suppliers WHERE tenant_id = ${tenant.id}`;
    await tx`DELETE FROM public.products WHERE tenant_id = ${tenant.id}`;
    await writeDimensions(tx, tenant.id, data);
    await writeHistoricalFacts(tx, tenant.id, data);
  });

  console.log(`Seeded ${data.products.length} SKUs and ${data.suppliers.length} suppliers in ${((performance.now() - start) / 1000).toFixed(2)}s.`);
}

void runDbCommand(seed);
