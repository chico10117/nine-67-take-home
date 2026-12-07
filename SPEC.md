# SPEC — Meridian Home Goods Inventory Intelligence

**Version:** `1.0.0` (frozen contract baseline `T0`)
**Frozen Business Date (`as_of`):** `2026-12-07` (start of day; Day 1 = `2026-12-07`, 365 complete historical days `2025-12-07` through `2026-12-06`)
**Deterministic Seed:** `67012026`
**Policy Version:** `v1.0-lean-pull`
**Fictional Client:** **Meridian Home Goods** — USD `80.0M` annual net sales consumer products company, **200 active SKUs** across **6 categories**, **15 suppliers** (2–3 approved sources per SKU), **2 sales channels** (`retail` = wholesale/retailer POs, `dtc` = own website), **1 pooled warehouse**.

---

## 1. End-to-End Acceptance Test

An operations lead signs in, lands on the morning priority cockpit for `2026-12-07`, identifies the highest-impact inventory exception, inspects the demand history and dated purchase orders behind it, compares at least two feasible supplier actions (including standard vs. expedite and MOQ/pack/tier trade-offs), searches any ordinary or healthy/excess SKU among all **200**, and verifies the exact same facts in **Ask the Data** (including *"Which products will run out in the next 30 days?"*), then signs out and confirms every protected page and API denies anonymous access.

---

## 2. Core Functional Requirements (Nine-67 Brief)

1. **Priority View (`/`):** Ranked list of products needing action today with primary reason (`stockout_risk`, `excess_stock`, `late_supplier`, or `rop_trigger`), secondary flags, action deadline, dollar impact (**contribution exposure** separated from **excess cash tied up**), suggested action, reason/category/supplier/channel filters, and instant search across **all 200 SKUs**.
2. **Ask the Data (embedded panel on `/` + `/api/ask`):** Plain-English question box returning:
   - explicit **reasoning steps** (applied rule, window, filters, formula summary),
   - **underlying data rows** with group totals before pagination,
   - clickable **citations** drilling into each SKU/supplier's opening stock, daily demand, and dated PO receipts.
   - Zero hallucinated numbers: LLM returns **only** a strict discriminated Zod intent object; Postgres + `src/planning` compute all numbers; deterministic templates render explanations.
3. **Recommendation for ANY of the 200 Products (drawer on `/` & `/skus/[sku]`):**
   - For triggered SKUs: recommended order quantity, recommended supplier, and side-by-side trade-offs across all approved sources (standard + expedite where offered): MOQ, pack size, next price-break option, arrival date, OTD with `n/d` sample, freight, order cash outlay, carrying cost, acquisition variance vs. standard cost, post-order cover, pre-arrival shortage, and residual shortage.
   - For overdue-unconfirmed-PO SKUs where existing PO covers demand: lead with **`confirm_or_expedite_po`** and mark replacement PO as conditional.
   - For healthy SKUs: **`hold`** (`qty = 0`) with preferred future source & terms visible.
   - For excess SKUs: **`stop_buying`** (`qty = 0`) with excess dollars at standard cost and cancellable/reducible open inbound exposed.
   - Read-only in-memory simulation toggle (`standard` vs. `expedite`, optional extra supplier delay days).
4. **Simple Login (`/login` + `/api/auth/*`):** Protects all pages and data APIs. Seeded demo credentials provisioned strictly via environment variables outside Git. Signed `HttpOnly` / `Secure` / `SameSite=Lax` session cookie with server-side version + expiry check.

---

## 3. Categories & Seed Economics (`seed = 67012026`)

Six consumer-products categories (summing to **200 SKUs**):
- `kitchen_cookware` ("Kitchen & Cookware") — 40 SKUs
- `bath_linens` ("Bath & Linens") — 34 SKUs
- `home_organization` ("Home Organization") — 36 SKUs
- `small_appliances` ("Small Appliances") — 28 SKUs
- `tableware_dining` ("Tableware & Dining") — 34 SKUs
- `outdoor_garden` ("Outdoor & Garden") — 28 SKUs

