# GLOSSARY — Ubiquitous Domain Language

Every database column, TypeScript type, API field, unit test, and UI label must use these exact definitions and units.

| Term | Code Identifier | Unit / Type | Exact Definition |
|---|---|---|---|
| **Snapshot Date** (`as_of`) | `asOfDate` | `YYYY-MM-DD` (`date`) | Frozen business morning date (`2026-12-07`). Day `1` of all forecasts is `asOfDate`. Historical window covers the 365 complete days prior (`2025-12-07`..`2026-12-06`). |
| **Tenant** | `tenantId` | `string` (UUID) | Isolation key on every business table. Always derived from the authenticated session, never accepted from client requests. |
| **Channel** | `channel` | `"retail" \| "dtc"` | `retail` = wholesale orders placed by retail partners (lumpy POs, lower GM ~35%). `dtc` = direct-to-consumer orders on Meridian's own website (smooth daily baskets, higher GM ~60%). |
| **Requested Units** | `requestedUnits` | integer `>= 0` | Observed customer demand, including recorded unmet requests (uncensored demand). Input to forecasting. |
| **Shipped Units** | `shippedUnits` | integer `>= 0` | Fulfilled units (`shippedUnits <= requestedUnits`). Input to net sales, COGS, and inventory depletion. |
| **Net Sales** | `netRevenueCents` | integer cents | Actual invoiced revenue on `shippedUnits`, net of returns/discounts. |
| **Standard Cost** | `standardCostCents` | integer cents / unit | Accounting valuation cost per unit used for COGS, inventory valuation, and excess cash valuation. |
| **Variable Cost** | `variableCostCents` | integer cents | Channel-variable fulfillment, pick/pack, shipping, and payment/selling fees on `shippedUnits`. |
| **Unit Contribution Margin** | `unitContributionCents` | integer cents / unit | `avgNetPriceCents - standardCostCents - avgVariableCostPerUnitCents`. Used to express stockout exposure as a **potential EBITDA sensitivity** (assuming fixed costs constant). |
| **Opening On-Hand** | `onHandUnits` | integer `>= 0` | Physical saleable inventory at start of `asOfDate` (equals `2026-12-06` closing balance). |
| **Reserved Units** | `reservedUnits` | integer `>= 0` | Inventory already allocated to pre-existing open customer commitments (excluded from future forecasts). |
| **Available Stock (`A`)** | `availableUnits` | integer `>= 0` | `max(0, onHandUnits - reservedUnits)`. Starting point for `B(t)` and `DOS`. |
| **Firm Inbound** | `firmInboundUnits` | integer `>= 0` | Remaining open PO units (`ordered - received`) with either `originalPromiseDate >= asOfDate` or a non-null `confirmedEtaDate >= asOfDate`. |
| **Uncertain Overdue Inbound** | `uncertainOverdueUnits` | integer `>= 0` | Remaining open PO units with `originalPromiseDate < asOfDate` AND `confirmedEtaDate = null`. Kept visible, excluded from credible `B(t)` to avoid hiding real risk. |
| **Credible Inbound Date** | `effectiveEtaDate` | `YYYY-MM-DD \| null` | `confirmedEtaDate ?? (originalPromiseDate >= asOfDate ? originalPromiseDate : null)`. Receipts post **before** demand on that day. |
| **Original Promise Date** | `originalPromiseDate` | `YYYY-MM-DD` | Initial supplier-committed delivery date recorded when the PO was placed. Baseline for **late PO** and **OTD**. |
| **Confirmed ETA** | `confirmedEtaDate` | `YYYY-MM-DD \| null` | Updated delivery date explicitly confirmed by the supplier after placement. Never overwrites `originalPromiseDate`. |
| **Partial Receipt** | `receivedUnits` | integer `0..ordered` | Cumulative units received against a PO line across zero or more rows in `receipts`. Remaining = `orderedUnits - receivedUnits`. |
| **Inventory Position** | `inventoryPositionUnits` | integer `>= 0` | `availableUnits + firmInboundUnits`. Compared against `ROP` to detect pull triggers. |
| **Safety Stock (`SS(h)`)** | `safetyStockUnits` | integer `>= 0` | Buffer covering 95% cycle service (`z = 1.645`) over protection horizon `h` days accounting for demand residual variance `sigma_d` and lead-time std dev `sigma_L`. |
| **Reorder Point (`ROP`)** | `reorderPointUnits` | integer `>= 0` | Pull signal `ceil(D(ceil(L_primary)) + SS(ceil(L_primary)))`. |
| **Days of Supply (`DOS`)** | `daysOfSupply` | `number \| null` | `availableUnits / (D(28) / 28)`. `null` when `D(28) === 0` (rendered as `"No forecast demand"`). |
| **First Deficit Day (`d`)** | `firstDeficitDay` | integer `>= 1 \| null` | Smallest day index `t >= 1` where projected balance `B(t) < 0`. A zero closing balance (`B(t) === 0`) is **not** a deficit. |
| **30-Day Contribution Exposure** | `exposure30dCents` | integer cents `>= 0` | Expected unmet units over days `1..30` weighted by channel unit contribution margin. **Potential sensitivity, NOT guaranteed permanent loss** (especially for retail POs). |
| **Excess Stock** | `excessUnits` / `excessValueCents` | units / integer cents | `max(0, floor(A - D(H) - SS(h_p)))` where `H = max(90, ceil(L_primary) + 7)`. Valued at `standardCostCents`. Represents **cash tied up at cost** (never summed into contribution exposure). |
| **Late PO Line** | `isLate` | boolean | `originalPromiseDate < asOfDate && remainingUnits > 0`. |
| **Supplier OTD** | `otdRate` (`otdNumerator / otdDenominator`) | `0..1 \| null` | PO lines delivered **in full** on or before `originalPromiseDate` divided by all PO lines due in the trailing 180 days (open overdue lines count as misses). Always show `n/d`. |
| **MOQ** | `moqUnits` | integer `>= 1` | Minimum Order Quantity required by a supplier for a SKU. |
| **Pack Size** | `packSizeUnits` | integer `>= 1` | Carton/case rounding increment (`qty` must be an exact multiple of `packSizeUnits`). |
| **Order Cash Outlay** | `orderCashCents` | integer cents `>= 0` | Actual supplier bill: `tierUnitCostCents * orderQtyUnits + freightCents`. |
| **Priority Score** | `priorityScore` | `number` (`0..100`) | `100 * max(s, x, l, r)` per `SPEC.md` §4.3. Unrounded float used for deterministic sorting; displayed rounded to integer. |
| **Recommended Action** | `recommendedAction` | enum | `"reorder"` \| `"confirm_or_expedite_po"` \| `"hold"` \| `"stop_buying"`. |
