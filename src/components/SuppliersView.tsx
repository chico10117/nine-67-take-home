"use client";

import { Fragment, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download } from "lucide-react";
import type { SupplierSummaryDto, SuppliersResponseDto } from "@/contracts";
import { DATA_SOURCE_MODE } from "@/lib/data-source";
import { buildCsv, downloadCsv, formatCurrencyCents, formatDecimal, formatOtd, formatShortDate, formatUnits } from "@/lib/format";
import { PoTable } from "./SkuDetailContent";
import { buttonClass, cx, inputClass, Tag } from "./ui";

type SortKey = "overdue_exposure" | "otd_asc" | "late_lines";

function sortSuppliers(list: readonly SupplierSummaryDto[], key: SortKey): SupplierSummaryDto[] {
  return [...list].sort((a, b) => {
    if (key === "otd_asc") {
      const ar = a.otdRate ?? Number.POSITIVE_INFINITY;
      const br = b.otdRate ?? Number.POSITIVE_INFINITY;
      return ar - br || a.supplierCode.localeCompare(b.supplierCode);
    }
    if (key === "late_lines") return b.overduePoLinesCount - a.overduePoLinesCount || b.overdueUnits - a.overdueUnits || a.supplierCode.localeCompare(b.supplierCode);
    return b.overdueExposure30dCents - a.overdueExposure30dCents || b.overduePoLinesCount - a.overduePoLinesCount || a.supplierCode.localeCompare(b.supplierCode);
  });
}