| Annual Target (365 days ending `2026-12-06`) | Retailers (`retail`) | Own Website (`dtc`) | Combined | Tolerance |
|---|---:|---:|---:|---|
| Net sales (shipped) | `$52,000,000` | `$28,000,000` | `$80,000,000` | `±0.1%` |
| Standard COGS (shipped) | `$33,800,000` | `$11,200,000` | `$45,000,000` | implied by GM |
| Gross margin | `35.0%` | `60.0%` | `43.75%` | `±0.5 pp` per channel |
| Avg daily closing inventory (at standard cost) | — | — | `~$9,000,000` | `±10%` (~5 turns / ~73 days) |

- All money stored as **integer cents** (`BIGINT` / `INTEGER`).
- Separate `requested_units` vs. `shipped_units` (`shipped_units <= requested_units`). Revenue/COGS come from `shipped_units`; demand forecasts use `requested_units`.
- Channel-variable fulfillment & selling cost stored per SKU-day (separate from standard COGS) so contribution margin per unit = `net_price - standard_cost - variable_cost`.
- Daily physical balance invariant: `closing = opening + receipts - shipments + adjustments`, `closing >= 0` for every SKU-day.

### Six Pinned Demo Scenarios (same policy as all other 194 SKUs)
1. **`SKU-DTC-HERO`** — DTC bestseller with imminent stockout (`deficit_day <= 12`), high contribution margin (`dtc` share >70%).
2. **`SKU-RTL-SPIKE`** — Retail PO spike with lower unit margin, lumpy wholesale order pattern, showing channel-aware velocity smoothing without phantom over-ordering.
3. **`SKU-EXC-CASH`** — Slow mover with material excess cash tied up at standard cost (`>$90k`), triggering `stop_buying` + excess disposition note.
4. **`SKU-LATE-PART`** — Partially received overdue PO (`received < ordered`, original promise `< 2026-12-07`) with a confirmed revised ETA, testing partial receipt accounting (no double counting).
5. **`SKU-MOQ-TRADE`** — Competing approved suppliers: cheaper high-MOQ slow source vs. faster lower-MOQ reliable source (with price-break and expedite comparison).
6. **`SKU-HEALTHY-CTL`** — Healthy control SKU (`score = 0`, `action = hold`, `recommended_qty = 0`), preferred future source still visible.

---

## 4. Inventory Planning & Forecasting Policy (`v1.0-lean-pull`)

All terms defined precisely in `GLOSSARY.md`. Day indices are calendar days; Day 1 = `2026-12-07`. Receipts post before demand.
Opening available stock `A = max(0, closing_on_hand - reserved_units)`.

### 4.1 Demand Forecast per SKU × Channel (with Lumpy Retail Guards)
- **Raw trailing velocity (displayed for transparency):** `sum(requested_units over last 28 days) / 28`.
- **DTC (`dtc`) weekday seasonality:** From the 26 complete weeks (`182` days ending `2026-12-06`), if `active_demand_days >= 14` and `overall_mean > 0`:
  - Shrink weekday mean toward overall mean (`alpha = 0.25`): `raw_s_w = (mean_w + 0.25 * overall_mean) / (overall_mean * 1.25)`.
  - Clamp to `[0.35, 2.50]` and re-normalize the 7 factors to mean `1.0`.
  - Otherwise set all `s_w = 1.0`. Never divide by zero.
- **Retail (`retail`) weekday seasonality:** **Always `s_w = 1.0`** across calendar days (wholesale POs arrive in discrete batches; dividing by weekday means causes zero-weekend explosions).
- **Weighted base velocity `v` (on deseasonalized series for DTC; raw daily series for Retail):**
  - `m_{1:7}`, `m_{8:28}`, `m_{29:56}` = mean daily requested units over days back `1..7`, `8..28`, `29..56`.
  - **DTC:** `v = 0.50 * m_{1:7} + 0.30 * m_{8:28} + 0.20 * m_{29:56}`.
  - **Retail:** if `active_po_days_in_56 >= 8`: `v = 0.15 * m_{1:7} + 0.45 * m_{8:28} + 0.40 * m_{29:56}`; else flat `v = m_{1:56}` (prevents a single monthly PO in the last 7 days from inflating velocity 2×+).
