# ADR-002: Frozen Business Date and Channel-Aware Inventory Policy

**Date:** 2026-12-07 · **Status:** Accepted

## Decision
Freeze the synthetic snapshot at start-of-day **`2026-12-07`** (seed `67012026`, 365 historical days `2025-12-07`..`2026-12-06`). Separate `requested_units` (forecast input, uncensored demand) from `shipped_units` (revenue/COGS/stock depletion). Apply smoothed weekday seasonality (`alpha = 0.25`, clamped `[0.35, 2.50]`) and responsive weights (`50/30/20`) **only to DTC**; keep **Retail** at `s_weekday = 1.0` with flatter weights (`15/45/40`, or flat 56-day mean if `<8` active PO days). Gate daily trend `g` on minimum sample support (`>=10` units and `>=4` active days in both windows). Preserve both `original_promise_date` (OTD baseline) and `confirmed_eta_date` (credible arrival); keep overdue lines without a confirmed ETA visible as uncertain rather than credible stock.

## Rationale & Trade-Offs
Freezing `as_of` ensures every reviewer and Playwright/integration test sees the exact same morning cockpit. Treating lumpy wholesale POs identically to daily DTC orders causes weekend divide-by-zero bugs and phantom stockout alerts when a single monthly PO falls in the trailing 7 days. Using OTD strictly as a `<2%` cost tie-breaker (rather than multiplying a second cost penalty) avoids double-counting supplier unreliability already reflected in `sigma_L`. Trade-off: the synthetic DTC stream assumes visibility of recorded unmet requests; this assumption is explicitly disclosed in the UI and handover note.
