/**
 * T7 end-to-end journey against the live Postgres-backed app (200 SKUs, 15 suppliers).
 *
 * - Credentials come from `.env.local` / `process.env` (`DEMO_USER_EMAIL`, `DEMO_USER_PASSWORD`)
 *   and are never hardcoded or logged.
 * - `/api/ask` budget (30/min/user, shared by `/api/ask` + `/api/ask/stream`): 5 POSTs in test 6 and 1 in
 *   test 12 on desktop-chromium, plus 1 on mobile-chromium (7 total).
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
  // Next.js normalises loopback hosts (127.0.0.1 / [::1]) to `localhost` in middleware URLs; treat them as one origin.
  const normalizeOrigin = (u: string) => {
    const url = new URL(u);
    if (url.hostname === "127.0.0.1" || url.hostname === "[::1]") url.hostname = "localhost";
    return url.origin;
  };
  const expectedOrigin = normalizeOrigin(baseURL ?? "http://127.0.0.1:3000");
  for (const p of ["/", "/suppliers", "/skus/SKU-DTC-HERO"]) {
    await page.goto(p);
    await expect(page).toHaveURL(/\/login(\?|$)/);
    // The redirect must stay on the app's own origin — never an attacker-controlled host.
    const landed = new URL(page.url());
    expect(normalizeOrigin(landed.href), `${p} redirects same-origin`).toBe(expectedOrigin);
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

  // The favicon is a public static asset: served directly, never redirected to /login.
  const icon = await request.get("/icon.svg", { maxRedirects: 0 });
  expect(icon.status(), "/icon.svg is public").toBe(200);
  expect(icon.headers()["content-type"] ?? "").toContain("image/svg+xml");
});

// ─────────────────────────────── 2. Sign-in ───────────────────────────────

test("2 · sign-in rejects a bad password inline and lands on the reconciled cockpit", async ({ page }, info) => {
  const loginResponse = await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  if (isDesktop(info)) await shot(page, "live-login-1440.png");

  // Production CSP never allows eval (dev-only for Fast Refresh); the form degrades to POST without JS.
  const csp = (await loginResponse?.allHeaders())?.["content-security-policy"] ?? "";
  expect(csp).toContain("script-src 'self'");
  if (process.env.E2E_EXPECT_DEV_CSP !== "1") {
    expect(csp, "production CSP has no unsafe-eval").not.toContain("unsafe-eval");
    expect(csp, "production CSP has no ws: connect-src").not.toMatch(/connect-src[^;]*\bws:/);
  }
  const loginForm = page.locator("form").filter({ has: page.getByRole("button", { name: "Sign in" }) });
  await expect(loginForm).toHaveAttribute("method", /^post$/i);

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
  await expect(economics).toContainText(/[\d.]+× turns/);
  // Channel split (Retail / DTC gross margin) is progressively disclosed in the tooltip.
  await expect(economics).toHaveAttribute("title", /Retail .*35\.0% GM.*DTC .*60\.0% GM/);

  // Exposure and excess are two separate KPI cards.
  const exposure = page.locator("dl > div").filter({ hasText: "Margin at risk · 30d" });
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
  await expect(first).toContainText(/Stockout [A-Z][a-z]{2} \d+ · day \d+/);
  await expect(first.locator('[title="30-day contribution exposure"]').first()).toHaveText(/^\$[\d.]+k exposure$/);
  await expect(first).toContainText(/Reorder|Confirm \/ Expedite PO/);
  await expect(first).toContainText(/by [A-Z][a-z]{2} \d+/);
  await expect(first.locator('[title*="Deadline"]').first()).toHaveAttribute("title", /Deadline [A-Z][a-z]{2} \d+/);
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
  await expect(po).toContainText(/\d+d late/);
  await po.getByRole("button", { name: /PO-LATE-PART-01/ }).click();
  await expect(po.getByRole("button", { name: /PO-LATE-PART-01/ })).toHaveAttribute("aria-expanded", "true");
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
  const pager = page.locator('span[aria-live="polite"]').filter({ hasText: /^\d+–\d+ of \d+/ });
  await expect(pager).toHaveText(/^1–25 of 200/);

  // Page 2 proves pagination across the whole catalog.
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(pager).toHaveText(/^26–50 of 200/);
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(pager).toHaveText(/^1–25 of 200/);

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
  await expect(matrix.locator("thead th").filter({ hasText: /· primary/ }).first()).toBeVisible();
  // Key "Order qty" row renders raw need → rounded order qty.
  await expect(matrix.locator("tr").filter({ has: page.getByRole("rowheader", { name: "Order qty", exact: true }) })).toContainText(/→\s*0\s*u/);
  await page.keyboard.press("Escape");

  // Excess: Stop buying, $132.7k excess, cancellable inbound.
  await searchSku(page, "SKU-EXC-CASH");
  await expect(rows(page).first()).toContainText("Stop buying");
  await expect(rows(page).first()).toContainText("$132.7k");
  dialog = await openRow(page, "SKU-EXC-CASH");
  await expect(dialog.getByText("$132,672").first()).toBeVisible();
  await expect(dialog.locator("tr").filter({ hasText: /· cancellable/ }).first()).toBeVisible();
  // Cancellable inbound is valued at each PO line's unit cost, not standard cost.
  const cancellable = dialog.getByText(/^Cancellable inbound: [\d,]+ u · \$[\d,]+/);
  await expect(cancellable).toBeVisible();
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
  // Key metrics first; the full 17-row comparison is one click away.
  const otdRow = matrix.locator("tr").filter({ hasText: "OTD (n/d)" });
  await expect(otdRow).toHaveCount(0);
  const allMetrics = dialog.getByRole("button", { name: "All 17 metrics" });
  await expect(allMetrics).toHaveAttribute("aria-expanded", "false");
  await allMetrics.click();
  await expect(dialog.getByRole("button", { name: "Key metrics only" })).toHaveAttribute("aria-expanded", "true");
  await expect(matrix.locator("tbody > tr")).toHaveCount(18); // 17 metrics + trade-off summary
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
  await expect(delta).toContainText(/Deficit (Day \d+|none) → (Day \d+|none)/);
  await expect(delta).toContainText(/Exposure \$[\d,]+ → \$[\d,]+/);
  await expect(dialog.getByRole("button", { name: "+7d" })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByText("Simulation failed")).toHaveCount(0);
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
  const input = page.getByLabel("Ask a question about inventory");
  const waitAsk = async (q: string, trigger: () => Promise<void>) => {
    const done = page.waitForResponse((r) => isAskUrl(r.url()) && r.request().method() === "POST");
    await trigger();
    const res = await done;
    expect(res.status(), `Ask: ${q}`).toBe(200);
    await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  };
  // Idle bar: sample prompts. Inside a thread the composer is for follow-ups, so later asks are typed.
  const askPill = (q: string) => waitAsk(q, () => ask.getByRole("button", { name: q, exact: true }).first().click());
  const askTyped = (q: string) => waitAsk(q, async () => {
    await input.fill(q);
    await ask.getByRole("button", { name: "Ask", exact: true }).click();
  });
  // Provenance (source · intent · requestId) lives in the collapsed Reasoning footer of each turn.
  const openReasoning = async (turn: Locator) => {
    const toggle = turn.getByRole("button", { name: /^Reasoning/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  };

  // Idle: 3 quiet prompts + "4 more" reveals all 7 sample questions.
  const samples = ask.getByLabel("Sample questions");
  const sampleButtons = samples.getByRole("button", { name: /\?$|unmet demand$/ });
  await expect(sampleButtons).toHaveCount(3);
  await expect(samples.getByRole("button", { name: "What happens if SUP-04 is 10 days late on open purchase orders?" })).toHaveCount(0);
  await samples.getByRole("button", { name: "4 more" }).click();
  await expect(samples.getByRole("button", { name: "Fewer" })).toHaveAttribute("aria-expanded", "true");
  await expect(sampleButtons).toHaveCount(7);
  await expect(samples.getByRole("button", { name: "What happens if SUP-04 is 10 days late on open purchase orders?" })).toBeVisible();

  // (1) Stockouts in 30 days — parity with the KPI.
  await askPill("Which products will run out in the next 30 days?");
  await expect(ask.getByLabel("Sample questions")).toHaveCount(0);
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

  const turns = ask.getByTestId("ask-turn");
  await openReasoning(turns.nth(0));
  await expect(turns.nth(0)).toContainText(/ · stockouts · req/);

  // (2) Excess grouped by category (typed follow-up).
  await askTyped("How much excess cash is tied up by category?");
  await expect(turns).toHaveCount(2);
  await expect(turns.nth(1).getByRole("columnheader", { name: "Category" })).toBeVisible();
  await expect(ask.getByText("$$")).toHaveCount(0);
  await openReasoning(turns.nth(1));
  await expect(turns.nth(1)).toContainText(/ · excess_cash · req/);

  // (3) Delay sensitivity for SUP-04.
  await askTyped("What happens if SUP-04 is 10 days late on open purchase orders?");
  await expect(turns).toHaveCount(3);
  await openReasoning(turns.nth(2));
  await expect(turns.nth(2)).toContainText(/ · delay_sensitivity · req/);
  await expect(ask.getByText(/\bNaN\b/)).toHaveCount(0);

  // (4) Off-topic → graceful "unsupported" (streams via /api/ask/stream inside the active thread).
  await askTyped("What is the weather in Lisbon tomorrow?");
  await expect(turns).toHaveCount(4);
  // Unsupported → suggested follow-up questions, no Reasoning footer (never a fabricated answer).
  await expect(turns.nth(3).locator("ul li button").first()).toBeVisible();
  await expect(turns.nth(3).getByRole("button", { name: /^Reasoning/ })).toHaveCount(0);

  // "New thread" hides the active turns; the finished conversation stays in local History.
  await ask.getByRole("button", { name: "New thread" }).click();
  await expect(turns).toHaveCount(0);
  await expect(ask.getByRole("button", { name: "Conversation history" })).toContainText("1");

  // (5) Conversational identity offline → warm intro with NO empty "No matching rows" box,
  //     and pressing Enter keeps keyboard focus inside #ask-input after the composer flips to the bottom.
  const introDone = page.waitForResponse((r) => r.url().endsWith("/api/ask/stream") && r.request().method() === "POST");
  await input.fill("who are you?");
  await input.press("Enter");
  await expect(input).toBeFocused();
  expect((await introDone).status()).toBe(200);
  await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  await expect(ask.getByText(/Morning Inventory Assistant/)).toBeVisible();
  await expect(ask.getByText("No matching rows")).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.keyboard.type("follow up");
  await expect(input).toHaveValue("follow up");
  await input.fill("");

  // Composer flips below the thread once a conversation is active.
  const turnBox = await ask.getByTestId("ask-turn").first().boundingBox();
  const inputBox = await input.boundingBox();
  expect(turnBox && inputBox && inputBox.y > turnBox.y).toBe(true);

  // Ask thread persists across /suppliers navigation (browser localStorage, zero server storage).
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Suppliers" }).click();
  await expect(page).toHaveURL(/\/suppliers/);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Morning Cockpit" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(ask.getByTestId("ask-turn")).toHaveCount(1);
  await expect(ask.getByText(/Morning Inventory Assistant/)).toBeVisible();

  // Visual strip: runway + category risk split filter sync + in-flow expand/collapse.
  const visuals = page.getByTestId("morning-visuals");
  await expect(visuals).toBeVisible();
  const catSection = visuals.locator("section").nth(1);
  const runwaySection = visuals.locator("section").nth(0);
  await expect(catSection).toHaveAttribute("data-expanded", "false");
  const filterResp = page.waitForResponse((r) => r.url().includes("/api/inventory?") && r.url().includes("category=kitchen_cookware") && r.status() === 200);
  await visuals.getByRole("button", { name: /Kitchen/i }).click();
  await filterResp;
  // Clicking a category filter row must NOT accidentally toggle card expansion.
  await expect(catSection).toHaveAttribute("data-expanded", "false");
  await expect(page.locator("#f-cat")).toHaveValue("kitchen_cookware");
  await visuals.getByRole("button", { name: /Clear filter/i }).click();
  await expect(page.locator("#f-cat")).toHaveValue("");

  // Expanding Risk by Category shows full category labels + SKU counts inline; Escape collapses.
  await visuals.getByRole("button", { name: "Expand risk by category" }).click();
  await expect(catSection).toHaveAttribute("data-expanded", "true");
  await expect(catSection).toContainText("Kitchen & Cookware");
  await page.keyboard.press("Escape");
  await expect(catSection).toHaveAttribute("data-expanded", "false");

  // Expanding Stockout Runway reveals the 3 urgency bands; collapse button closes it.
  await visuals.getByRole("button", { name: "Expand 30-day stockout runway" }).click();
  await expect(runwaySection).toHaveAttribute("data-expanded", "true");
  await expect(runwaySection).toContainText("Days 1–10 · urgent");
  await visuals.getByRole("button", { name: "Collapse 30-day stockout runway" }).click();
  await expect(runwaySection).toHaveAttribute("data-expanded", "false");

  // Priority table Stock · Cover column renders Days-of-Cover traffic-light chips.
  await expect(page.getByRole("columnheader", { name: "Stock · Cover" })).toBeVisible();
  await expect(rows(page).first()).toContainText(/\d+(\.\d)?d cover/);

  // Footer glossary starts collapsed and expands on click.
  const glossaryBtn = page.getByRole("button", { name: /Glossary & acronyms/i });
  await expect(glossaryBtn).toHaveAttribute("aria-expanded", "false");
  await glossaryBtn.click();
  await expect(glossaryBtn).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#meridian-glossary")).toContainText("Stock Keeping Unit");
  await expect(page.locator("#meridian-glossary")).toContainText("Direct-to-Consumer");
  await expect(page.locator("#meridian-glossary")).toContainText("Supplier Code");
  // 24 unique terms, sorted A–Z.
  const terms = (await page.locator("#meridian-glossary dt > span:first-child").allInnerTexts()).map((t) => t.trim());
  expect(terms).toHaveLength(24);
  expect(new Set(terms.map((t) => t.toLowerCase())).size).toBe(24);
  const sorted = [...terms].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }));
  expect(terms).toEqual(sorted);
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

// ─────────────────────────────── 12. Ask history & bottom-pinned scroll ───────────────────────────────

const ASK_HISTORY_PREFIX = "meridian.ask.history.v2:";

async function storedAskHistoryKeys(page: Page): Promise<string[]> {
  return page.evaluate((prefix) => Object.keys(window.localStorage).filter((k) => k.startsWith(prefix)), ASK_HISTORY_PREFIX);
}

test("12 · Ask stays pinned to the bottom and keeps local ChatGPT-style history (desktop: 1 ask)", async ({ page, baseURL }) => {
  test.skip(!isDesktop(test.info()), "Ask budget: history journey runs on desktop only");
  await gotoCockpit(page, baseURL);
  const ask = page.locator("section").filter({ has: page.getByRole("heading", { name: "Ask the Data" }) }).first();
  const turns = ask.getByTestId("ask-turn");
  const historyBtn = ask.getByRole("button", { name: "Conversation history" });
  const question = "Which products will run out in the next 30 days?";
  await expect(historyBtn).toHaveCount(0);

  const done = page.waitForResponse((r) => (r.url().endsWith("/api/ask") || r.url().endsWith("/api/ask/stream")) && r.request().method() === "POST");
  await ask.getByRole("button", { name: question, exact: true }).click();
  expect((await done).status()).toBe(200);
  await expect(ask.getByLabel("Computing answer")).toHaveCount(0);
  await expect(turns).toHaveCount(1);

  // 20-row stockout table overflows the thread, which stays glued to the bottom; composer stays in view.
  await expect(turns.first().locator("table tbody tr")).toHaveCount(20);
  const thread = ask.getByTestId("ask-thread");
  await expect.poll(() => thread.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect.poll(() => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(4);
  await expect
    .poll(() => page.locator("#ask-input").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= window.innerHeight;
    }))
    .toBe(true);

  // New thread hides the active turns but keeps the conversation in History.
  await ask.getByRole("button", { name: "New thread" }).click();
  await expect(turns).toHaveCount(0);
  await expect(historyBtn).toContainText("History");
  await expect(historyBtn).toContainText("1");

  // Reopen from History restores the conversation.
  await historyBtn.click();
  const menu = page.getByRole("dialog", { name: "Saved conversations" });
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name: new RegExp(`^${question.replace(/[?]/g, "\\?")}`) }).click();
  await expect(menu).toHaveCount(0);
  await expect(turns).toHaveCount(1);
  await expect(turns.first()).toContainText(question);

  // Persists across client navigation and a full reload (localStorage, scoped to the signed-in user).
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Suppliers" }).click();
  await expect(page).toHaveURL(/\/suppliers/);
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Morning Cockpit" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(turns).toHaveCount(1);
  await page.reload();
  await expect(turns).toHaveCount(1);
  await expect(turns.first()).toContainText(question);
  const keys = await storedAskHistoryKeys(page);
  expect(keys).toHaveLength(1);
  const saved = await page.evaluate((k) => window.localStorage.getItem(k), keys[0] ?? "");
  expect(saved).toBeTruthy();

  // Delete the conversation: thread and History disappear, storage is emptied.
  await historyBtn.click();
  await menu.getByRole("button", { name: `Delete conversation: ${question}` }).click();
  await expect(turns).toHaveCount(0);
  await expect(historyBtn).toHaveCount(0);
  await expect.poll(() => storedAskHistoryKeys(page)).toEqual([]);

  // Restore the saved snapshot (no extra ask), then sign out: every stored conversation is cleared.
  await page.evaluate(([k, v]) => window.localStorage.setItem(k ?? "", v ?? ""), [keys[0], saved]);
  await page.reload();
  await expect(historyBtn).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  expect(await storedAskHistoryKeys(page)).toEqual([]);
  await gotoCockpit(page, baseURL);
  await expect(historyBtn).toHaveCount(0);
  await expect(turns).toHaveCount(0);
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
  await expect(page.getByTestId("supplier-overdue-SUP-04")).toContainText(/\d+d late/);

  await page.goto("/suppliers");
  await expect(page.getByRole("heading", { name: "Suppliers", level: 1 })).toBeVisible();

  const table = page.locator("table").filter({ has: page.getByRole("columnheader", { name: "OTD", exact: true }) });
  const supplierRows = table.locator("tbody > tr").filter({ hasText: /SUP-\d{2}/ });
  await expect(supplierRows).toHaveCount(15);
  for (const text of await supplierRows.allInnerTexts()) expect(text).toMatch(/(\d+%|N\/A) \(\d+\/\d+\)/);

  const code = await table.locator("tr[data-supplier]").filter({ has: page.locator('button[aria-expanded="false"]') }).first().getAttribute("data-supplier");
  const expandable = table.locator(`tr[data-supplier="${code}"] button[aria-expanded]`);
  await expandable.click();
  await expect(expandable).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId(`supplier-overdue-${code}`)).toBeVisible();
  const poTable = table.locator("table").filter({ has: page.getByRole("columnheader", { name: "Original promise" }) }).first();
  await expect(poTable.getByRole("columnheader", { name: "Confirmed ETA" })).toBeVisible();
  await expect(poTable.locator("tbody tr").first()).toContainText(/\d+d late/);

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
  await expect(rationale).toBeHidden(); // behind the collapsed "Why" disclosure
  await page.locator("summary").filter({ hasText: /^\s*Why\s*$/ }).click();
  await expect(rationale).toBeVisible();
  expect(await rationale.locator("li").count()).toBeGreaterThan(0);
  await expect(rationale).not.toContainText("cents");
  await expect(rationale).toContainText("$32,553.28");

  // +7d delay (applies to existing POs + new order by default) pushes SUP-02 arrival Day 10 -> Day 17
  // and raises simulated 30d exposure from ~$846 (+0d order) to $10,040 (vs $27,981 no-order baseline).
  await expect(page.getByLabel("Delay applies to")).toHaveValue("both");
  const sim = page.waitForResponse((r) => r.url().includes("/api/inventory/SKU-DTC-HERO/simulate") && r.request().method() === "POST" && r.status() === 200);
  await page.getByRole("button", { name: "+7d" }).click();
  await sim;
  const delta = page.getByTestId("simulation-delta");
  await expect(delta).toContainText("Deficit Day 9 → Day 9");
  await expect(delta).toContainText(/Exposure \$27,981 → \$10,040/);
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
