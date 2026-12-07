import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDbPools, getErrorCode, getMigrationSql, getRuntimeSql, loadLocalEnv } from "@db/client";
import { closeAccessSql, hashBucketIdentifier, hashPassword, SESSION_COOKIE_NAME, signSessionToken } from "@/access";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as me } from "@/app/api/auth/me/route";
import { GET as inventory } from "@/app/api/inventory/route";
import { GET as skuDetail } from "@/app/api/inventory/[sku]/route";
import { POST as simulate } from "@/app/api/inventory/[sku]/simulate/route";
import { GET as snapshot } from "@/app/api/snapshot/route";
import { GET as suppliers } from "@/app/api/suppliers/route";
import {
  DEFAULT_AS_OF_DATE, DEFAULT_TENANT_SLUG, ECONOMICS_TARGETS, InventoryListItemDtoSchema,
  InventoryListQuerySchema, InventoryListResponseDtoSchema, PINNED_SKUS,
  SessionUserDtoSchema, SimulateResponseDtoSchema, SkuDetailDtoSchema, SnapshotSummaryDtoSchema,
  SuppliersResponseDtoSchema, type SkuDetailDto, type SnapshotSummaryDto,
} from "@/contracts";
import {
  getChannelPerformance, getSkuDetail, listAllSnapshotItems, listInventory, loadProductFactsBySku,
  loadProductFactsForSupplier, materializeTenantSnapshot, searchSkuCandidates, searchSupplierCandidates,
} from "@/inventory";
import { assertNoInvalidNumbers } from "@/planning";

const origin = "http://localhost:3000";
const testIp = `2001:db8::${randomUUID().slice(0, 4)}:${randomUUID().slice(0, 4)}`;
const rateEmail = "ratelimit-check@meridiangoods.example";
const auditRequestIds = new Set<string>();

let summary: SnapshotSummaryDto;
let tenantId: string;
let reviewer: { id: string; session_version: number; updated_at: string };
let credentials: { email: string; password: string };
let reviewerBucket: string;
let testIpBucket: string;
let rateAccountBucket: string;
let cookie: string;
let bucketsPrepared = false;

interface RateBucket {
  bucket_key: string;
  window_start: string;
  window_seconds: number;
  hit_count: number;
  updated_at: string;
}
let savedBuckets: RateBucket[] = [];

function get(path: string, session?: string): Request {
  return new Request(origin + path, { headers: session ? { cookie: session } : undefined });
}

function post(path: string, body: unknown, session?: string, requestOrigin: string | null = origin): Request {
  const headers = new Headers({ "content-type": "application/json", "x-forwarded-for": testIp });
  if (requestOrigin !== null) headers.set("origin", requestOrigin);
  if (session) headers.set("cookie", session);
  return new Request(origin + path, { method: "POST", headers, body: JSON.stringify(body) });
}

function skuParams(sku: string = PINNED_SKUS.dtcHero) {
  return { params: Promise.resolve({ sku }) };
}

function checkStatus(response: Response, status: number) {
  const requestId = response.headers.get("x-request-id");
  if (requestId) auditRequestIds.add(requestId);
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
}

