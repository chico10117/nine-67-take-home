# Coding Standards

Keep this file compact, enforceable, and deterministic. Whenever a review reveals a recurring bug class, tighten a check here and add a lint rule or unit test.

## 1. TypeScript & Static Discipline
- `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`.
- **Zero `any`** (`@typescript-eslint/no-explicit-any: "error"`). Use `unknown` at I/O edges and narrow with Zod.
- **Zero ESLint warnings** (`eslint . --max-warnings=0`).
- Use inline `import type` for type-only imports.
- Prefer explicit `null` sentinels over `Infinity`, `NaN`, or magic `-1` values (`daysOfSupply: number | null`).
- Store money strictly as **integer cents** (never float dollars in DB or domain contracts). Round only at explicit documented boundaries.

## 2. Deep Module Boundaries
- `src/contracts/` — shared DTO types, Zod schemas, enums, policy constants, and deterministic UI fixtures. Zero DB or network imports.
- `src/planning/` — **100% pure functions** (zero DB, zero `fetch`, zero `Date.now()`, zero `process.env`). Receives typed facts + `asOfDate` + policy; returns typed metrics & explanation intermediates.
- `db/` & `src/seed/` — Drizzle schema, SQL migrations, role/grant scripts, deterministic data generator, and reconciliation verifier.
- `src/access/` — session crypto, `scrypt` password hashing, `requireSession()`, origin CSRF guard, atomic Postgres rate limiter, and sanitized audit logger.
- `src/inventory/` — scoped SQL queries using runtime DB pool, snapshot materializer, and read-only simulation adapter calling `src/planning`.
- `src/questions/` — deterministic local fast-path parser, bounded Anthropic `claude-haiku-5-5` intent parser, allowlisted query dispatcher calling `src/inventory`/`src/planning`, and deterministic answer presenter.
- `src/components/` & `src/app/` — presentation and thin route handlers. **No raw SQL in components or pages; no business math inside React components.**

## 3. Security & Data Hygiene
- Every protected API route, Server Component data loader, and action calls `requireSession()` independently (never rely solely on `middleware.ts`).
- Derive `tenantId` exclusively from the verified session.
- Set `Cache-Control: private, no-store` on every protected API response.
- Validate all `POST`, query-string, and route-param inputs with `.strict()` Zod schemas.
- Parameterize all SQL (Drizzle bound params only). Never interpolate user input into `sql.raw` or template strings.
- Check `Origin` against allowed host on all `POST` handlers.
- Never log passwords, session cookies/tokens, API keys, `DATABASE_URL`, or raw user Ask prompts. Log opaque `requestId` on 5xx responses and never leak stack traces or DB error strings to clients.
- Use React default escaping for all retrieved data strings (never `dangerouslySetInnerHTML`).

## 4. Testing Rules
- Test **behavior through narrow public interfaces**, not private helper internals or brittle constant repetition.
- Hand-calculated numeric assertions for every formula edge case in `src/planning` (`zero demand`, `zero weekend retail`, `single lumpy retail PO in last 7d`, `day-30 exact boundary`, `zero balance not a deficit`, `partial receipt`, `unconfirmed overdue PO`, `MOQ + pack rounding`, `price-break tier`, `healthy hold`, `excess stop-buy`).
- Integration tests run against a **real PostgreSQL instance** (migrations + seed + least-privilege runtime role).

## 5. Merge Danger Classification
- **Two-way doors (low blast radius):** UI styling, copy, read-only component refactors, additional tests. Require green `typecheck + lint + unit tests` + screenshot if visual.
- **One-way / high-blast-radius doors:** SQL migrations, Postgres role grants, auth/session logic, seed economics, `src/contracts/*` changes. Require explicit orchestrator/human inspection and clean-DB rehearsal.
