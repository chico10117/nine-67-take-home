/**
 * T7 end-to-end journey against the live Postgres-backed app (200 SKUs, 15 suppliers).
 *
 * - Credentials come from `.env.local` / `process.env` (`DEMO_USER_EMAIL`, `DEMO_USER_PASSWORD`)
 *   and are never hardcoded or logged.
 * - `/api/ask` budget (10/min/user): 4 POSTs on desktop-chromium + 1 on mobile-chromium (5 total).
 * - Exactly one bad-password attempt (desktop only) against a non-existent account so the demo
 *   account never locks out.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

// ─────────────────────────────── Environment ───────────────────────────────

function loadEnvLocal(): Record<string, string> {
  const file = path.resolve(process.cwd(), ".env.local");
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

const fileEnv = loadEnvLocal();
const DEMO_EMAIL = process.env.DEMO_USER_EMAIL ?? fileEnv.DEMO_USER_EMAIL ?? "";
const DEMO_PASSWORD = process.env.DEMO_USER_PASSWORD ?? fileEnv.DEMO_USER_PASSWORD ?? "";
const BAD_EMAIL = "nobody-e2e@meridiangoods.example";
const SHOTS = path.resolve(process.cwd(), "tmp/screenshots");

test.beforeAll(() => {
  if (!DEMO_EMAIL || !DEMO_PASSWORD) throw new Error("DEMO_USER_EMAIL / DEMO_USER_PASSWORD must be set (env or .env.local).");
  fs.mkdirSync(SHOTS, { recursive: true });
});

const isDesktop = (info: TestInfo) => info.project.name === "desktop-chromium";

// ─────────────────────────────── Console / page error guard ───────────────────────────────

interface Diagnostics {
  problems: string[];
  /** Expected network-status console noise (e.g. intentional 401/404) to ignore for this test. */
  allow: RegExp[];
}

const diagnostics = new WeakMap<Page, Diagnostics>();

test.beforeEach(async ({ page }) => {
  const d: Diagnostics = { problems: [], allow: [] };
  diagnostics.set(page, d);
  page.on("console", (msg) => {
    const text = msg.text();
    const type = msg.type();
    const hydration = /hydrat/i.test(text);
    if (type === "error" || hydration) {
      if (!hydration && d.allow.some((re) => re.test(text))) return;
      d.problems.push(`[console.${type}] ${text}`);
    }
  });
  page.on("pageerror", (err) => d.problems.push(`[pageerror] ${err.message}`));
});

test.afterEach(async ({ page }) => {
  const d = diagnostics.get(page);
  expect(d?.problems ?? [], "zero console errors, page errors and hydration warnings").toEqual([]);
});

function allowConsole(page: Page, ...patterns: RegExp[]) {
  diagnostics.get(page)?.allow.push(...patterns);
}

// ─────────────────────────────── Helpers ───────────────────────────────

async function apiLogin(page: Page, baseURL: string | undefined) {
  const origin = new URL(baseURL ?? "http://127.0.0.1:3000").origin;
  const res = await page.request.post("/api/auth/login", {
    data: { email: DEMO_EMAIL, password: DEMO_PASSWORD },
    headers: { Origin: origin },
  });
  expect(res.status(), "demo sign-in via API").toBe(200);
}

async function gotoCockpit(page: Page, baseURL: string | undefined) {
  await apiLogin(page, baseURL);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Morning Priority Briefing" })).toBeVisible();
}

function rows(page: Page): Locator {
  return page.locator('[data-testid="priority-row"]:visible');
}

async function searchSku(page: Page, sku: string) {
  const search = page.locator("#inv-search");
  await search.fill(sku);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toHaveAttribute("data-sku", sku);
}

async function openRow(page: Page, sku: string): Promise<Locator> {
  const row = page.locator(`[data-testid="priority-row"][data-sku="${sku}"]:visible`).first();
  // Desktop: the product button; mobile: the card button.
  const button = row.getByRole("button").first();
  await button.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(sku, { exact: true }).first()).toBeVisible();
  await expect(dialog.getByLabel("Loading SKU detail")).toHaveCount(0);
  return dialog;
}