- **Support-gated trend `g`:**
  - Enabled **only** when **both** windows (`1..28` and `29..56`) have `total_requested >= 10` units **and** `active_demand_days >= 4`.
  - `g = clamp((m_{1:28} / m_{29:56})^(1/28) - 1, -0.005, +0.005)`; else `g = 0`.
- **Daily channel forecast:** `f_{c,t} = max(0, v_c * s_{c, weekday(t)} * (1 + g_c)^min(t, 28))`.
- **Pooled cumulative forecast:** `D(h) = sum_{t=1..h} (f_{retail,t} + f_{dtc,t})`.

### 4.2 Lead Time, Safety Stock, ROP & DOS
- For each approved `(sku, supplier)`: derive mean `L` and sample std dev `sigma_L` of order-to-complete-receipt calendar days over completed PO lines.
  - If `< 8` completed lines for `(sku, supplier)`, pool across all completed lines for `supplier` (flag `lead_time_source = "supplier_pooled"`).
  - If `< 2` completed lines for `supplier`, use quoted `standard_lead_days` and `sigma_L = max(1, round(0.15 * L))` (flag `lead_time_source = "quoted_fallback"`).
- Daily demand residual std dev `sigma_d`: computed over trailing 56 days from one-step pooled forecast residuals using **only history available prior to each day** (no look-ahead leakage).
- **95% cycle-service level (`z = 1.645`):**
  - Protection horizon guard: `h_eff = max(1, h)`.
  - `avg_d = D(h_eff) / h_eff`.
  - If `D(h_eff) === 0 && sigma_d === 0`, `SS(h) = 0`; else `SS(h) = ceil(1.645 * sqrt(h_eff * sigma_d^2 + avg_d^2 * sigma_L^2))`.
- **Primary source ROP:** `h_p = max(1, ceil(L_primary))`, `ROP = ceil(D(h_p) + SS(h_p))`.
- **Inventory position:** `A + firm_inbound_units` (firm = open PO lines with unexpired `original_promise_date >= as_of` OR a non-null `confirmed_eta_date >= as_of`). Past-due lines with `confirmed_eta_date = null` are tracked separately as **uncertain overdue inbound**.
- **DOS:** `D(28) > 0 ? A / (D(28) / 28) : null` (`null` displays as `"No forecast demand"`).

### 4.3 Projected Balance, Excess, Lateness & Priority Score
- **Daily projected balance `B(t)` (`t = 1..max(90, K)`):** `B(t) = A + credible_inbound_through(t) - D(t)` (where receipts post before demand; credible inbound uses `confirmed_eta_date ?? original_promise_date` for non-uncertain open POs, only counting `ordered_units - received_units`).
- **First deficit day `d`:** smallest `t >= 1` where `B(t) < 0` (exact `0` closing balance is **not** a deficit). `is_30d_stockout = (d !== null && d <= 30)`.
- **Excess units:** `H = max(90, ceil(L_primary) + 7)`, `excess_units = max(0, floor(A - D(H) - SS(h_p)))`, `excess_value_cents = excess_units * standard_cost_cents`. Cancellable open inbound reported separately.
- **Late PO line:** `original_promise_date < as_of` AND `(ordered_units - received_units) > 0`.
- **Supplier OTD (trailing 180 days):** `lines_delivered_in_full_by_original_promise / all_lines_due_in_trailing_180d`. Open overdue lines count as misses. Always store & return `otd_numerator` and `otd_denominator`.
- **Explainable Priority Score (`0..100`):**
  - `s = d !== null && d <= 30 ? 0.7 * (31 - d) / 30 + 0.3 * min(1, exposure_30d_cents / 2_500_000) : 0`
  - `x = min(1, excess_value_cents / 20_000_000)` *(tuned to `$200k` ≈ 4.4× avg per-SKU inventory so imminent stockouts lead the morning queue without flattening large slow movers at `100`)*
  - `l = has_overdue_line ? 0.7 * min(1, oldest_days_late / 28) + 0.3 * min(1, late_units / max(1, D(30))) : 0` *(28-day cap prevents moderate overdue POs with zero 30d deficit from clamping to `100` ahead of imminent stockouts)*
  - `r = (ROP > 0 && inventory_position <= ROP) ? 0.25 : 0` *(zero-demand idle SKUs with `ROP = 0` do not trigger a false reorder point)*
  - `score = 100 * max(s, x, l, r)` (ranked by unrounded `score DESC`, then `d ASC NULLS LAST`, then `sku ASC`).
  - Winning reason = highest non-zero component; secondary flags list all other components `> 0`.

