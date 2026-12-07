# ADR-003: Grounded "Ask the Data" Intent Contract and Least-Privilege Demo Access

**Date:** 2026-12-07 · **Status:** Accepted

## Decision
Constrain **Ask the Data** to a strict discriminated Zod union of allowlisted analytical intents (`stockouts`, `excess_cash`, `supplier_reliability`, `channel_performance`, `sku_comparison`, `reorder_explanation`, plus `delay_sensitivity` simulation) with allowlisted `category`, `supplierCode`, `channel`, and `groupBy` parameters. Use **Anthropic `claude-haiku-5-5`** server-side (`4s` timeout, `≤1,200` input / `220` output tokens, configurable via `ANTHROPIC_MODEL`) solely for intent classification, fronted by a deterministic local fast-path parser and fallback. Render all numbers deterministically from parameterized Postgres queries and `src/planning`. Isolate runtime DB access under a dedicated least-privilege Postgres role (`meridian_app`) separated from `MIGRATION_DATABASE_URL`, with `scrypt`-hashed credentials outside Git and signed `HttpOnly` sessions.

## Rationale & Trade-Offs
Preventing the LLM from generating SQL, reading raw database rows, or authoring numerical prose eliminates numerical hallucinations, SQL injection, and customer-data leakage to external model APIs — directly addressing enterprise security requirements. Trade-off: truly arbitrary off-schema questions receive a polite clarification and supported examples rather than free-form SQL execution. What-if simulations (standard vs. expedite, extra delay days) run read-only in memory so concurrent reviewers cannot mutate shared demo data.
