# Meridian Home Goods — Inventory Intelligence

**Welcome, Nine-67 team!**  
This repository contains the working prototype built for the **AI Product Engineer — Forward Deployed Engineer** take-home exercise: a morning inventory planning cockpit for **Meridian Home Goods**, a fictional **$80M** two-channel consumer products brand (**200 active SKUs**, **15 approved suppliers**, **retailers + website DTC**) moving off spreadsheet planning.

- **Live Demo:** [`https://demo.chikocorp.com`](https://demo.chikocorp.com) *(protected by sign-in; test credentials shared privately)*
- **Planning Snapshot:** Morning of **Dec 7, 2026** (`v1.0-lean-pull`, deterministic seed `67012026`, read-only demo workspace)
- **Hosted Stack:** Next.js 15 (App Router, strict TypeScript) on **Vercel Pro** + **Supabase PostgreSQL 17** *(with a standalone Docker image ready for customer-cloud deployment)*

---

## 2-Minute Demo Tour

Once signed in with the credentials sent separately, here is the fastest way to walk through all four brief requirements:

1. **Morning Priority Briefing (`/`)** — See all **200 SKUs** reconciled to **$80.00M** trailing net sales (`$52.00M` Retailers @ `35.0%` GM · `$28.00M` Website DTC @ `60.0%` GM · `4.96×` turns). **63 SKUs** need action today (`28` 30-day stockout risk, `14` late supplier, `27` excess stock, `24` ROP trigger). Notice that **30-day contribution exposure (`$116.8k`)** and **excess cash tied up (`$742.5k`)** are **never added together** — one is potential margin sensitivity, the other is working capital already spent above policy.
2. **Ask the Data (embedded panel on `/` · `POST /api/ask`)** — Click any sample pill (e.g. *"Which products will run out in the next 30 days?"* → **28 matches**, matching the KPI card and table filter) or type a plain-English question of your own (e.g. *"Where is our most sluggish cash trapped in bath goods?"* or *"If Aegean Loom Textiles slips by nine days on inbound shipments, what breaks?"*). Every answer shows the parser badge (`deterministic`, `openai · gpt-6-luna`, or `fallback`), applied filters, explicit reasoning steps, underlying data rows with pre-pagination totals, and clickable citations.
3. **Recommendation & What-If Simulator (any of the 200 SKUs)** — Click any row to open its slide-over drawer (or permalink `/skus/[sku]`). Inspect the 90-day projected balance `B(t)` SVG chart (with keyboard arrow inspection + accessible daily table tab), side-by-side supplier trade-offs (MOQ, pack rounding, price-break tiers, freight, carrying cost, acquisition variance, OTD `n/d`), open PO partial receipts, and the read-only simulator (`standard` vs. `expedite`, delay days + delay scope, supplier override, quantity override).
4. **Supplier Reliability (`/suppliers`)** — All **15 suppliers** ranked by overdue exposure (deduplicated across distinct SKUs at the portfolio level), with trailing 180-day OTD always shown as **`n/d`** (counting open overdue POs as misses) and expandable overdue lines comparing **original promise** vs. **confirmed ETA**.
5. **CSV Export** — Export any filtered inventory view or supplier view to CSV with OWASP formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r`, including after leading whitespace).

### Pinned Scenarios Worth Clicking

| SKU | Story | What to look for |
| --- | --- | --- |
| **`SKU-DTC-HERO`** | Row #1 · Imminent DTC shortage | Score `81` · `88.4%` DTC · crosses zero on **Day 9 (`Dec 15, 2026`)** · `$28.0k` 30d exposure · recommends **876 u** from `SUP-02` (`$32,553.28` cash outlay, `$3,799.99` decision cost). Try **`+7d`** delay in the simulator (`Day 10 → Day 17`). |
| **`SKU-RTL-SPIKE`** | Lumpy wholesale demand guard | `91.5%` retail · uses `retail_15_45_40` smoothing with weekday seasonality disabled so a single monthly PO doesn't inflate velocity. |
| **`SKU-EXC-CASH`** | Working capital tied up | Row #3 · Score `66` · **`stop_buying` (`0 u`)** · **`$132.7k`** excess at standard cost · `150` cancellable open inbound units valued separately **at PO cost** (`$2,188.50`). |
| **`SKU-LATE-PART`** | Partial delivery & revised ETA | `600` of `1,500` received (`Nov 29, 2026`), **`900` remaining** counted toward `B(t)` · original promise `Nov 26` preserved alongside confirmed ETA `Dec 15` (`+11 days late`). |
| **`SKU-MOQ-TRADE`** | MOQ vs. expedite trade-off | Compares `SUP-03` (`MOQ 1,800`, standard) vs. `SUP-11` (`MOQ 144`, expedite). Switch simulator to **All approved → Expedite** to watch it pick **`SUP-11 · expedite`**. |
| **`SKU-HEALTHY-CTL`** | Zero-order control | Score `0` · **`hold` (`0 u`)** · keeps its preferred future source (`SUP-12`) visible for reference. |

*(Also try **`SKU-KIT-003`** at Row #2 for an unconfirmed overdue PO excluded from `B(t)`, or **`SKU-ORG-030`** for a confirm-first late PO pointing to the actual overdue PO supplier `SUP-08` rather than primary `SUP-07`.)*

---

## Core Design Principles

### 1. Deterministic Planning Math (`src/planning/`)
All supply-chain arithmetic lives in a **100% pure TypeScript module** (zero database, network, filesystem, `process.env`, `Date.now`, or `any`).
- **Two-channel demand forecasting:** DTC uses `50/30/20` velocity + shrunk weekday seasonality; Retail disables weekday seasonality (`1.0`) and gates weighting (`15/45/40` vs. flat 56-day average) so lumpy wholesale POs never create phantom spikes.
- **No look-ahead leakage:** Residual demand variance `sigma_d` is computed over trailing 56 days using only history available prior to each day. Lead-time variance `sigma_L` falls back gracefully (`sku+supplier` → `supplier_pooled` → `quoted_fallback`).
- **Safety stock & ROP:** `95%` cycle-service level (`z = 1.645`), receipts posted before demand, exact `0` closing balance is **not** a deficit.
- **Common comparison horizon `K`:** Every approved `(supplier, mode)` option (plus the next price-break tier up to `2.5×` base need) is scored across the full `1..K` horizon: unmet contribution exposure + freight + carrying cost (`18%/yr` on pre- and post-arrival inventory-days) + acquisition variance vs. standard cost. Supplier OTD is used strictly as a `< 2%` cost tie-breaker to avoid double-counting lead-time variance.
- **Explainable priority score (`0–100`):** `100 × max(stockout, excess, late_supplier, rop_trigger)` with policy caps (`$25k` 30d exposure, `$200k` excess cash, `28` days late) so imminent stockouts lead the morning queue without flattening slow movers at `100`.

### 2. Grounded "Ask the Data" (`src/questions/`)
The language model **never writes SQL and never generates numbers**.
- Canonical questions and demo pills resolve via a deterministic local rule parser first (`local_rule`, `~100ms`, `$0`).
- Novel phrasings call **OpenAI `gpt-6-luna`** (`/v1/responses`, `reasoning: { effort: "none" }`, `max_output_tokens: 220`, `store: false`, `4,000ms` timeout, prompt capped at `≤ 3,600` chars).
- **Zero raw DB rows leave the server** — the model sees only the sanitized question (`≤ 300` chars) plus allowlisted category and supplier codes/names.
- Model output is strictly validated against a discriminated Zod union (`stockouts`, `excess_cash`, `supplier_reliability`, `channel_performance`, `sku_comparison`, `reorder_explanation`, `delay_sensitivity`, `unsupported`), then executed against the materialized Postgres snapshot and pure simulator.
- If `OPENAI_API_KEY` is missing, times out, or returns invalid output, the route degrades safely to `local_fallback` with server-owned messages (no verbatim LLM prose).

### 3. Security & Data Isolation (`src/access/`, `db/roles.sql`)
- **Authentication:** Salted Node `scrypt` (`N=16384, r=8, p=1`) with constant-time verification (`timingSafeEqual` + dummy fallback). HMAC-SHA256 signed cookies (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=28800`).
- **Session revocation:** Every protected page (`force-dynamic` Server Components) and API route independently calls `getServerSession()` / `requireSession()` checking DB `is_active` and `session_version`. Sign-out increments `session_version` via a tenant-scoped `SECURITY DEFINER` function (`public.revoke_user_sessions`), immediately invalidating old cookies (`401`).
- **Atomic rate limiting:** Postgres-backed conditional CTE upserts (`5` failed logins per account and per IP per 15 min, reserved *before* `scrypt` so concurrent bursts cannot slip through; `10` Ask queries per user per min), storing only HMAC-hashed bucket keys — never raw IPs or emails.
- **Least-privilege Postgres & Supabase lockdown:**
  - Vercel production runtime holds **only** `DATABASE_URL` connected as the restricted **`meridian_app`** role over Supavisor Transaction Pooler (`:6543`, `prepare: false`) — no superuser migration URL or demo password exists in Vercel runtime.
  - `meridian_app` has read-only `SELECT` on business tables, column-scoped `SELECT` on `users`, `SELECT/INSERT/UPDATE` on `rate_buckets`, and **strictly write-only `INSERT`** on `audit_logs` (`SELECT/UPDATE/DELETE` denied with `42501`).
  - **Row Level Security** is enabled on all `public` tables, `v_open_po_lines` uses `security_invoker = true`, `PUBLIC` schema grants are revoked, and Supabase's `anon` / `authenticated` PostgREST roles are locked down (verified `401` / `404` over HTTPS).