export function SuppliersView({ data }: { data: SuppliersResponseDto }) {
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const [sort, setSort] = useState<SortKey>("overdue_exposure");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const rows = useMemo(() => sortSuppliers(onlyOverdue ? data.suppliers.filter((s) => s.overduePoLinesCount > 0) : data.suppliers, sort), [data.suppliers, onlyOverdue, sort]);
  const totalExposure = data.suppliers.reduce((s, x) => s + x.overdueExposure30dCents, 0);

  function exportCsv() {
    const headers = ["Rank", "Supplier", "Name", "Country", "Payment terms", "Active SKUs", "Primary SKUs", "OTD %", "OTD numerator", "OTD denominator", "Avg lead days (actual)", "Lead time std dev", "Avg delay when late (days)", "Open lines", "Overdue lines", "Unconfirmed overdue lines", "Overdue units", "Overdue 30d exposure (USD)", "Open order value (USD)"];
    const body = rows.map((s, i) => [
      i + 1, s.supplierCode, s.name, s.country, s.paymentTerms, s.activeSkusCount, s.primarySkusCount, s.otdRate === null ? null : Math.round(s.otdRate * 1000) / 10, s.otdNumerator, s.otdDenominator,
      s.avgLeadDaysActual, s.leadTimeStdDaysActual, s.avgDelayWhenLateDays, s.openPoLinesCount, s.overduePoLinesCount, s.uncertainOverdueLinesCount, s.overdueUnits, s.overdueExposure30dCents / 100, s.openOrderValueCents / 100,
    ]);
    downloadCsv(`meridian-suppliers-${data.asOfDate}.csv`, buildCsv(headers, body));
  }

  return (
    <div className="space-y-5">
      <header>
        <p className="eyebrow tabular-nums">Supplier reliability · Morning of {formatShortDate(data.asOfDate)} · OTD over trailing 180 days</p>
        <h1 className="font-display mt-1 text-[30px] font-semibold leading-[1.1] md:text-[34px]">Suppliers</h1>
        <div className="rule-double mt-3" />
      </header>

      <dl className="grid grid-cols-2 overflow-hidden rounded-[3px] border border-hairline bg-card lg:grid-cols-4 [&>div]:border-hairline max-lg:[&>div:nth-child(even)]:border-l max-lg:[&>div:nth-child(n+3)]:border-t lg:[&>div+div]:border-l">
        <Kpi label="Total suppliers" value={String(data.totalSuppliers)} sub="approved sources" />
        <Kpi label="With overdue POs" value={String(data.suppliersWithOverdue)} sub="past original promise" tone="warning" />
        <Kpi label="Open overdue lines" value={String(data.totalOverdueLines)} sub="remaining units > 0" tone="warning" />
        <Kpi label="Overdue 30d exposure" value={formatCurrencyCents(totalExposure, { compact: true })} sub="potential contribution sensitivity" tone="critical" />
      </dl>

      <section aria-labelledby="sup-table" className="rounded-[3px] border border-hairline bg-card">
        <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-3 lg:px-5">
          <h2 id="sup-table" className="font-display mr-auto text-[18px] font-semibold">Ranked suppliers</h2>
          <div role="group" aria-label="Supplier filter" className="inline-flex rounded-[3px] border border-hairline bg-subtle p-0.5">
            {[{ v: false, l: "All suppliers" }, { v: true, l: "Overdue only" }].map((o) => (
              <button key={o.l} type="button" aria-pressed={onlyOverdue === o.v} onClick={() => setOnlyOverdue(o.v)} className={cx("rounded-[2px] px-2.5 py-1 text-[12px] font-medium", onlyOverdue === o.v ? "bg-card text-ink shadow-[0_0_0_1px_var(--border-hairline)]" : "text-ink-3 hover:text-ink")}>
                {o.l}
              </button>
            ))}
          </div>
          <label htmlFor="sup-sort" className="sr-only">Sort suppliers</label>
          <select id="sup-sort" value={sort} onChange={(e) => setSort(e.target.value === "otd_asc" || e.target.value === "late_lines" ? e.target.value : "overdue_exposure")} className={inputClass}>
            <option value="overdue_exposure">Overdue exposure</option>
            <option value="otd_asc">Lowest OTD</option>
            <option value="late_lines">Most late lines</option>
          </select>
          <button type="button" onClick={exportCsv} disabled={rows.length === 0} className={buttonClass.secondary}>
            <Download size={14} aria-hidden /> Export CSV
          </button>
        </div>

        {rows.length === 0 ? (
          <p className="px-4 py-10 text-center text-[13px] text-ink-3">No suppliers have overdue purchase orders this morning.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="tabular-nums w-full min-w-[1080px] text-[12.5px]">
              <caption className="sr-only">Suppliers ranked by overdue exposure, OTD and late lines</caption>
              <thead className="border-b border-ink/80 text-[10.5px] uppercase tracking-[0.05em] text-ink-3">
                <tr>
                  <th scope="col" className="py-2 pl-4 pr-2 text-left font-semibold lg:pl-5">Supplier</th>
                  <th scope="col" className="px-2 py-2 text-left font-semibold">Country · terms</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">SKUs (primary)</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">OTD (n/d)</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">Lead time actual</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">Avg delay when late</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">Open / overdue / unconf.</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">Overdue units</th>
                  <th scope="col" className="px-2 py-2 text-right font-semibold">Overdue 30d exposure</th>
                  <th scope="col" className="py-2 pl-2 pr-4 text-right font-semibold lg:pr-5">Open order value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => {
                  const isOpen = expanded[s.supplierCode] ?? false;
                  const otdTone = s.otdRate === null ? "text-ink-3" : s.otdRate < 0.8 ? "text-critical" : s.otdRate < 0.9 ? "text-warning" : "text-healthy";
                  return (
                    <Fragment key={s.supplierCode}>
                      <tr className="border-b border-hairline align-top">
                        <td className="py-2.5 pl-4 pr-2 lg:pl-5">
                          <button
                            type="button"
                            onClick={() => setExpanded((e) => ({ ...e, [s.supplierCode]: !isOpen }))}
                            disabled={s.overdueLines.length === 0}
                            aria-expanded={s.overdueLines.length > 0 ? isOpen : undefined}
                            className="flex items-start gap-1 text-left disabled:cursor-default"
                          >
                            {s.overdueLines.length > 0 ? isOpen ? <ChevronDown size={14} aria-hidden className="mt-0.5 text-ink-2" /> : <ChevronRight size={14} aria-hidden className="mt-0.5 text-ink-2" /> : <span className="inline-block w-[14px]" />}
                            <span>
                              <span className="block font-mono text-[11.5px] font-semibold text-ink-2">{s.supplierCode}</span>
                              <span className="block font-medium text-ink">{s.name}</span>
                            </span>
                          </button>
                        </td>
                        <td className="px-2 py-2.5 text-ink-2">{s.country}<span className="block text-[11px] text-ink-3">{s.paymentTerms}</span></td>
                        <td className="px-2 py-2.5 text-right">{s.activeSkusCount} <span className="text-ink-3">({s.primarySkusCount})</span></td>
                        <td className={cx("px-2 py-2.5 text-right font-semibold", otdTone)}>{formatOtd(s.otdRate, s.otdNumerator, s.otdDenominator)}</td>
                        <td className="px-2 py-2.5 text-right">{s.avgLeadDaysActual === null ? "—" : `${formatDecimal(s.avgLeadDaysActual)} d`}<span className="block text-[11px] text-ink-3">{s.leadTimeStdDaysActual === null ? "σ n/a" : `σ ${formatDecimal(s.leadTimeStdDaysActual)} d`}</span></td>
                        <td className="px-2 py-2.5 text-right">{formatDecimal(s.avgDelayWhenLateDays)} d</td>
                        <td className="px-2 py-2.5 text-right">
                          {s.openPoLinesCount} / <span className={s.overduePoLinesCount > 0 ? "font-semibold text-warning" : undefined}>{s.overduePoLinesCount}</span> / <span className={s.uncertainOverdueLinesCount > 0 ? "font-semibold text-critical" : undefined}>{s.uncertainOverdueLinesCount}</span>
                        </td>
                        <td className="px-2 py-2.5 text-right">{formatUnits(s.overdueUnits)}</td>
                        <td className={cx("px-2 py-2.5 text-right font-semibold", s.overdueExposure30dCents > 0 ? "text-critical" : "text-ink-3")}>{formatCurrencyCents(s.overdueExposure30dCents)}</td>
                        <td className="py-2.5 pl-2 pr-4 text-right lg:pr-5">{formatCurrencyCents(s.openOrderValueCents)}</td>
                      </tr>
                      {isOpen ? (
                        <tr className="border-b border-hairline bg-subtle/50">
                          <td colSpan={10} className="px-4 py-3 lg:px-8">
                            <p className="eyebrow mb-2">Overdue PO lines · original promise vs confirmed ETA</p>
                            <PoTable lines={s.overdueLines} showSku />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3 border-t border-hairline px-4 py-2.5 text-[11.5px] text-ink-3 lg:px-5">
          <span>OTD always shows its sample (n/d). Open overdue lines count as misses. Confirmed ETAs never overwrite the original promise.</span>
          {DATA_SOURCE_MODE === "fixture" ? <Tag>Fixture data · {data.suppliers.length} suppliers</Tag> : null}
        </div>
      </section>
    </div>
  );
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: "warning" | "critical" }) {
  return (
    <div className="px-4 py-3.5 lg:px-5">
      <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink-3">{label}</dt>
      <dd className={cx("tabular-nums font-display mt-1 text-[28px] font-semibold leading-none", tone === "critical" ? "text-critical" : tone === "warning" ? "text-warning" : "text-ink")}>{value}</dd>
      <dd className="mt-1.5 text-[11.5px] text-ink-3">{sub}</dd>
    </div>
  );
}