### 4.4 Reorder Quantity & Multi-Supplier Trade-Offs (All 200 SKUs)
- Common comparison horizon: `K = max(approved standard_lead_days) + 7` (7-day weekly review cycle).
- For every approved `(supplier, mode)` (`standard`, plus `expedite` when supported):
  - Candidate arrival day `a = max(1, ceil(lead_days_mode))`.
  - Simulate existing supply through day `a - 1`, flooring physical inventory at `0` each day, recording **pre-arrival unmet units** by channel (allocation honors `retail` commitments first, then `dtc`).
  - Starting from closing stock on `a - 1`, compute smallest receipt `need >= 0` on day `a` keeping `B(t) >= SS_source(K)` for all `t in [a..K]`.
  - If `need > 0`, generate candidate quantity `q_base = pack * ceil(max(need, moq) / pack)`, plus **next eligible price-break tier** `q_tier = pack * ceil(tier_min_qty / pack)` when available and `<= 2.5 * q_base`.
  - Score total incremental decision cost over `K`: expected unmet contribution exposure + freight + carrying cost (`18%` annual rate on projected inventory-days at standard cost) + acquisition variance vs. standard cost (`(tier_unit_cost - standard_cost) * qty`). Display **actual order cash** (`tier_unit_cost * qty + freight`), OTD (`n/d`), arrival date, post-order cover days, pre-arrival shortage, residual shortage, and a **late-arrival sensitivity** (shifting arrival by supplier's historical avg delay days). Use OTD strictly as a tie-breaker when cost differs by `< 2%` (avoids double-counting `sigma_L`).
- **Hard invariants:** Zero `NaN`, zero `Infinity`, zero negative forecasts/quantities across all 200 SKUs.

---

## 5. Grounded "Ask the Data" Contract (`src/contracts/ask.ts`)

- **Parser model:** OpenAI **`gpt-6-luna`** (env `OPENAI_MODEL`, server-side only, `4,000ms` timeout, `max_output_tokens: 220`, input conservatively capped at `≤ 3,600` chars ≈ `≤ 1,200` tokens even at 3 chars/token). Zero raw DB rows sent to the model — only the question string + allowlisted category/supplier/channel metadata.
- **Fast-path & fallback:** Deterministic local rule parser runs first for canonical phrasings & clickable demo pills (including `"Which products will run out in the next 30 days?"`). On missing `OPENAI_API_KEY`, timeout, HTTP error, or malformed output, local fallback still answers supported queries and shows a clear retry message for unsupported ad-hoc phrasing.
- **Allowlisted Intents (Discriminated Zod Union — zero SQL from LLM):**
  1. `stockouts` *(Must)* — optional `days` (`1..90`, default `30`), `category`, `supplierCode`, `channel`, `groupBy` (`sku | category | supplier`), `limit` (`1..50`).
  2. `excess_cash` *(Must)* — optional `minExcessDollars`, `category`, `supplierCode`, `groupBy` (`sku | category | supplier`), `limit` (`1..50`).
  3. `supplier_reliability` *(Must)* — optional `supplierCode`, `onlyLate`, `sortBy` (`overdue_exposure | otd_asc | late_lines`), `limit` (`1..15`).
  4. `channel_performance` *(Must)* — optional `category`, `days` (`28 | 90 | 365`, default `365`).
  5. `sku_comparison` *(Must)* — `skuQueries` (2–3 SKUs resolved server-side with ambiguity handling).
  6. `reorder_explanation` *(Must)* — `skuQuery` (1 SKU resolved server-side, returns recommended action + supplier alternatives).
  7. `delay_sensitivity` *(Should — pure in-memory simulation over `planning.evaluate`)* — `supplierCode` or `skuQuery`, `extraDelayDays` (`1..60`, default `7`). Shifts matching open PO ETAs by `+extraDelayDays` and returns before vs. after deficit days, newly exposed SKUs, extra unmet units, and incremental 30-day contribution exposure.
- **Ambiguity / out-of-scope:** Unsupported queries return `{ status: "unsupported", message, suggestedQuestions }`. Ambiguous product/supplier strings return `{ status: "clarification_needed", candidates }`.
- **Rendering:** Deterministic templates produce `headline`, `reasoningSteps[]`, `summaryMetrics[]`, `columns[]`, `rows[]` (with stable `rowId` and SKU/supplier links), and `totalMatchCount` (before pagination).

---

## 6. Routes & API Surface

| Route | Auth | Method | Purpose |
|---|---|---|---|
| `/login` | Public | GET | Sign-in screen (password-manager compatible) |
| `/` | Protected | GET | Morning cockpit (KPI strip, priority table across all 200 SKUs, filters, search, Ask panel, SKU detail drawer) |
| `/suppliers` | Protected | GET | All 15 suppliers ranked by overdue exposure, open late POs, OTD `n/d` |
| `/skus/[sku]` | Protected | GET | Direct permalink / full-screen detail view for any SKU |
| `/api/health` | Public | GET | Returns `{ status: "ok" }` (`no-store`, leaks zero internals) |
| `/api/auth/login` | Public (rate-limited) | POST | Verifies `scrypt` password, sets signed `HttpOnly` session cookie |
| `/api/auth/logout` | Protected (origin-checked) | POST | Increments `session_version` / revokes cookie |
| `/api/auth/me` | Protected | GET | Returns current session user summary (no hash/secrets) |
| `/api/snapshot` | Protected | GET | Snapshot metadata + reconciled annual & morning KPIs |
| `/api/inventory` | Protected | GET | Paginated/filtered ranked list across all 200 SKUs |
| `/api/inventory/[sku]` | Protected | GET | Full SKU detail: demand history, open POs, partial receipts, daily balance `B(t)`, supplier comparison |
| `/api/inventory/[sku]/simulate` | Protected (origin-checked) | POST | Read-only in-memory simulation (`mode`, `extraDelayDays`, optional override `orderQty`) |
| `/api/suppliers` | Protected | GET | All 15 suppliers + open overdue lines |
| `/api/ask` | Protected (origin + rate-limited) | POST | Grounded natural-language Q&A |

Every protected API returns `Cache-Control: private, no-store` and verifies the session independently of middleware.

---

## 7. Security & Production Controls

- **Password hashing:** Node `crypto.scrypt` with per-user 16-byte random salt + `timingSafeEqual`.
- **Sessions:** HMAC-SHA256 signed token containing `{ sub, tid, role, ver, iat, exp }` (8-hour expiry), verified against `users.session_version` server-side. Cookie flags: `HttpOnly; SameSite=Lax; Path=/; Max-Age=28800` (+ `Secure` in production / `COOKIE_SECURE=true`, no `Domain` attribute).
- **Least-privilege DB:** Privileged `MIGRATION_DATABASE_URL` runs DDL/grants/seed; runtime `DATABASE_URL` connects as `meridian_app` with `SELECT` on scoped views/business tables and narrow `INSERT/UPDATE` strictly on `rate_buckets`, `audit_logs`, and `users.session_version` (via `SECURITY DEFINER` function or scoped column grant). No business-data write/reseed endpoint exists.
- **Rate limiting (atomic Postgres):** `5` failed logins per account/IP bucket per 15 minutes; `10` Ask requests per user per minute. Returns `429` with `Retry-After`.
- **Input & CSRF:** Strict Zod `.strict()` schemas rejecting unknown keys, oversized strings (`question <= 300 chars`), out-of-range horizons; parameterized Drizzle queries; allowlisted sort keys; `Origin` header check on all `POST` handlers.
- **Audit log privacy:** Record event type, `request_id`, `tenant_id`, `user_id`, outcome, latency ms, and structured intent name/status — **never raw prompts, passwords, tokens, or stack traces**.

---

## 8. Parallel Ticket DAG (`2-Worker Split` Across 3× $20 Subscriptions)

| Ticket | Deps | Owner / Model | Exclusive Paths | Budget | Definition of Done |
|---|---|---|---|---:|---|
| **T0** | — | Orchestrator (`Gemini 4 Neon`) | `docs/`, `SPEC.md`, `GLOSSARY.md`, `coding-standards.md`, `AGENTS.md`, `src/contracts/`, root configs | 40m / 20k | Docs, contracts, fixtures, configs committed; `typecheck + lint + test:unit + build` pass. |
| **T1** | T0 | Worker A (`Codex gpt-6.2-sol`, `medium`) | `db/`, `src/seed/` | 90m / 60k | Migrations, least-privilege role/views SQL, deterministic seed `67012026`, `db:verify` checking $80M±0.1%, channel GMs±0.5pp, daily balances, partial receipts, 6 pinned SKUs. |
| **T2** | T0 | Worker C (`Grok grok-4.7`, `xhigh`) | `src/planning/`, `tests/unit/planning*.test.ts` | 90m / 60k | Pure evaluator matching §4 (incl. lumpy retail PO guards); hand-calculated fixtures + zero-`NaN` tests pass. |
| **T3** | T0 | Worker B (`Claude Code Opus 5.5`, `medium`) | `src/components/`, `src/app/**/page.tsx`, `src/app/globals.css`, `src/lib/format.ts` | 100m / 55k | Morning cockpit, SKU drawer/detail w/ SVG forecast chart + accessible daily table, Ask panel, `/suppliers`, `/login` running against `src/contracts/fixtures.ts`. Desktop + mobile responsive. |
| **T4** | T0 | Orchestrator (`Gemini 4 Neon`) | `src/access/`, `src/middleware.ts`, `src/app/api/auth/`, `.github/workflows/ci.yml` | 75m / 45k | `scrypt` auth, signed cookie, origin check, Postgres rate limiter, audit logger, independent route guard helper, CI workflow. |
| **T5** | T1, T2, T4 | Worker A (`Codex gpt-6.2-sol`, `medium`) | `src/inventory/`, `src/app/api/snapshot/`, `src/app/api/inventory/`, `src/app/api/suppliers/`, `tests/integration/` | 80m / 50k | Materializes `planning_snapshots` + `sku_metrics` via `planning.evaluate`, serves scoped read-only APIs + in-memory simulator; real-Postgres integration tests pass (incl. grants & cross-tenant denial). |
| **T6** | T0, T2, T4 | Worker B, A, or C (`medium`) | `src/questions/`, `src/app/api/ask/`, `tests/unit/questions*.test.ts` | 75m / 50k | Deterministic fast-path + OpenAI `gpt-6-luna` strict JSON intent parser (`4s` timeout), 6 Must intents + filters + `groupBy` + `delay_sensitivity` (Should), numeric provenance & fallback tests. |
| **T7** | T3, T4, T5, T6 | Worker B (`Claude Code`, `medium`) | `src/components/`, `src/app/`, `e2e/` | 75m / 55k | Replace fixture adapters with live APIs, Playwright desktop + mobile full signed-in journey, screenshots captured in `tmp/screenshots/`. |
| **T8** | T1–T7 | Judge (`Codex gpt-6.2-astra` `high`/`xhigh` + `Gemini 4 Neon` visual/SQL audit) | Verification + minimal targeted fixes | 90m / 65k | Cross-vendor review (max 2 fix loops), Docker standalone smoke test, Supabase migrations/seed, Vercel Pro deploy, live login + Ask + fallback verified. |