- **CSRF, headers & audit privacy:** Strict `Origin` validation + `Sec-Fetch-Site: cross-site` block, streaming byte-capped JSON body reader, open-redirect sanitization (checking the final serialized URL), `CSP` / `HSTS` / `X-Frame-Options: DENY` / `nosniff` / `private, no-store`, and sanitized `audit_logs` with zero raw prompts, passwords, tokens, or cookies.

---

## Snapshot Reconciliation & Verification

Exact verified totals on the live **Supabase PostgreSQL 17** snapshot (`2025-12-07` → `2026-12-06`, 146,000 channel-day sales rows, 73,000 daily inventory rows):

| Metric | Value |
| --- | ---: |
| Annual Net Sales (Combined) | `$79,999,922.86` (`43.75%` GM) |
| Retailers (Wholesale) | `$52,000,020.56` (`35.00%` GM) |
| Website (DTC) | `$27,999,902.30` (`60.00%` GM) |
| Avg Daily Closing Inventory (at std cost) | `$9,066,380.21` (`4.96×` turns · `73.5` DOH) |
| Current Inventory (`2026-12-06` close) | `$8,255,325.48` |
| Active SKUs / Actionable / Healthy | `200` / `63` / `137` |
| 30-Day Contribution Exposure | `$116,818.37` (`28` stockout SKUs) |
| Excess Cash Tied Up (`90d+` policy) | `$742,513.85` (`27` excess SKUs) |
| Open Overdue PO Lines | `14` lines across `7` suppliers |

