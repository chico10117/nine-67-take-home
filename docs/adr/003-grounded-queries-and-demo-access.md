# ADR-003: Grounded "Ask the Data" Assistant Contract and Least-Privilege Access

**Date:** 2026-12-07 · **Status:** Accepted (Amended for T9 Hybrid Tool-Using Assistant)

## Original Decision (v1)
Initially constrained **Ask the Data** to a discriminated Zod union of 7 allowlisted analytical intents classified by OpenAI `gpt-6-luna` (`store: false`, zero DB rows sent), fronted by a deterministic local rule parser and isolated under the restricted `meridian_app` role.

## Amendment (v2 — Hybrid Multi-Turn Grounded Assistant)
While the pure 7-intent classifier gave deterministic precision on canonical queries, live reviewer interaction showed it felt overly rigid on conversational orientation (*"who are you?"*), cash-constrained optimization (*"If I only have $50k this week, which reorders save the most margin?"*), multi-turn follow-ups, and ad-hoc historical questions (e.g., monthly Retail vs. DTC trends).

We evolved **Ask the Data** into a **hybrid streaming tool-using assistant** powered by **OpenAI `gpt-6.2-sol`** (`reasoning: { effort: "low" }`, `store: false`, explicit `input` array without `previous_response_id`, `max_output_tokens: 2,400`, max `5` tool calls/turn, SSE via `POST /api/ask/stream`, backward-compatible JSON via `POST /api/ask`):

1. **Zero-cost fast path preserved:** Turn-1 clickable sample pills (`mode: "sample_pill"`, empty history) stay on the instant deterministic `local_rule` engine (`~100ms`, `$0`). Offline deployments (`OPENAI_API_KEY=""`) and provider outages fall back cleanly to `local_rule` / `local_fallback`.
2. **10 canonical typed read-only tools first:** Planning math, stockout counts, exposure, excess, priority scores, recommendations, OTD `n/d`, what-if simulations, policy explanations, and budget allocation run deterministically in Postgres + `src/planning`.
3. **Defense-in-depth `meridian_ai_reader` role for ad-hoc SQL:** The 11th tool (`run_readonly_sql`, optional via `AI_READONLY_DATABASE_URL`) connects over a **separate PostgreSQL `LOGIN` role** with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`, zero membership in `meridian_app`, `SELECT` **only** on the 10 business analytics tables + `v_open_po_lines`, zero access to `users`, `tenants`, `rate_buckets`, `audit_logs`, `schema_migrations`, or `revoke_user_sessions`, and **strict per-tenant RLS** (`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`) bound inside `REPEATABLE READ READ ONLY` transactions with `3s` statement timeout, `500ms` lock timeout, single-`SELECT`/`WITH` static validation, and outer `LIMIT 50`. Every executed SQL query is printed verbatim in the UI reasoning trace.
4. **Thread memory & audit privacy:** Multi-turn history (last `16` messages) lives **strictly in browser React memory** (cleared on reload, `"New thread"`, or sign-out). `audit_logs` records only `intent`, `intentStatus`, `parserSource`, `matchCount`, `toolCount`, and `usedSql` — never raw prompts, history, or SQL text.

## Rationale, Trade-Offs & Enterprise Cloud Path
- **Trade-off:** Sending compact, non-PII tool-returned snapshot/PO rows (capped at 16 KB/tool) to OpenAI with `store: false` unlocks genuine multi-turn reasoning and natural prose while still guaranteeing every number is anchored to a read-only tool call and accompanied by raw verifiable evidence rows. Zero PII, auth tables, or secrets ever touch the model boundary.
- **Target customer-cloud mapping:** In a regulated enterprise deployment (e.g., Azure), `OPENAI_RESPONSES_URL` maps cleanly to a private **Azure OpenAI** endpoint inside the customer's VNet alongside **Azure Container Apps**, **Azure Database for PostgreSQL**, and **Azure Key Vault** *(target architecture — not deployed on Azure for this prototype)*.