async function signIn() {
  const response = await login(post("/api/auth/login", credentials));
  checkStatus(response, 200);
  const header = response.headers.get("set-cookie") ?? "";
  for (const flag of [/;\s*HttpOnly\b/i, /;\s*SameSite=Lax\b/i, /;\s*Path=\/(?:;|$)/i]) {
    expect(flag.test(header)).toBe(true);
  }
  const session = header.split(";")[0] ?? "";
  expect(session.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
  return session;
}

async function detail(sku: string): Promise<SkuDetailDto> {
  const result = await getSkuDetail(tenantId, sku);
  if (!result) throw new Error(`Missing pinned SKU ${sku}.`);
  return result;
}

beforeAll(async () => {
  loadLocalEnv();
  const email = process.env.DEMO_USER_EMAIL?.trim().toLowerCase();
  const password = process.env.DEMO_USER_PASSWORD;
  if (!email || !password) throw new Error("Set the seeded demo credentials before running integration tests.");
  credentials = { email, password };
  const migration = getMigrationSql();
  const [user] = await migration<{ id: string; tenant_id: string; session_version: number; updated_at: string }[]>`
    SELECT u.id, u.tenant_id, u.session_version, u.updated_at::text
    FROM users u JOIN tenants t ON t.id = u.tenant_id
    WHERE u.email = ${email} AND t.slug = ${DEFAULT_TENANT_SLUG} AND u.is_active
  `;
  if (!user) throw new Error("Seed the demo reviewer before running integration tests.");
  reviewer = user;
  tenantId = user.tenant_id;
  reviewerBucket = hashBucketIdentifier("login:acct", email);
  testIpBucket = hashBucketIdentifier("login:ip", testIp);
  rateAccountBucket = hashBucketIdentifier("login:acct", rateEmail);
  const published = await materializeTenantSnapshot({ tenantId });
  summary = published.summary;
  savedBuckets = await migration<RateBucket[]>`
    SELECT bucket_key, window_start::text, window_seconds, hit_count, updated_at::text FROM rate_buckets
    WHERE bucket_key = ANY(${[reviewerBucket, rateAccountBucket, testIpBucket]}::text[])
  `;
  await migration`
    DELETE FROM rate_buckets WHERE bucket_key = ANY(${[reviewerBucket, rateAccountBucket, testIpBucket]}::text[])
  `;
  bucketsPrepared = true;
  cookie = await signIn();
});

afterAll(async () => {
  try {
    if (bucketsPrepared) {
      const sql = getMigrationSql();
      await sql.begin(async (tx) => {
        await tx`
          DELETE FROM audit_logs WHERE request_id = ANY(${[...auditRequestIds]}::text[])
        `;
        await tx`
          DELETE FROM rate_buckets WHERE bucket_key = ANY(${[reviewerBucket, rateAccountBucket, testIpBucket]}::text[])
        `;
        for (const bucket of savedBuckets) {
          await tx`
            INSERT INTO rate_buckets (bucket_key, window_start, window_seconds, hit_count, updated_at)
            VALUES (${bucket.bucket_key}, ${bucket.window_start}, ${bucket.window_seconds},
              ${bucket.hit_count}, ${bucket.updated_at})
          `;
        }
      });
    }
  } finally {
    await Promise.all([closeAccessSql(), closeDbPools()]);
  }
});

describe("frozen inventory on PostgreSQL", () => {
  it("materializes 200 valid SKU records and reconciles annual economics", async () => {
    const sql = getRuntimeSql();
    const [rows, flags] = await Promise.all([
      sql<{ summary_json: unknown; detail_json: unknown }[]>`
        SELECT summary_json, detail_json FROM sku_metrics
        WHERE tenant_id = ${tenantId} AND snapshot_id = ${summary.snapshotId}
      `,
      sql<{ count: number }[]>`
        SELECT count(*)::int FROM planning_snapshots WHERE tenant_id = ${tenantId} AND is_current
      `,
    ]);
    expect(flags[0]?.count).toBe(1);
    expect(rows).toHaveLength(200);
    for (const row of rows) {
      const item = InventoryListItemDtoSchema.parse(row.summary_json);
      const full = SkuDetailDtoSchema.parse(row.detail_json);
      expect(full.summary).toEqual(item);
      expect(full.snapshotId).toBe(summary.snapshotId);
      expect(full.recentHistory).toHaveLength(56);
      expect(full.recentHistory[0]?.date).toBe("2026-10-12");
      expect(full.recentHistory.at(-1)?.date).toBe("2026-12-06");
      assertNoInvalidNumbers(full);
    }
    const current = SnapshotSummaryDtoSchema.parse(summary);
    assertNoInvalidNumbers(current);
    const [retail, dtc] = current.channels;
    if (retail?.channel !== "retail" || dtc?.channel !== "dtc") throw new Error("Wrong channel order.");
    const targets = ECONOMICS_TARGETS;
    for (const [actual, target] of [
      [retail.netSalesCents, targets.retailNetSalesCents],
      [dtc.netSalesCents, targets.dtcNetSalesCents],
      [current.annualNetSalesCents, targets.combinedNetSalesCents],
    ] as const) {
      expect(Math.abs(actual / target - 1)).toBeLessThanOrEqual(targets.revenueToleranceRatio);
    }
    for (const [actual, target] of [
      [retail.grossMarginPct, targets.retailGrossMargin],
      [dtc.grossMarginPct, targets.dtcGrossMargin],
      [current.annualGrossMarginPct, targets.combinedGrossMargin],
    ] as const) {
      expect(Math.abs(actual / 100 - target)).toBeLessThanOrEqual(targets.marginTolerancePp);
    }
    expect(await getChannelPerformance(tenantId, 365)).toEqual(current.channels);
    expect(Math.abs(current.avgDailyInventoryValueCents / targets.avgInventoryTargetCents - 1))
      .toBeLessThanOrEqual(0.10);
    expect(current.exposure30dCents).toBe(rows.reduce(
      (sum, row) => sum + InventoryListItemDtoSchema.parse(row.summary_json).exposure30dCents, 0,
    ));
    expect(current.excessCashCents).toBe(rows.reduce(
      (sum, row) => sum + InventoryListItemDtoSchema.parse(row.summary_json).excessValueCents, 0,
    ));
  });

  it("projects an imminent DTC hero stockout with reorder and contribution exposure", async () => {
    const { summary: hero } = await detail(PINNED_SKUS.dtcHero);
    expect(hero.firstDeficitDay).not.toBeNull();
    expect(hero.firstDeficitDay).toBeLessThanOrEqual(12);
    expect(hero.exposure30dCents).toBeGreaterThan(0);
    expect(hero.recommendedAction).toBe("reorder");
  });

  it("smooths lumpy retail demand without weekday seasonality", async () => {
    const { channelForecasts } = await detail(PINNED_SKUS.retailSpike);
    const retail = channelForecasts.find((channel) => channel.channel === "retail");
    expect(["retail_flat_56d", "retail_15_45_40"]).toContain(retail?.velocityMethod);
    expect(retail?.seasonalityApplied).toBe(false);
  });

  it("stops buying the excess SKU and exposes cancellable inbound", async () => {
    const excess = await detail(PINNED_SKUS.excessCash);
    expect(excess.summary.excessValueCents).toBeGreaterThan(9_000_000);
    expect(excess.summary.recommendedAction).toBe("stop_buying");
    expect(excess.summary.recommendedQtyUnits).toBe(0);
    expect(excess.cancellableInboundUnits).toBeGreaterThan(0);
  });

  it("keeps the dated partial receipt and counts only the PO remainder as inbound", async () => {
    const { openPoLines } = await detail(PINNED_SKUS.latePartialPo);
    const line = openPoLines.find((candidate) => candidate.receivedUnits > 0);
    if (!line) throw new Error("Missing partially received PO.");
    expect(line.remainingUnits).toBe(line.orderedUnits - line.receivedUnits);
    expect(line.confirmedEtaDate).not.toBeNull();
    expect(line.isLate).toBe(true);
    expect(line.receipts.reduce((sum, receipt) => sum + receipt.receivedUnits, 0)).toBe(line.receivedUnits);
    const facts = await loadProductFactsForSupplier(tenantId, line.supplierCode.toLowerCase(), DEFAULT_AS_OF_DATE);
    expect(facts.some(({ sku }) => sku === PINNED_SKUS.latePartialPo)).toBe(true);
  });

  it("compares competing suppliers with distinct minimum order quantities and expedite", async () => {
    const { supplierOptions } = await detail(PINNED_SKUS.moqTradeoff);
    expect(new Set(supplierOptions.map(({ supplierCode }) => supplierCode)).size).toBeGreaterThanOrEqual(2);
    expect(new Set(supplierOptions.map(({ moqUnits }) => moqUnits)).size).toBeGreaterThanOrEqual(2);
    expect(supplierOptions.some(({ mode }) => mode === "expedite")).toBe(true);
  });

  it("holds the healthy control and keeps its future supplier visible", async () => {
    const healthy = await detail(PINNED_SKUS.healthyControl);
    expect(healthy.summary.priorityScore).toBe(0);
    expect(healthy.summary.recommendedAction).toBe("hold");
    expect(healthy.summary.recommendedQtyUnits).toBe(0);
    expect(healthy.supplierOptions.some(({ variant }) => variant === "hold_reference")).toBe(true);
  });

  it("paginates frozen evidence with full totals and searches literal text", async () => {
    const all = await listAllSnapshotItems(tenantId);
    expect(all?.snapshotId).toBe(summary.snapshotId);
    expect(all?.items).toHaveLength(200);
    const paged = await listInventory(tenantId, InventoryListQuerySchema.parse({ page: 2, pageSize: 1 }));
    expect(paged.items).toEqual(all?.items.slice(1, 2));
    expect(paged.totalMatching).toBe(200);
    expect(paged.filteredExposure30dCents).toBe(summary.exposure30dCents);
    expect(paged.filteredExcessCashCents).toBe(summary.excessCashCents);
    for (const wildcard of ["%", "_", "\\"]) {
      expect(await searchSkuCandidates(tenantId, wildcard)).toEqual([]);
      expect(await searchSupplierCandidates(tenantId, wildcard)).toEqual([]);
      expect((await listInventory(tenantId, InventoryListQuerySchema.parse({ q: wildcard }))).totalMatching).toBe(0);
    }
    expect((await searchSkuCandidates(tenantId, "sku-dtc-hero", 1))[0]?.sku).toBe(PINNED_SKUS.dtcHero);
    expect((await loadProductFactsBySku(tenantId, "sku-dtc-hero"))?.facts.sku).toBe(PINNED_SKUS.dtcHero);
    const hero = await detail(PINNED_SKUS.dtcHero);
    const supplierCode = hero.summary.primarySupplierCode;
    expect((await searchSupplierCandidates(tenantId, supplierCode.toLowerCase(), 1))[0]?.supplierCode).toBe(supplierCode);
  });
});

describe("protected evidence handlers and runtime grants", () => {
  it("denies every anonymous GET independently of middleware", async () => {
    const responses = await Promise.all([
      snapshot(get("/api/snapshot")),
      inventory(get("/api/inventory")),
      skuDetail(get("/api/inventory/SKU-DTC-HERO"), skuParams()),
      suppliers(get("/api/suppliers")),
      me(get("/api/auth/me")),
    ]);
    for (const response of responses) checkStatus(response, 401);
  });

  it("uses a real login cookie for all protected reads and reconciles the stockout pill", async () => {
    const [snap, list, sku, vendors, user, stockout] = await Promise.all([
      snapshot(get("/api/snapshot", cookie)),
      inventory(get("/api/inventory?onlyActionable=false&pageSize=200", cookie)),
      skuDetail(get("/api/inventory/sku-dtc-hero", cookie), skuParams("sku-dtc-hero")),
      suppliers(get("/api/suppliers", cookie)),
      me(get("/api/auth/me", cookie)),
      inventory(get("/api/inventory?reason=stockout_risk&pageSize=200", cookie)),
    ]);
    for (const response of [snap, list, sku, vendors, user, stockout]) checkStatus(response, 200);
    expect(SnapshotSummaryDtoSchema.parse(await snap.json())).toEqual(summary);
    const all = InventoryListResponseDtoSchema.parse(await list.json());
    expect(all.totalMatching).toBe(200);
    expect(all.items).toHaveLength(200);
    expect(SkuDetailDtoSchema.parse(await sku.json()).summary.sku).toBe(PINNED_SKUS.dtcHero);
    const vendorData = SuppliersResponseDtoSchema.parse(await vendors.json());
    expect(vendorData.totalSuppliers).toBe(15);
    expect(vendorData.totalOverdueLines).toBe(summary.openOverduePoLinesCount);
    expect(vendorData.suppliersWithOverdue).toBe(summary.overdueSupplierCount);
    const liveItems = new Map(all.items.map((item) => [item.sku, item]));
    for (const vendor of vendorData.suppliers) {
      const skuSet = new Set(vendor.overdueLines.map(({ sku }) => sku));
      expect(vendor.overdueExposure30dCents).toBe([...skuSet].reduce(
        (sum, code) => sum + (liveItems.get(code)?.exposure30dCents ?? 0), 0,
      ));
    }
    const payload: { user?: unknown } = await user.json();
    expect(SessionUserDtoSchema.parse(payload.user).tenantId).toBe(tenantId);
    const risk = InventoryListResponseDtoSchema.parse(await stockout.json());
    expect(risk.items).toEqual(all.items.filter(({ firstDeficitDay }) => firstDeficitDay !== null && firstDeficitDay <= 30));
    expect(risk.totalMatching).toBe(summary.stockout30dCount);
  });

  it("rejects unknown keys, duplicate inputs, invalid booleans and invalid SKU params", async () => {
    for (const query of ["evil=1", "evil=", "onlyActionable=no", "sortBy=bogus", "page=1&page=2", "tenantId=foreign"]) {
      checkStatus(await inventory(get(`/api/inventory?${query}`, cookie)), 400);
    }
    checkStatus(await skuDetail(get("/api/inventory/invalid", cookie), skuParams("bad_sku")), 400);
    const actionable = await inventory(get("/api/inventory?onlyActionable=1", cookie));
    checkStatus(actionable, 200);
    expect(InventoryListResponseDtoSchema.parse(await actionable.json()).totalMatching).toBe(summary.actionableSkusCount);
  });

  it("checks simulation Origin and validates its body, then simulates without modifying stock or metrics", async () => {
    const path = "/api/inventory/SKU-DTC-HERO/simulate";
    const input = { mode: "expedite", extraDelayDays: 7 };
    for (const badOrigin of [null, "https://foreign.example"]) {
      checkStatus(await simulate(post(path, input, cookie, badOrigin), skuParams()), 403);
    }
    checkStatus(await simulate(post(path, input), skuParams()), 401);
    checkStatus(await simulate(post(path, { ...input, tenantId }, cookie), skuParams()), 400);
    checkStatus(await simulate(post(path, { mode: "x".repeat(4_096) }, cookie), skuParams()), 413);

    const sql = getRuntimeSql();
    const fingerprints = () => sql<{ stock: string; metrics: string }[]>`
      SELECT (SELECT md5(string_agg(md5(to_jsonb(i)::text), '' ORDER BY product_id, inv_date))
        FROM daily_inventory i WHERE i.tenant_id = ${tenantId}) AS stock,
        (SELECT md5(string_agg(md5(to_jsonb(m)::text), '' ORDER BY product_id))
        FROM sku_metrics m WHERE m.tenant_id = ${tenantId} AND m.snapshot_id = ${summary.snapshotId}) AS metrics
    `;
    const before = await fingerprints();
    const response = await simulate(post(path, input, cookie), skuParams());
    checkStatus(response, 200);
    const result = SimulateResponseDtoSchema.parse(await response.json());
    expect(result.readOnly).toBe(true);
    expect(result.appliedInputs).toEqual(input);
    expect(result.baselineFirstDeficitDay).toBe((await detail(PINNED_SKUS.dtcHero)).summary.firstDeficitDay);
    expect(await fingerprints()).toEqual(before);
  });

  it("bumps the session version, revokes the old cookie immediately, and restores the reviewer", async () => {
    const sql = getMigrationSql();
    try {
      checkStatus(await logout(post("/api/auth/logout", {}, cookie)), 200);
      const [row] = await sql<{ session_version: number }[]>`
        SELECT session_version FROM users WHERE id = ${reviewer.id} AND tenant_id = ${tenantId}
      `;
      expect(row?.session_version).toBe(reviewer.session_version + 1);
      checkStatus(await snapshot(get("/api/snapshot", cookie)), 401);
    } finally {
      await sql`
        UPDATE users SET session_version = ${reviewer.session_version}, updated_at = ${reviewer.updated_at}
        WHERE id = ${reviewer.id} AND tenant_id = ${tenantId}
          AND session_version = ${reviewer.session_version + 1}
      `;
    }
  });

  it("allows five failed logins and rate-limits the sixth (including concurrent bursts & IP limit of 5)", async () => {
    const mig = getMigrationSql();
    const rateFailurePassword = randomUUID();
    const acctOnlyIps = Array.from({ length: 6 }, (_, i) => `2001:db8:acct::${i + 1}`);
    const burstIp = `2001:db8:burst::${randomUUID().slice(0, 4)}`;
    const burstEmail = `burst-${randomUUID().slice(0, 8)}@meridiangoods.example`;
    const ipLimitIp = `2001:db8:ip::${randomUUID().slice(0, 4)}`;
    const ipEmails = Array.from({ length: 6 }, (_, i) => `ipcheck-${i}-${randomUUID().slice(0, 6)}@meridiangoods.example`);
    const cleanupKeys = [
      ...acctOnlyIps.map((ip) => hashBucketIdentifier("login:ip", ip)),
      hashBucketIdentifier("login:ip", burstIp),
      hashBucketIdentifier("login:acct", burstEmail),
      hashBucketIdentifier("login:ip", ipLimitIp),
      ...ipEmails.map((em) => hashBucketIdentifier("login:acct", em)),
    ];
    const postFrom = (ip: string, body: unknown) =>
      new Request(`${origin}/api/auth/login`, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify(body),
      });
    try {
      // Sequential account limit across distinct IPs: 5 failures allowed, 6th denied 429.
      for (let attempt = 0; attempt < 5; attempt++) {
        checkStatus(await login(postFrom(acctOnlyIps[attempt]!, { email: rateEmail, password: rateFailurePassword })), 401);
      }
      const denied = await login(postFrom(acctOnlyIps[5]!, { email: rateEmail, password: rateFailurePassword }));
      checkStatus(denied, 429);
      expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0);
      const [bucket] = await getRuntimeSql()<{ hit_count: number }[]>`
        SELECT hit_count FROM rate_buckets WHERE bucket_key = ${rateAccountBucket}
      `;
      // Denied 429 must NOT increment hit_count past 5 (prevents distorted refunds).
      expect(bucket?.hit_count).toBe(5);

      // Repeated successful logins from one IP must refund their exact microsecond window slot (no self-lockout).
      const okIp = `2001:db8:ok::${randomUUID().slice(0, 4)}`;
      cleanupKeys.push(hashBucketIdentifier("login:ip", okIp));
      for (let i = 0; i < 6; i++) {
        checkStatus(await login(postFrom(okIp, { email: credentials.email, password: credentials.password })), 200);
      }
      const [okBucket] = await getRuntimeSql()<{ hit_count: number }[]>`
        SELECT hit_count FROM rate_buckets WHERE bucket_key = ${hashBucketIdentifier("login:ip", okIp)}
      `;
      expect(okBucket?.hit_count).toBe(0);

      // Independent IP limit of 5 across 6 distinct accounts.
      for (let i = 0; i < 5; i++) {
        checkStatus(await login(postFrom(ipLimitIp, { email: ipEmails[i]!, password: rateFailurePassword })), 401);
      }
      checkStatus(await login(postFrom(ipLimitIp, { email: ipEmails[5]!, password: rateFailurePassword })), 429);

      // Atomic concurrent burst: 8 simultaneous bad-password attempts may allow AT MOST 5 through to scrypt.
      const burstResults = await Promise.all(
        Array.from({ length: 8 }, () =>
          login(postFrom(burstIp, { email: burstEmail, password: rateFailurePassword })),
        ),
      );
      const statuses = burstResults.map((r) => r.status);
      expect(statuses.filter((s) => s === 401)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    } finally {
      await mig`DELETE FROM rate_buckets WHERE bucket_key = ANY(${cleanupKeys}::text[])`;
    }
  });

  it("isolates two authenticated tenants with their own published evidence", async () => {
    const sql = getMigrationSql();
    const foreignSku = "SKU-FOREIGN-999";
    const foreignTenant = randomUUID();
    try {
      const foreignUser = await sql.begin(async (tx) => {
        await tx`INSERT INTO tenants (id, slug, name) VALUES (${foreignTenant}, 'test-iso-tenant', 'Isolation tenant')`;
        const [user] = await tx<{ id: string }[]>`
          INSERT INTO users (tenant_id, email, display_name, password_hash)
          VALUES (${foreignTenant}, 'test-iso-tenant@meridiangoods.example', 'Isolation operator',
            ${await hashPassword(randomUUID())}) RETURNING id
        `;
        const [product] = await tx<{ id: string }[]>`
          INSERT INTO products (tenant_id, sku, name, description, category, standard_cost_cents,
            default_retail_net_price_cents, default_retail_variable_cost_cents,
            default_dtc_net_price_cents, default_dtc_variable_cost_cents)
          VALUES (${foreignTenant}, ${foreignSku}, 'Foreign product', 'Isolation fixture', 'bath_linens', 100, 160, 10, 250, 20)
          RETURNING id
        `;
        const [supplier] = await tx<{ id: string }[]>`
          INSERT INTO suppliers (tenant_id, supplier_code, name, country, payment_terms, reliability_tier)
          VALUES (${foreignTenant}, 'SUP-FOREIGN', 'Foreign supplier', 'US', 'Net 30', 'high') RETURNING id
        `;
        if (!user || !product || !supplier) throw new Error("Missing isolation fixture rows.");
        await tx`
          INSERT INTO product_suppliers (tenant_id, product_id, supplier_id, is_primary,
            quoted_standard_lead_days, standard_freight_cents, moq_units, pack_size_units, price_tiers)
          VALUES (${foreignTenant}, ${product.id}, ${supplier.id}, true, 14, 100, 1, 1,
            '[{"minQtyUnits":1,"unitCostCents":100}]'::jsonb)
        `;
        return { userId: user.id, productId: product.id };
      });
      // Missing prior-day opening inventory row must fail explicitly naming the SKU (F-17).
      await expect(materializeTenantSnapshot({ tenantId: foreignTenant, sql })).rejects.toThrow(foreignSku);
      await sql`
        INSERT INTO daily_inventory (tenant_id, product_id, inv_date, opening_units, receipt_units, shipment_units, adjustment_units, closing_units)
        VALUES (${foreignTenant}, ${foreignUser.productId}, ${DEFAULT_AS_OF_DATE}::date - 1, 0, 0, 0, 0, 0)
      `;
      const [first, second] = await Promise.all([
        materializeTenantSnapshot({ tenantId: foreignTenant, sql }),
        materializeTenantSnapshot({ tenantId: foreignTenant, sql }),
      ]);
      expect(second.snapshotId).toBe(first.snapshotId);
      const { token } = await signSessionToken({ sub: foreignUser.userId, tid: foreignTenant, role: "demo_operator", ver: 1 });
      const foreignCookie = `${SESSION_COOKIE_NAME}=${token}`;
      const own = await inventory(get("/api/inventory", foreignCookie));
      checkStatus(own, 200);
      expect(InventoryListResponseDtoSchema.parse(await own.json()).items.map(({ sku }) => sku)).toEqual([foreignSku]);
      const meridian = await inventory(get(`/api/inventory?q=${foreignSku}`, cookie));
      checkStatus(meridian, 200);
      expect(InventoryListResponseDtoSchema.parse(await meridian.json()).totalMatching).toBe(0);
      checkStatus(await skuDetail(get(`/api/inventory/${foreignSku}`, cookie), skuParams(foreignSku)), 404);
      checkStatus(await skuDetail(get("/api/inventory/SKU-DTC-HERO", foreignCookie), skuParams()), 404);
    } finally {
      await sql`DELETE FROM tenants WHERE id = ${foreignTenant}`;
    }
  });

  it("denies business data writes, role changes and audit deletion to meridian_app", async () => {
    const sql = getRuntimeSql();
    const [role] = await sql<{ runtime_role: string }[]>`SELECT current_user AS runtime_role`;
    expect(role?.runtime_role).toBe("meridian_app");
    const statements = [
      sql`INSERT INTO products SELECT * FROM products WHERE false`,
      sql`UPDATE products SET name = name WHERE false`,
      sql`DELETE FROM products WHERE false`,
      sql`INSERT INTO sku_metrics SELECT * FROM sku_metrics WHERE false`,
      sql`UPDATE sku_metrics SET sku = sku WHERE false`,
      sql`DELETE FROM sku_metrics WHERE false`,
      sql`INSERT INTO planning_snapshots SELECT * FROM planning_snapshots WHERE false`,
      sql`UPDATE planning_snapshots SET is_current = is_current WHERE false`,
      sql`DELETE FROM planning_snapshots WHERE false`,
      sql`UPDATE users SET role = 'admin' WHERE false`,
      sql`SELECT id FROM audit_logs WHERE false`,
      sql`DELETE FROM audit_logs WHERE false`,
    ];
    for (const statement of statements) {
      const errorCode = await statement.then(() => undefined, getErrorCode);
      expect(errorCode).toBe("42501");
    }
  });

  it("records login, simulation and CSRF audit events without credentials or cookies", async () => {
    const wrongPassword = randomUUID();
    checkStatus(await login(post("/api/auth/login", { email: credentials.email, password: wrongPassword })), 401);
    const path = "/api/inventory/SKU-DTC-HERO/simulate";
    checkStatus(await simulate(post(path, {}, cookie, null), skuParams()), 403);
    checkStatus(await simulate(post(path, {}, cookie), skuParams()), 200);
    const auditRows = await getMigrationSql()<{ event_type: string; serialized: string }[]>`
      SELECT a.event_type, to_jsonb(a)::text AS serialized FROM audit_logs a
      WHERE request_id = ANY(${[...auditRequestIds]}::text[])
    `;
    const events = auditRows.map(({ event_type }) => event_type);
    for (const event of ["auth.login.failure", "auth.login.success", "simulate.run", "access.csrf_rejected"]) {
      expect(events).toContain(event);
    }
    const token = cookie.slice(SESSION_COOKIE_NAME.length + 1);
    expect(token.length).toBeGreaterThan(0);
    for (const { serialized } of auditRows) {
      expect(serialized.includes(credentials.password)).toBe(false);
      expect(serialized.includes(wrongPassword)).toBe(false);
      expect(serialized.includes(cookie)).toBe(false);
      expect(serialized.includes(token)).toBe(false);
    }
  });
});