### Automated Checks & Audits
- **Static checks:** `npm run typecheck` (`tsc --noEmit`, `strict` + `noUncheckedIndexedAccess` → 0 errors), `npm run lint` (`eslint . --max-warnings=0`, `no-explicit-any: error` → 0 warnings).
- **Unit tests (`npm run test:unit`):** **96 passed** (7 files — contracts, auth/CSRF/streaming reader, CSV escaping & formatting, pure planning math + edge cases + 50-SKU zero-`NaN` stress test, Ask local/OpenAI parser & HTTP handler).
- **Database invariants (`npm run db:verify`):** **34 passed** on both CI Postgres 16 and **live Supabase Postgres 17** (`0/0/0/0/0` balance/continuity/receipt/shipment/PO errors, `RLS missing=0`, `security_invoker=true`, `api_roles=2 api_leaks=0`, `meridian_app` write/audit-read `42501` denials).
- **Integration tests (`npm run test:integration`):** **20 passed** (tenant isolation, session revocation, 8-way concurrent login burst `5× 401 / 3× 429`, 6× consecutive successful logins refunding slots to `0`, missing opening inventory error, all 7 sample Ask questions + `sku_comparison` numeric parity, `10/min` Ask `429 + Retry-After`, audit privacy).
- **Playwright E2E (`npm run test:e2e`):** **22 passed, 2 skipped, 0 failed** across `desktop-chromium` (`1440×900`) and `mobile-chromium` (`412px`, Pixel 7) — zero console errors, zero page errors, zero hydration warnings, zero mobile horizontal overflow. *(The 2 deliberate viewport skips keep Ask calls at 5/run under the 10/min limit.)*
- **Live LLM smoke test:** Verified real `POST /v1/responses` calls to `gpt-6-luna` (`HTTP 200`, `2.3–2.6s`, `~550` input / `29–47` output / `0` reasoning tokens, `store: false`, zero DB rows sent) and graceful `local_fallback` when unset.
- **Standalone Docker smoke test:** `docker build` passes cleanly (`308 MB`, non-root `uid=1001`, zero `.env*` files inside image, all 6 security headers verified).
- **Cross-vendor adversarial review:** Built using a spec-first, PR-gated workflow across 4 distinct model vendors (**Gemini 4 Neon** orchestrator/auth/security/visual audit, **Codex `gpt-6.2-sol`** DB/inventory/fixes, **Claude Code `opus-5-5`** editorial UI & Playwright E2E, **Grok `grok-4.7`** initial pure planning & Ask modules), followed by two rounds of read-only, secret-free adversarial auditing by **Codex `gpt-6.2-astra`** (replaying all 200 SKUs in memory). Every real bug surfaced by the Judge and live `gpt-6-luna` smoke test was patched via PR #2 before deployment.

---

## Repository Map