async function expectNoHorizontalOverflow(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, "no horizontal page overflow").toBeLessThanOrEqual(clientWidth);
}

async function shot(page: Page, name: string) {
  // Let drawer slide-in / fade animations settle so captures are crisp.
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
  );
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

// ─────────────────────────────── 1. Anonymous denial ───────────────────────────────

test("1 · anonymous visitors are denied on every protected page and API", async ({ page, request, baseURL }) => {
  const expectedOrigin = new URL(baseURL ?? "http://127.0.0.1:3000").origin;
  for (const p of ["/", "/suppliers", "/skus/SKU-DTC-HERO"]) {
    await page.goto(p);
    await expect(page).toHaveURL(/\/login(\?|$)/);
    // The redirect must stay on the app's own origin — never an attacker-controlled host.
    const landed = new URL(page.url());
    expect(landed.origin, `${p} redirects same-origin`).toBe(expectedOrigin);
    expect(landed.pathname).toBe("/login");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  }

  for (const p of ["/api/snapshot", "/api/inventory", "/api/suppliers", "/api/inventory/SKU-DTC-HERO", "/api/auth/me"]) {
    const res = await request.get(p);
    expect(res.status(), `${p} denies anonymous`).toBe(401);
    expect(res.headers()["cache-control"] ?? "", `${p} is no-store`).toContain("no-store");
  }

  const health = await request.get("/api/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: "ok" });
});

// ─────────────────────────────── 2. Sign-in ───────────────────────────────

test("2 · sign-in rejects a bad password inline and lands on the reconciled cockpit", async ({ page }, info) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  if (isDesktop(info)) await shot(page, "live-login-1440.png");

  if (isDesktop(info)) {
    // Single wrong attempt on a non-existent account (never the demo account).
    allowConsole(page, /status of 401/, /status of 429/);
    await page.getByLabel("Work email").fill(BAD_EMAIL);
    await page.getByLabel("Password").fill("definitely-not-the-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator('#login-error[role="alert"]')).toHaveText(/Invalid email or password\.|Too many failed sign-in attempts\. Try again in \d+ seconds?\./);
  }

  await page.getByLabel("Work email").fill(DEMO_EMAIL);
  await page.getByLabel("Password").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);

  await expect(page.getByRole("link", { name: /Meridian Home Goods/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Morning Priority Briefing" })).toBeVisible();
  await expect(page.getByText("of 200", { exact: true })).toBeVisible();
  const economics = page.locator("header p.tabular-nums").filter({ hasText: "annual sales" });
  await expect(economics).toContainText("$80.00M");
  await expect(economics).toContainText("35.0% GM");
  await expect(economics).toContainText("60.0% GM");

  // Exposure and excess are two separate KPI cards.
  const exposure = page.locator("dl > div").filter({ hasText: "30d exposure" });
  const excess = page.locator("dl > div").filter({ hasText: "Excess cash" });
  await expect(exposure).toHaveCount(1);
  await expect(excess).toHaveCount(1);
  await expect(exposure.locator("dd").first()).toHaveText(/^\$[\d.]+[kM]$/);
  await expect(excess.locator("dd").first()).toHaveText(/^\$[\d.]+[kM]$/);

  // Real signed-in user in the header (desktop shows it inline).
  if (isDesktop(info)) await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
});

// ─────────────────────────────── 3. Priority row #1 & drill-down ───────────────────────────────

test("3 · row #1 is an imminent stockout; SKU-LATE-PART evidence drill-down preserves list state", async ({ page, baseURL }, info) => {
  await gotoCockpit(page, baseURL);

  const first = rows(page).first();
  await expect(first).toContainText("#1");
  await expect(first).toContainText("Stockout risk");
  await expect(first).toContainText(/Deficit Day \d+/);
  await expect(first).toContainText(/30d contrib\. exposure/);
  await expect(first).toContainText(/\$[\d.]+k/);
  await expect(first).toContainText(/Reorder|Confirm \/ Expedite PO/);
  await expect(first).toContainText(/Deadline [A-Z][a-z]{2} \d+/);
  const firstSku = await first.getAttribute("data-sku");
  info.annotations.push({ type: "row1", description: firstSku ?? "?" });

  await searchSku(page, "SKU-LATE-PART");
  // Bring the row into view first so the click itself doesn't scroll; then remember the position.
  await page.locator('[data-testid="priority-row"][data-sku="SKU-LATE-PART"]:visible').first().scrollIntoViewIfNeeded();
  const scrollBefore = await page.evaluate(() => window.scrollY);

  const dialog = await openRow(page, "SKU-LATE-PART");
  const po = dialog.locator("tr").filter({ hasText: "PO-LATE-PART-01" }).first();
  await expect(po).toContainText("1,500");
  await expect(po).toContainText("600");
  await expect(po).toContainText("900");
  await expect(po).toContainText("Dec 15, 2026");
  await expect(po).toContainText(/days late/);
  await po.getByRole("button", { name: /PO-LATE-PART-01/ }).click();
  await expect(dialog.getByText("Dated receipt history")).toBeVisible();
  await expect(dialog.getByText("+600 units")).toBeVisible();
  await expect(dialog.getByText(/1,500 − 600 =/)).toBeVisible();

  await dialog.getByRole("tab", { name: "Daily table" }).click();
  await expect(dialog.getByRole("tab", { name: "Daily table" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.locator("table").filter({ hasText: /Closing/i }).first()).toBeVisible();
  await dialog.getByRole("tab", { name: "Chart" }).click();
  await expect(dialog.getByRole("tab", { name: "Chart" })).toHaveAttribute("aria-selected", "true");
  if (isDesktop(info)) {
    await dialog.getByRole("button", { name: /PO-LATE-PART-01/ }).scrollIntoViewIfNeeded();
    await shot(page, "live-drawer-late-part-1440.png");
  }

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("#inv-search")).toHaveValue("SKU-LATE-PART");
  await expect(rows(page)).toHaveCount(1);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
});

// ─────────────────────────────── 4. Ordinary / healthy / excess ───────────────────────────────

test("4 · all 200 SKUs are searchable: ordinary, healthy hold and excess stop-buying", async ({ page, baseURL }) => {
  await gotoCockpit(page, baseURL);
  await expect(page.getByText(/Showing\s+1–25\s+of\s+200\s+SKUs/)).toBeVisible();

  // Page 2 proves pagination across the whole catalog.
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText(/Showing\s+26–50\s+of\s+200\s+SKUs/)).toBeVisible();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.getByText(/Showing\s+1–25\s+of\s+200\s+SKUs/)).toBeVisible();

  // Ordinary (non-pinned) SKU.
  const ordinary = rows(page).filter({ hasNotText: "Pinned" }).first();
  const ordinarySku = await ordinary.getAttribute("data-sku");
  expect(ordinarySku).toMatch(/^SKU-[A-Z]{3}-\d{3}$/);
  let dialog = await openRow(page, ordinarySku ?? "");
  await expect(dialog.getByRole("region", { name: "Supplier trade-off matrix" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Healthy control: Hold, 0 qty, preferred future source visible.
  await searchSku(page, "SKU-HEALTHY-CTL");
  await expect(rows(page).first()).toContainText("Hold");
  await expect(rows(page).first()).toContainText(/Pref\. SUP-\d+/);
  dialog = await openRow(page, "SKU-HEALTHY-CTL");
  await expect(dialog.getByText("Hold; no purchase recommended today")).toBeVisible();
  const matrix = dialog.getByRole("region", { name: "Supplier trade-off matrix" });
  await expect(matrix.getByText("Primary", { exact: true }).first()).toBeVisible();
  await expect(matrix.locator("tr").filter({ hasText: "Raw need → order qty" }).first()).toContainText(/→\s*0\s*u/);
  await page.keyboard.press("Escape");

  // Excess: Stop buying, $132.7k excess, cancellable inbound.
  await searchSku(page, "SKU-EXC-CASH");
  await expect(rows(page).first()).toContainText("Stop buying");
  await expect(rows(page).first()).toContainText("$132.7k");
  dialog = await openRow(page, "SKU-EXC-CASH");
  await expect(dialog.getByText("$132,672").first()).toBeVisible();
  await expect(dialog.getByText("Cancellable").first()).toBeVisible();
  // Cancellable inbound is valued at each PO line's unit cost, not standard cost.
  const cancellable = dialog.getByText(/Cancellable \/ reducible open inbound/);
  await expect(cancellable).toContainText("at PO cost");
  await expect(cancellable).not.toContainText("at standard cost");
  await page.keyboard.press("Escape");
});

// ─────────────────────────────── 5. Supplier trade-offs & simulation ───────────────────────────────

test("5 · supplier trade-offs side by side and live read-only simulation", async ({ page, baseURL }) => {
  await gotoCockpit(page, baseURL);
  await searchSku(page, "SKU-MOQ-TRADE");
  const dialog = await openRow(page, "SKU-MOQ-TRADE");

  const matrix = dialog.getByRole("region", { name: "Supplier trade-off matrix" });
  const optionHeaders = matrix.locator("thead th").filter({ hasText: /SUP-\d+/ });
  expect(await optionHeaders.count()).toBeGreaterThanOrEqual(2);
  const suppliers = new Set((await optionHeaders.allInnerTexts()).map((t) => /SUP-\d+/.exec(t)?.[0]));
  expect(suppliers.size).toBeGreaterThanOrEqual(2);
  const otdRow = matrix.locator("tr").filter({ hasText: "OTD (n/d)" });
  await expect(otdRow).toContainText(/(\d+%|N\/A) \(\d+\/\d+\)/);

  // Expedite with "All approved" must stay on an expedite option (SUP-11 offers expedite).
  await expect(dialog.getByLabel("Supplier", { exact: true })).toHaveValue("");
  const expediteResponse = page.waitForResponse((r) => r.url().includes("/api/inventory/SKU-MOQ-TRADE/simulate") && r.request().method() === "POST" && r.status() === 200);
  await dialog.getByRole("button", { name: "expedite", exact: true }).click();
  await expediteResponse;
  await expect(dialog.getByRole("button", { name: "expedite", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByTestId("simulation-selected-option")).toHaveText(/SUP-11 · expedite · Day \d+/);

  const simResponse = page.waitForResponse((r) => r.url().includes("/api/inventory/SKU-MOQ-TRADE/simulate") && r.request().method() === "POST" && r.status() === 200);
  await dialog.getByRole("button", { name: "+7d" }).click();
  await simResponse;
  const delta = dialog.getByTestId("simulation-delta");
  await expect(delta).toBeVisible();
  await expect(delta).toContainText("Simulated");
  await expect(delta).toContainText(/30d exposure \$[\d,]+ → \$[\d,]+/);
  await expect(dialog.getByRole("button", { name: "+7d" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByText("Simulation failed")).toHaveCount(0);
  await expect(dialog.getByText("Simulated").first()).toBeVisible();
});

// ─────────────────────────────── 6. Ask the Data parity ───────────────────────────────

test("6 · Ask the Data matches the cockpit and drills into the SKU drawer (desktop: 5 asks)", async ({ page, baseURL }, info) => {
  test.skip(!isDesktop(info), "Ask budget: the full Ask journey runs on desktop only");
  await gotoCockpit(page, baseURL);
  const snapshot = (await (await page.request.get("/api/snapshot")).json()) as { stockout30dCount: number };
  const stockoutPill = page.getByRole("group", { name: "Filter by reason" }).getByRole("button", { name: /Stockout risk/ });
  await expect(stockoutPill).toContainText(String(snapshot.stockout30dCount));
  await expect(page.getByText(`${snapshot.stockout30dCount} stockout`, { exact: true })).toBeVisible();

  const isAskUrl = (url: string) => url.endsWith("/api/ask") || url.endsWith("/api/ask/stream");
  const ask = page.getByRole("region", { name: "Ask the Data" }).or(page.locator("section").filter({ has: page.getByRole("heading", { name: "Ask the Data" }) })).first();
  const askQ = async (q: string) => {
    const done = page.waitForResponse((r) => isAskUrl(r.url()) && r.request().method() === "POST");
    await ask.getByRole("button", { name: q, exact: true }).first().click();
    const res = await done;
    expect(res.status(), `Ask: ${q}`).toBe(200);
    await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  };

  // (1) Stockouts in 30 days — parity with the KPI.
  await askQ("Which products will run out in the next 30 days?");
  await expect(ask.getByTestId("ask-total-count")).toHaveText(String(snapshot.stockout30dCount));
  await expect(ask.getByText("$$")).toHaveCount(0);
  await expect(ask.getByText(/\bNaN\b/)).toHaveCount(0);
  await shot(page, "live-ask-30d-1440.png");
  info.annotations.push({ type: "stockout-parity", description: `${snapshot.stockout30dCount}` });

  const citation = ask.getByTestId("ask-sku-citation").first();
  const citedSku = (await citation.innerText()).trim();
  await citation.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(citedSku, { exact: true }).first()).toBeVisible();
  await expect(dialog.getByLabel("Loading SKU detail")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // (2) Excess grouped by category.
  await askQ("How much excess cash is tied up by category?");
  await expect(ask.getByText("excess_cash", { exact: true })).toBeVisible();
  await expect(ask.getByRole("columnheader", { name: "Category" })).toBeVisible();
  await expect(ask.getByText("$$")).toHaveCount(0);

  // (3) Delay sensitivity for SUP-04.
  await askQ("What happens if SUP-04 is 10 days late on open purchase orders?");
  await expect(ask.getByText("delay_sensitivity", { exact: true })).toBeVisible();
  await expect(ask.getByText(/\bNaN\b/)).toHaveCount(0);

  // (4) Off-topic → graceful "unsupported" (streams via /api/ask/stream inside the active thread).
  const input = page.getByLabel("Ask a question about inventory");
  await input.fill("What is the weather in Lisbon tomorrow?");
  const done = page.waitForResponse((r) => isAskUrl(r.url()) && r.request().method() === "POST");
  await ask.getByRole("button", { name: "Ask", exact: true }).click();
  expect((await done).status()).toBe(200);
  await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  await expect(ask.getByText("Try one of these", { exact: true })).toBeVisible();
  await expect(ask.getByTestId("ask-turn")).toHaveCount(4);

  // "New thread" clears in-memory history and collapses the briefing thread.
  await ask.getByRole("button", { name: "New thread" }).click();
  await expect(ask.getByTestId("ask-turn")).toHaveCount(0);

  // (5) Conversational identity offline → warm intro with NO empty "No matching rows" box.
  await input.fill("who are you?");
  const introDone = page.waitForResponse((r) => r.url().endsWith("/api/ask/stream") && r.request().method() === "POST");
  await ask.getByRole("button", { name: "Ask", exact: true }).click();
  expect((await introDone).status()).toBe(200);
  await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  await expect(ask.getByText(/Morning Inventory Assistant/)).toBeVisible();
  await expect(ask.getByText("No matching rows")).toHaveCount(0);

  // Composer flips below the thread once a conversation is active.
  const turnBox = await ask.getByTestId("ask-turn").first().boundingBox();
  const inputBox = await input.boundingBox();
  expect(turnBox && inputBox && inputBox.y > turnBox.y).toBe(true);

  // Ask thread persists across /suppliers navigation in the same tab (sessionStorage, zero server storage).
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Suppliers" }).click();
  await expect(page).toHaveURL(/\/suppliers/);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Morning Cockpit" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(ask.getByTestId("ask-turn")).toHaveCount(1);
  await expect(ask.getByText(/Morning Inventory Assistant/)).toBeVisible();

  // Visual strip: runway + category risk split filter sync.
  const visuals = page.getByTestId("morning-visuals");
  await expect(visuals).toBeVisible();
  const filterResp = page.waitForResponse((r) => r.url().includes("/api/inventory?") && r.url().includes("category=kitchen_cookware") && r.status() === 200);
  await visuals.getByRole("button", { name: /Kitchen/i }).click();
  await filterResp;
  await expect(page.locator("#f-cat")).toHaveValue("kitchen_cookware");
  await visuals.getByRole("button", { name: /Clear filter/i }).click();
  await expect(page.locator("#f-cat")).toHaveValue("");

  // Footer glossary starts collapsed and expands on click.
  const glossaryBtn = page.getByRole("button", { name: /Glossary & acronyms/i });
  await expect(glossaryBtn).toHaveAttribute("aria-expanded", "false");
  await glossaryBtn.click();
  await expect(glossaryBtn).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#meridian-glossary")).toContainText("Stock Keeping Unit");
  await expect(page.locator("#meridian-glossary")).toContainText("Direct-to-Consumer");
  await expect(page.locator("#meridian-glossary")).toContainText("Supplier Code");
  await page.locator("#meridian-glossary").scrollIntoViewIfNeeded();
  await shot(page, "live-glossary-1440.png");
  await glossaryBtn.click();
  await expect(glossaryBtn).toHaveAttribute("aria-expanded", "false");
});

test("6m · Ask the Data focused check on mobile (1 ask)", async ({ page, baseURL }, info) => {
  test.skip(isDesktop(info), "mobile-only Ask check");
  await gotoCockpit(page, baseURL);
  const snapshot = (await (await page.request.get("/api/snapshot")).json()) as { stockout30dCount: number };
  const done = page.waitForResponse((r) => (r.url().endsWith("/api/ask") || r.url().endsWith("/api/ask/stream")) && r.request().method() === "POST");
  await page.getByRole("button", { name: "Which products will run out in the next 30 days?", exact: true }).click();
  expect((await done).status()).toBe(200);
  await expect(page.getByTestId("ask-total-count")).toHaveText(String(snapshot.stockout30dCount));
  await expectNoHorizontalOverflow(page);
});

// ─────────────────────────────── 7. Suppliers ───────────────────────────────

test("7 · /suppliers lists all 15 suppliers with n/d OTD and overdue PO detail", async ({ page, baseURL }, info) => {
  await apiLogin(page, baseURL);

  // Deep link from Ask / cockpit expands and highlights the requested supplier.
  await page.goto("/suppliers?supplier=SUP-04");
  const deepRow = page.locator('tr[data-supplier="SUP-04"]');
  await expect(deepRow).toHaveAttribute("data-highlighted", "true");
  await expect(deepRow.getByRole("button", { expanded: true })).toBeVisible();
  await expect(page.getByTestId("supplier-overdue-SUP-04")).toBeVisible();
  await expect(page.getByTestId("supplier-overdue-SUP-04")).toContainText(/days late/);

  await page.goto("/suppliers");
  await expect(page.getByRole("heading", { name: "Suppliers", level: 1 })).toBeVisible();

  const table = page.locator("table").filter({ has: page.getByRole("columnheader", { name: "OTD (n/d)" }) });
  const supplierRows = table.locator("tbody > tr").filter({ hasText: /SUP-\d{2}/ });
  await expect(supplierRows).toHaveCount(15);
  for (const text of await supplierRows.allInnerTexts()) expect(text).toMatch(/(\d+%|N\/A) \(\d+\/\d+\)/);

  const expandable = table.locator('button[aria-expanded="false"]').first();
  await expandable.click();
  await expect(table.getByText("Overdue PO lines · original promise vs confirmed ETA")).toBeVisible();
  const poTable = table.locator("table").filter({ has: page.getByRole("columnheader", { name: "Original promise" }) }).first();
  await expect(poTable.getByRole("columnheader", { name: "Confirmed ETA" })).toBeVisible();
  await expect(poTable.locator("tbody tr").first()).toContainText(/days late/);

  if (isDesktop(info)) await shot(page, "live-suppliers-1440.png");
  else await expectNoHorizontalOverflow(page);
});

// ─────────────────────────────── 8. Permalinks ───────────────────────────────

test("8 · SKU permalinks render and unknown SKUs 404", async ({ page, baseURL }) => {
  allowConsole(page, /status of 404/);
  await apiLogin(page, baseURL);
  const ok = await page.goto("/skus/SKU-DTC-HERO");
  expect(ok?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("SKU-DTC-HERO").first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Supplier trade-off matrix" })).toBeVisible();

  // Rationale renders formatted USD, never raw cents.
  const rationale = page.getByTestId("recommendation-rationale");
  await expect(rationale).not.toContainText("cents");
  await expect(rationale).toContainText("$32,553.28");

  // +7d delay (applies to existing POs + new order by default) pushes SUP-02 arrival Day 10 -> Day 17
  // and raises simulated 30d exposure from ~$846 (+0d order) to $10,040 (vs $27,981 no-order baseline).
  await expect(page.getByLabel("Delay applies to")).toHaveValue("both");
  const sim = page.waitForResponse((r) => r.url().includes("/api/inventory/SKU-DTC-HERO/simulate") && r.request().method() === "POST" && r.status() === 200);
  await page.getByRole("button", { name: "+7d" }).click();
  await sim;
  const delta = page.getByTestId("simulation-delta");
  await expect(delta).toContainText("Simulated Day 9");
  await expect(delta).toContainText(/30d exposure \$27,981 → \$10,040/);
  await expect(page.getByTestId("simulation-selected-option")).toHaveText("Order SUP-02 · standard · Day 17");

  const missing = await page.goto("/skus/SKU-DOES-NOT-EXIST");
  expect(missing?.status()).toBe(404);
});

// ─────────────────────────────── 9. CSV export ───────────────────────────────

test("9 · CSV export downloads the ranked list with a header row", async ({ page, baseURL }) => {
  await gotoCockpit(page, baseURL);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: /Export CSV/ }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^meridian-priority-2026-12-07\.csv$/);
  const file = await download.path();
  const csv = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  const lines = csv.trim().split(/\r?\n/);
  expect(lines[0]).toMatch(/^Rank,SKU,Product,Category,Primary supplier/);
  expect(lines.length).toBe(201);
});

// ─────────────────────────────── 10. Sign out & revocation ───────────────────────────────

test("10 · sign out revokes the session cookie server-side", async ({ page, baseURL, request, context }) => {
  allowConsole(page, /status of 401/);
  await gotoCockpit(page, baseURL);
  const cookies = await context.cookies();
  expect(cookies.length).toBeGreaterThan(0);
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  expect((await request.get("/api/snapshot", { headers: { cookie: cookieHeader } })).status()).toBe(200);

  const signOut = page.getByRole("button", { name: "Sign out" }).filter({ visible: true });
  if ((await signOut.count()) === 0) await page.getByRole("button", { name: "Open menu" }).click();
  await signOut.first().click();
  await expect(page).toHaveURL(/\/login$/);

  await page.goto("/");
  await expect(page).toHaveURL(/\/login/);

  const replay = await request.get("/api/snapshot", { headers: { cookie: cookieHeader } });
  expect(replay.status(), "old cookie is revoked").toBe(401);
  expect(replay.headers()["cache-control"] ?? "").toContain("no-store");
});

// ─────────────────────────────── 11. Screenshots ───────────────────────────────

test("11 · screenshots against live 200-SKU data (+ mobile overflow)", async ({ page, baseURL }, info) => {
  await gotoCockpit(page, baseURL);
  await expect(rows(page).first()).toBeVisible();

  if (isDesktop(info)) {
    await shot(page, "live-cockpit-1440.png");
    await openRow(page, "SKU-DTC-HERO");
    await shot(page, "live-drawer-hero-1440.png");
    await page.keyboard.press("Escape");
  } else {
    await expectNoHorizontalOverflow(page);
    await shot(page, "live-cockpit-mobile-412.png");
    const dialog = await openRow(page, "SKU-DTC-HERO");
    await expect(dialog.getByRole("region", { name: "Supplier trade-off matrix" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await shot(page, "live-drawer-mobile-412.png");
    await page.keyboard.press("Escape");
  }
});
