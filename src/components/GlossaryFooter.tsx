"use client";

import { useState } from "react";
import { BookOpen, ChevronDown, ChevronRight } from "lucide-react";

interface GlossaryEntry {
  readonly term: string;
  readonly full: string;
  readonly meaning: string;
}

const GLOSSARY_ENTRIES: readonly GlossaryEntry[] = (
  [
    {
      term: "30d Exposure",
      full: "30-Day Contribution Exposure",
      meaning: "Estimated contribution profit at risk if projected shortages go unfilled over the next 30 days. Kept separate from Excess Cash.",
    },
    {
      term: "B(t)",
      full: "Projected Daily Balance",
      meaning: "Simulated day-by-day stock level over the next 90 days (receipts post before demand; zero is not a deficit).",
    },
    {
      term: "Cancellable Inbound",
      full: "Open POs Still Cancellable",
      meaning: "Units on open purchase orders for excess items that can still be cancelled, valued separately at PO unit cost.",
    },
    {
      term: "COGS",
      full: "Cost of Goods Sold",
      meaning: "Standard unit product cost of shipped goods, excluding variable shipping and fulfillment expenses.",
    },
    {
      term: "DOH",
      full: "Days on Hand",
      meaning: "Portfolio-wide average days of inventory held across all products (at standard cost).",
    },
    {
      term: "DOS",
      full: "Days of Supply",
      meaning: "How many days a product's current stock will last at its forecasted daily demand rate.",
    },
    {
      term: "DTC",
      full: "Direct-to-Consumer",
      meaning: "Orders sold directly on Meridian's own website (typically higher margin than wholesale).",
    },
    {
      term: "EBITDA",
      full: "Operating Earnings Proxy",
      meaning: "Earnings before interest, taxes, depreciation, and amortization. Unfilled demand reduces contribution margin directly.",
    },
    {
      term: "ETA",
      full: "Estimated Time of Arrival",
      meaning: "Date a supplier confirms an open shipment will land. Unconfirmed overdue POs are excluded from projections.",
    },
    {
      term: "Excess Cash",
      full: "Excess Working Capital",
      meaning: "Cash already spent on stock above the 90-day+ policy threshold (at standard cost). Never added to 30d Exposure — different kinds of money.",
    },
    {
      term: "GM",
      full: "Gross Margin",
      meaning: "Percentage of net sales remaining after subtracting standard product cost: (net sales − COGS) ÷ net sales.",
    },
    {
      term: "Lead Time",
      full: "Replenishment Lead Time",
      meaning: "Calendar days from placing a PO until the shipment arrives and is ready to sell (standard or expedite).",
    },
    {
      term: "MOQ",
      full: "Minimum Order Quantity",
      meaning: "Smallest batch size a supplier lets you order in a single purchase order.",
    },
    {
      term: "OTD (n/d)",
      full: "On-Time Delivery",
      meaning: "Trailing 180-day share of PO lines delivered in full by their original promise date (n on time out of d due; open late lines count as misses).",
    },
    {
      term: "Pack Size",
      full: "Order Case Pack Multiple",
      meaning: "Required unit increment from a supplier (reorder quantities round up to the nearest full case pack).",
    },
    {
      term: "Pinned",
      full: "Pinned Scenario SKU",
      meaning: "Representative SKU illustrating a key planning case (imminent stockout, lumpy retail PO, partial receipt, excess stock, or MOQ trade-off).",
    },
    {
      term: "PO",
      full: "Purchase Order",
      meaning: "A formal order placed with a supplier for incoming inventory.",
    },
    {
      term: "Retail",
      full: "Wholesale Channel",
      meaning: "Orders fulfilled through retail partners — usually larger, less frequent purchase orders.",
    },
    {
      term: "RLS",
      full: "Row-Level Security",
      meaning: "PostgreSQL policy enforcing that ad-hoc assistant SQL can only read rows belonging to your signed-in workspace.",
    },
    {
      term: "ROP",
      full: "Reorder Point",
      meaning: "Stock level that triggers a new order so replenishment arrives before running out (lead-time demand + safety stock).",
    },
    {
      term: "Safety Stock",
      full: "Buffer Inventory",
      meaning: "Extra units held to absorb unexpected demand swings or supplier delays (95% cycle-service target).",
    },
    {
      term: "SKU",
      full: "Stock Keeping Unit",
      meaning: "Unique code identifying a single product (e.g. SKU-DTC-HERO).",
    },
    {
      term: "SUP",
      full: "Supplier Code",
      meaning: "Short ID for one of the 15 approved vendors (e.g. SUP-02).",
    },
    {
      term: "Turns",
      full: "Annual Inventory Turns",
      meaning: "How many times average inventory sells through in a year (trailing COGS ÷ average daily inventory).",
    },
  ] satisfies GlossaryEntry[]
).sort((a, b) => a.term.localeCompare(b.term, "en", { sensitivity: "base", numeric: true }));

/**
 * Collapsible plain-English glossary mounted in the global footer.
 * Collapsed by default so the workspace stays calm and uncluttered.
 */
export function GlossaryFooter() {
  const [open, setOpen] = useState(false);

  return (
    <footer className="mt-auto border-t border-hairline bg-canvas/80">
      <div className="mx-auto max-w-[1440px] px-4 py-3 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            aria-controls="meridian-glossary"
            className="inline-flex items-center gap-2 rounded-[3px] py-1 text-left text-[12px] font-medium text-ink-2 transition-colors hover:text-ink"
          >
            {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <BookOpen size={13} aria-hidden className="text-ink-3" />
            <span>Glossary &amp; acronyms</span>
            {!open ? (
              <span className="hidden font-normal text-ink-3 sm:inline">
                · SKU, SUP, DTC, PO, DOS, ROP, MOQ, OTD…
              </span>
            ) : null}
          </button>
          <span className="text-[11px] text-ink-3">Meridian Home Goods</span>
        </div>

        {open ? (
          <dl
            id="meridian-glossary"
            className="mt-3 grid grid-cols-1 gap-px overflow-hidden rounded-[3px] border border-hairline bg-hairline sm:grid-cols-2 lg:grid-cols-3"
          >
            {GLOSSARY_ENTRIES.map((entry) => (
              <div key={entry.term} className="bg-card px-3.5 py-2.5">
                <dt className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-mono text-[11.5px] font-semibold text-brand">{entry.term}</span>
                  <span className="text-[11px] font-medium text-ink">{entry.full}</span>
                </dt>
                <dd className="mt-0.5 text-[11.5px] leading-snug text-ink-2">{entry.meaning}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </footer>
  );
}