```text
src/
  contracts/         Shared Zod schemas, constants, and DTO types
  planning/          100% pure forecasting, safety stock, B(t), supplier scoring & simulation
  inventory/         Snapshot materializer, point-in-time PO queries & tenant-scoped reads
  questions/         Local rule parser, bounded OpenAI gpt-6-luna parser, cache & presenters
  access/            scrypt passwords, HMAC cookies, CSRF/Origin, Postgres rate limiter & audit logs
  components/        Editorial morning cockpit, SVG balance chart, drawer, Ask panel & /suppliers
  app/               Next.js App Router pages (/, /login, /suppliers, /skus/[sku]) & /api/* routes
db/
  migrations/        Sequential SQL migrations (0001_init.sql, 0002_security_and_indexes.sql)
  roles.sql          Least-privilege meridian_app grants, RLS policies & API-role lockdown
  migrate|seed|verify.ts
tests/               Vitest unit (tests/unit/) and Postgres integration (tests/integration/)
e2e/                 Playwright desktop + mobile end-to-end suite (smoke.spec.ts)
docs/adr/            Architecture Decision Records (001, 002, 003)
SPEC.md              Frozen domain, math, API & security specification
GLOSSARY.md          Canonical supply-chain metric definitions
coding-standards.md  TypeScript, boundary validation & testing rules
Dockerfile           Multi-stage Next.js standalone image for customer-cloud portability
```

---

## Local Development Setup

**Prerequisites:** Node.js 22+, Docker (optional, for local Postgres 16 if not using Supabase).

```bash
# 1. Install dependencies
npm ci

# 2. Configure environment variables (never commit .env.local)
cp .env.example .env.local
# Fill in MIGRATION_DATABASE_URL, DATABASE_URL, APP_DB_ROLE_PASSWORD,
# SESSION_SECRET (`openssl rand -hex 32`), DEMO_USER_EMAIL, DEMO_USER_PASSWORD.
# OPENAI_API_KEY is optional — leave blank to run 100% deterministically offline.

# 3. Start local PostgreSQL 16 (bound to 127.0.0.1:5439)
docker compose up -d

# 4. Migrate, apply least-privilege grants & RLS, seed 200 SKUs, materialize & verify (34 checks)
npm run db:reset

# 5. Start the dev server
npm run dev
```

### Useful Scripts

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `npm run lint` | ESLint with `--max-warnings=0` |
| `npm run test:unit` | Fast offline domain & security unit tests (96 tests) |
| `npm run test:integration` | Real-Postgres API, concurrency, grants & Ask parity tests (20 tests) |
| `npm run db:reset` | Run `db:migrate && db:seed && db:materialize && db:verify` |
| `npm run build && npm run start` | Production build & server |
| `npm run test:e2e` | Playwright desktop + mobile smoke suite (requires server on `E2E_BASE_URL`) |

---

## Cloud Portability & What We Would Build Next

- **Customer-Cloud Target Mapping:** This demo runs on **Vercel Pro + Supabase PostgreSQL** for rapid evaluation. Because it uses standard PostgreSQL migrations, Node runtime APIs, and a standalone multi-stage [`Dockerfile`](Dockerfile), it maps cleanly to **Azure Container Apps + Azure Database for PostgreSQL + Azure Key Vault** *(target architecture — not deployed on Azure for this demo)*.
- **ERP & Source-of-Truth Rollout:** For a real $80M consumer brand, spreadsheets act only as a transitional onboarding bridge (validated CSV/sheet drop with quarantine rules for `#REF!`, negative stock, or `received > ordered`). In production, immutable morning snapshots ingest directly from **ERP** (NetSuite / D365 Business Central), **DTC** (Shopify Plus), **retail EDI** (SPS Commerce), **3PL WMS**, and supplier ETA updates.
- **Next Product Milestones:**
  1. PO draft generation & approval workflow writing back to ERP with role-based permissions and full audit trail.
  2. Automated supplier ETA follow-up emails / Slack morning digest for overdue unconfirmed lines.
  3. Scheduled daily snapshot history so ops can track week-over-week stockout exposure and excess burn-down.
  4. Multi-warehouse / DC allocation, promotional demand uplifts, and seasonality calibration for holiday peaks.
  5. SSO (OIDC/SAML) integration and per-tenant RLS session variables for multi-brand rollouts.

---

## Further Reading

- [`SPEC.md`](SPEC.md) — Full product, data, math, Ask, API, and security specification
- [`GLOSSARY.md`](GLOSSARY.md) — Exact definitions of exposure, excess, OTD, ROP, `B(t)`, and priority score
- [`coding-standards.md`](coding-standards.md) — Engineering conventions and verification rules
- [`docs/adr/001-runtime-and-portability.md`](docs/adr/001-runtime-and-portability.md) — Runtime & Azure portability mapping
- [`docs/adr/002-inventory-policy-and-as-of.md`](docs/adr/002-inventory-policy-and-as-of.md) — As-of snapshot & `v1.0-lean-pull` policy
- [`docs/adr/003-grounded-queries-and-demo-access.md`](docs/adr/003-grounded-queries-and-demo-access.md) — Grounded LLM boundary & demo auth design
