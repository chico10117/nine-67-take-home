"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, Search, X } from "lucide-react";
import type { CategoryCode, InventoryListItemDto, InventoryListQuery, InventoryListResponseDto, PriorityReason, SnapshotSummaryDto } from "@/contracts";
import { describeError, getCategoryOptions, getInventoryList, type InventoryListParams, type SupplierOption } from "@/lib/data-source";
import {
  ACTION_LABELS,
  buildCsv,
  downloadCsv,
  formatCurrencyCents,
  formatDos,
  formatMonthDay,
  formatShortDate,
  formatUnits,
  REASON_LABELS,
} from "@/lib/format";
import { ActionPill, buttonClass, cx, ErrorBanner, inputClass, REASON_TONE, Skeleton } from "./ui";

type ReasonFilter = "all" | "actionable" | PriorityReason;

const SORTS: { value: string; label: string; sortBy: InventoryListQuery["sortBy"]; sortDir: "asc" | "desc" }[] = [
  { value: "priority", label: "Priority score", sortBy: "priority_score", sortDir: "desc" },
  { value: "deficit", label: "Earliest deficit", sortBy: "first_deficit_day", sortDir: "asc" },
  { value: "exposure", label: "30d exposure", sortBy: "exposure_30d", sortDir: "desc" },
  { value: "excess", label: "Excess at cost", sortBy: "excess_value", sortDir: "desc" },
  { value: "dos", label: "Lowest days of supply", sortBy: "days_of_supply", sortDir: "asc" },
  { value: "available", label: "Most available units", sortBy: "available_units", sortDir: "desc" },
  { value: "sku", label: "SKU A→Z", sortBy: "sku", sortDir: "asc" },
];

interface Filters {
  q: string;
  reason: ReasonFilter;
  category: CategoryCode | "";
  supplierCode: string;
  channel: "all" | "retail" | "dtc";
  sort: string;
  page: number;
  pageSize: number;
}

const DEFAULT_FILTERS: Filters = { q: "", reason: "all", category: "", supplierCode: "", channel: "all", sort: "priority", page: 1, pageSize: 25 };

function toParams(f: Filters, override: Partial<InventoryListParams> = {}): InventoryListParams {
  const sort = SORTS.find((s) => s.value === f.sort) ?? SORTS[0]!;
  return {
    ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.reason !== "all" && f.reason !== "actionable" ? { reason: f.reason } : {}),
    ...(f.reason === "actionable" ? { onlyActionable: true } : {}),
    ...(f.category ? { category: f.category } : {}),
    ...(f.supplierCode ? { supplierCode: f.supplierCode } : {}),
    channel: f.channel,
    sortBy: sort.sortBy,
    sortDir: sort.sortDir,
    page: f.page,
    pageSize: f.pageSize,
    ...override,
  };
}

export function InventoryTable({
  initial,
  snapshot,
  suppliers,
  onOpenSku,
  activeSku,
  selectedCategory = "",
  onCategoryChange,
}: {
  initial: InventoryListResponseDto;
  snapshot: SnapshotSummaryDto;
  suppliers: readonly SupplierOption[];
  onOpenSku: (sku: string) => void;
  activeSku: string | null;
  selectedCategory?: CategoryCode | "";
  onCategoryChange?: (cat: CategoryCode | "") => void;
}) {
  const [filters, setFilters] = useState<Filters>(() => ({ ...DEFAULT_FILTERS, category: selectedCategory }));
  const [query, setQuery] = useState("");
  const [data, setData] = useState<InventoryListResponseDto>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const categories = useMemo(() => getCategoryOptions(), []);
  const skipInitialFetch = useRef(true);

  // Debounce free-text search (~200ms) before hitting /api/inventory.
  useEffect(() => {
    const t = window.setTimeout(() => setFilters((f) => (f.q === query.trim() ? f : { ...f, q: query.trim(), page: 1 })), 200);
    return () => window.clearTimeout(t);
  }, [query]);

  useEffect(() => {
    // The server already rendered page 1 with default filters — don't refetch it on mount.
    if (skipInitialFetch.current) {
      skipInitialFetch.current = false;
      return;
    }
    let active = true;
    setLoading(true);
    getInventoryList(toParams(filters))
      .then((res) => {
        if (!active) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => active && setError(describeError(err, "Could not load inventory. Check your connection and retry.")))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [filters, attempt]);

  // Sync external category picks (e.g. clicking a category bar in MorningVisuals).
  useEffect(() => {
    setFilters((f) => (f.category === selectedCategory ? f : { ...f, category: selectedCategory, page: 1 }));
  }, [selectedCategory]);

  const update = (patch: Partial<Filters>) => {
    if ("category" in patch && patch.category !== undefined) onCategoryChange?.(patch.category);
    setFilters((f) => ({ ...f, page: 1, ...patch }));
  };
  const isFiltered = filters.q !== "" || filters.reason !== "all" || filters.category !== "" || filters.supplierCode !== "" || filters.channel !== "all";
  const clearAll = () => {
    setQuery("");
    onCategoryChange?.("");
    setFilters((f) => ({ ...DEFAULT_FILTERS, pageSize: f.pageSize, sort: f.sort }));
  };

  const reasonPills: { value: ReasonFilter; label: string; count: number }[] = [
    { value: "all", label: "All", count: snapshot.totalSkus },
    { value: "actionable", label: "Actionable", count: snapshot.actionableSkusCount },
    { value: "stockout_risk", label: "Stockout risk", count: snapshot.stockout30dCount },
    { value: "late_supplier", label: "Late supplier", count: snapshot.lateSupplierSkusCount },
    { value: "excess_stock", label: "Excess stock", count: snapshot.excessSkusCount },
    { value: "rop_trigger", label: "ROP trigger", count: snapshot.ropTriggerCount },
    { value: "healthy", label: "Healthy", count: snapshot.healthySkusCount },
  ];

  async function exportCsv() {
    setExporting(true);
    setExportError(null);
    try {
      const all = await getInventoryList(toParams(filters, { page: 1, pageSize: 200 }));
      const headers = ["Rank", "SKU", "Product", "Category", "Primary supplier", "Primary channel", "Priority score", "Primary reason", "Secondary flags", "Why today", "Available units", "Firm inbound units", "Uncertain overdue units", "Days of supply", "First deficit date", "30d contribution exposure (USD)", "Excess units", "Excess at standard cost (USD)", "Recommended action", "Recommended qty (units)", "Recommended supplier", "Mode", "Order cash (USD)", "Action deadline"];
      const rows = all.items.map((i, idx) => [
        idx + 1, i.sku, i.name, i.categoryLabel, i.primarySupplierCode, i.primaryChannel, i.priorityScoreRounded, REASON_LABELS[i.primaryReason], i.secondaryFlags.map((f) => REASON_LABELS[f]).join("; "), i.reasonSummary,
        i.availableUnits, i.firmInboundUnits, i.uncertainOverdueUnits, i.daysOfSupply === null ? "No forecast demand" : i.daysOfSupply, i.firstDeficitDate,
        i.exposure30dCents / 100, i.excessUnits, i.excessValueCents / 100, ACTION_LABELS[i.recommendedAction], i.recommendedQtyUnits, i.recommendedSupplierCode, i.recommendedMode, i.recommendedOrderCashCents / 100, i.actionDeadlineDate,
      ]);
      downloadCsv(`meridian-priority-${all.asOfDate}.csv`, buildCsv(headers, rows));
    } catch (err: unknown) {
      setExportError(describeError(err, "CSV export failed. Please retry."));
    } finally {
      setExporting(false);
    }
  }

  const start = data.totalMatching === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
  const end = Math.min(data.totalMatching, data.page * data.pageSize);

  return (
    <section aria-labelledby="priority-heading" className="overflow-hidden rounded-xl border border-hairline bg-card">
      <div className="border-b border-hairline px-4 pb-3 pt-4 lg:px-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="priority-heading" className="font-display text-[19px] font-semibold leading-tight">Priority &amp; full catalog</h2>
          <div className="tabular-nums flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-ink-3">
            <span>Exposure <strong className="text-critical">{formatCurrencyCents(data.filteredExposure30dCents, { compact: true })}</strong></span>
            <span>Excess <strong className="text-excess">{formatCurrencyCents(data.filteredExcessCashCents, { compact: true })}</strong></span>
          </div>
        </div>

        <div className="mt-3 flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1 lg:max-w-[360px]">
              <Search size={14} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" />
              <label htmlFor="inv-search" className="sr-only">Search SKUs</label>
              <input
                id="inv-search"
                type="search"
                value={query}
                maxLength={80}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${snapshot.totalSkus} SKUs`}
                className={cx(inputClass, "w-full pl-8")}
              />
            </div>
            <FilterSelect id="f-cat" label="Category" value={filters.category} onChange={(v) => update({ category: v as CategoryCode | "" })} options={[{ value: "", label: "All categories" }, ...categories.map((c) => ({ value: c.code, label: c.label }))]} />
            <FilterSelect id="f-sup" label="Supplier" value={filters.supplierCode} onChange={(v) => update({ supplierCode: v })} options={[{ value: "", label: "All suppliers" }, ...suppliers.map((s) => ({ value: s.code, label: `${s.code} · ${s.name}` }))]} />
            <FilterSelect id="f-ch" label="Channel" value={filters.channel} onChange={(v) => update({ channel: v === "retail" || v === "dtc" ? v : "all" })} options={[{ value: "all", label: "All channels" }, { value: "retail", label: "Retail" }, { value: "dtc", label: "DTC" }]} />
            <FilterSelect id="f-sort" label="Sort by" value={filters.sort} onChange={(v) => update({ sort: v })} options={SORTS.map((s) => ({ value: s.value, label: s.label }))} />
            <button type="button" onClick={exportCsv} disabled={exporting || data.totalMatching === 0} className={cx(buttonClass.secondary, "ml-auto")}>
              <Download size={14} aria-hidden /> {exporting ? "Exporting…" : "Export CSV"}
            </button>
          </div>

          <div role="group" aria-label="Filter by reason" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-0.5">
            {reasonPills.map((p) => {
              const selected = filters.reason === p.value;
              const tone = p.value !== "all" && p.value !== "actionable" ? REASON_TONE[p.value] : null;
              return (
                <button
                  key={p.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => update({ reason: p.value })}
                  className={cx(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors",
                    selected ? "border-ink bg-ink text-white" : "border-hairline bg-card text-ink-2 hover:border-ink-3/50 hover:text-ink",
                  )}
                >
                  {tone ? <span aria-hidden className={cx("h-1.5 w-1.5 rounded-full", selected ? "bg-white" : tone.dot)} /> : null}
                  {p.label}
                  <span className={cx("tabular-nums text-[11px]", selected ? "text-white/75" : "text-ink-3")}>{p.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {exportError ? (
        <div className="px-4 pt-3">
          <ErrorBanner message={exportError} onRetry={() => void exportCsv()} />
        </div>
      ) : null}
      {error ? (
        <div className="p-4">
          <ErrorBanner message={error} onRetry={() => setAttempt((a) => a + 1)} />
        </div>
      ) : loading ? (
        <TableRowsSkeleton rows={Math.min(8, Math.max(3, data.items.length))} />
      ) : data.totalMatching === 0 ? (
        <div className="flex flex-col items-center gap-2 px-4 py-14 text-center">
          <p className="font-display text-[17px] font-semibold">No SKUs match these filters</p>
          <p className="max-w-sm text-[13px] text-ink-3">Try a broader search or remove a filter.</p>
          <button type="button" onClick={clearAll} className={cx(buttonClass.secondary, "mt-2")}>
            <X size={14} aria-hidden /> Clear filters
          </button>
        </div>
      ) : (
        <div>
          <DesktopTable items={data.items} rankOffset={start - 1} onOpenSku={onOpenSku} activeSku={activeSku} />
          <MobileCards items={data.items} rankOffset={start - 1} onOpenSku={onOpenSku} />
        </div>
      )}

      <div className="tabular-nums flex flex-wrap items-center justify-between gap-3 border-t border-hairline px-4 py-2.5 text-[12px] text-ink-2 lg:px-5">
        <div className="flex flex-wrap items-center gap-3">
          <span aria-live="polite">
            <strong>{start}–{end}</strong> of <strong>{data.totalMatching}</strong>
            {isFiltered ? (
              <button type="button" onClick={clearAll} className="ml-2 text-brand underline underline-offset-2">Clear filters</button>
            ) : null}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="page-size" className="text-ink-3">Rows</label>
          <select id="page-size" value={filters.pageSize} onChange={(e) => update({ pageSize: Number(e.target.value) })} className={cx(inputClass, "h-7")}>
            {[10, 25, 50, 100].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
          <button type="button" className={cx(buttonClass.secondary, "h-7 px-2")} disabled={data.page <= 1} onClick={() => setFilters((f) => ({ ...f, page: f.page - 1 }))} aria-label="Previous page">
            <ChevronLeft size={14} aria-hidden />
          </button>
          <span className="text-ink-3">{data.page} / {data.totalPages}</span>
          <button type="button" className={cx(buttonClass.secondary, "h-7 px-2")} disabled={data.page >= data.totalPages} onClick={() => setFilters((f) => ({ ...f, page: f.page + 1 }))} aria-label="Next page">
            <ChevronRight size={14} aria-hidden />
          </button>
        </div>
      </div>
    </section>
  );
}

function FilterSelect({ id, label, value, onChange, options }: { id: string; label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  return (
    <div className="flex items-center">
      <label htmlFor={id} className="sr-only">{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={cx(inputClass, "max-w-[180px]", value && value !== "all" && value !== "priority" && "border-brand/50 text-brand")} title={label}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </div>
  );
}

function ImpactCell({ item, align = "right" }: { item: InventoryListItemDto; align?: "left" | "right" }) {
  const cls = align === "right" ? "text-right" : "text-left";
  if (item.exposure30dCents > 0) {
    return (
      <div className={cx(cls, "tabular-nums text-[15px] font-semibold text-critical")} title="30-day contribution exposure">
        {formatCurrencyCents(item.exposure30dCents, { compact: true })}
        <span className="sr-only"> exposure</span>
      </div>
    );
  }
  if (item.excessValueCents > 0) {
    return (
      <div className={cx(cls, "tabular-nums text-[15px] font-semibold text-excess")} title="Excess at standard cost">
        {formatCurrencyCents(item.excessValueCents, { compact: true })}
        <span className="sr-only"> excess</span>
      </div>
    );
  }
  return <div className={cx(cls, "text-[13px] text-ink-3")}>—</div>;
}

/** One crisp detail line under the action: qty · supplier, or what to do with whom. */
function actionDetail(item: InventoryListItemDto): string {
  switch (item.recommendedAction) {
    case "reorder":
      return `${formatUnits(item.recommendedQtyUnits)} u · ${item.recommendedSupplierCode}${item.recommendedMode === "expedite" ? " · expedite" : ""}`;
    case "confirm_or_expedite_po":
      return item.recommendedSupplierCode;
    case "stop_buying":
      return `${formatUnits(item.excessUnits)} u over`;
    default:
      // SPEC §2 / acceptance #6: healthy holds still show the preferred future source.
      return item.recommendedSupplierCode ? `Pref. ${item.recommendedSupplierCode}` : "";
  }
}

function ActionCell({ item }: { item: InventoryListItemDto }) {
  const detail = actionDetail(item);
  const tooltip = [
    item.recommendedOrderCashCents > 0 ? `${formatCurrencyCents(item.recommendedOrderCashCents)} order cash` : null,
    item.actionDeadlineDate ? `Deadline ${formatShortDate(item.actionDeadlineDate)}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <div className="space-y-1" title={tooltip || undefined}>
      <ActionPill action={item.recommendedAction} />
      {detail || item.actionDeadlineDate ? (
        <div className="tabular-nums text-[12px] text-ink-2">
          {detail}
          {item.actionDeadlineDate ? (
            <span className="text-ink-3">{detail ? " · " : ""}by <span className="font-medium text-ink">{formatMonthDay(item.actionDeadlineDate)}</span></span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function StockGauge({ item }: { item: InventoryListItemDto }) {
  const rop = item.reorderPointUnits;
  const avail = item.availableUnits;
  const inbound = item.firmInboundUnits;
  const position = avail + inbound;
  const isExcess = item.excessUnits > 0;
  const isUrgent = item.firstDeficitDay !== null && item.firstDeficitDay <= 30;
  const scale = rop > 0 ? Math.max(rop * 2.2, position, 1) : Math.max(position, 1);
  const availPct = Math.min(100, Math.round((avail / scale) * 100));
  const inboundPct = Math.min(100 - availPct, Math.round((inbound / scale) * 100));
  const ropPct = rop > 0 ? Math.min(96, Math.max(4, Math.round((rop / scale) * 100))) : null;

  const barTone = isUrgent
    ? "bg-critical"
    : item.primaryReason === "late_supplier"
      ? "bg-warning"
      : isExcess
        ? "bg-[#8c6223]"
        : item.primaryReason === "rop_trigger"
          ? "bg-rop"
          : "bg-healthy";

  return (
    <div className="ml-auto flex w-[88px] items-center" aria-hidden>
      <div className="relative h-[5px] w-full overflow-hidden rounded-full bg-subtle">
        {availPct > 0 ? (
          <div className={cx("absolute inset-y-0 left-0", barTone)} style={{ width: `${Math.max(3, availPct)}%` }} />
        ) : null}
        {inboundPct > 0 ? (
          <div
            className={cx("absolute inset-y-0 opacity-35", barTone)}
            style={{ left: `${availPct}%`, width: `${Math.max(2, inboundPct)}%` }}
          />
        ) : null}
        {ropPct !== null ? (
          <div
            className="absolute inset-y-0 w-[1.5px] bg-ink/75"
            style={{ left: `${ropPct}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

function stockTooltip(item: InventoryListItemDto): string {
  const rop = item.reorderPointUnits;
  const parts = [`${formatUnits(item.availableUnits)} available`];
  if (item.firmInboundUnits > 0) parts.push(`+${formatUnits(item.firmInboundUnits)} firm inbound`);
  if (item.uncertainOverdueUnits > 0) parts.push(`${formatUnits(item.uncertainOverdueUnits)} uncertain overdue`);
  parts.push(rop > 0 ? `ROP ${formatUnits(rop)} (${Math.round(((item.availableUnits + item.firmInboundUnits) / rop) * 100)}%)` : "idle SKU (ROP 0)");
  parts.push(`DOS ${formatDos(item.daysOfSupply)}`);
  return parts.join(" · ");
}

function StockCell({ item }: { item: InventoryListItemDto }) {
  const low = item.daysOfSupply !== null && item.daysOfSupply < 14;
  return (
    <div className="tabular-nums space-y-1.5 text-right" title={stockTooltip(item)}>
      <div className="flex items-baseline justify-end gap-2">
        <span className="text-[15px] font-semibold text-ink">{formatUnits(item.availableUnits)}</span>
        <span className={cx("text-[12px]", low ? "font-medium text-critical" : "text-ink-3")}>
          {item.daysOfSupply === null ? "—" : formatDos(item.daysOfSupply)}
        </span>
      </div>
      <StockGauge item={item} />
    </div>
  );
}

/** Short, scannable status headline. The full system sentence lives in the tooltip and the drawer. */
function whyHeadline(item: InventoryListItemDto): { text: string; tone: string } {
  if (item.firstDeficitDay !== null) return { text: `Stockout ${formatMonthDay(item.firstDeficitDate)} · day ${item.firstDeficitDay}`, tone: "text-critical" };
  if (item.oldestDaysLate > 0) return { text: `${item.oldestDaysLate}d late · ${formatUnits(item.lateUnits)} u`, tone: "text-warning" };
  if (item.excessUnits > 0) return { text: `${formatUnits(item.excessUnits)} u excess`, tone: "text-excess" };
  if (item.primaryReason === "rop_trigger") return { text: "Below reorder point", tone: "text-rop" };
  return { text: "On track", tone: "text-ink-3" };
}

function WhyCell({ item }: { item: InventoryListItemDto }) {
  const head = whyHeadline(item);
  const lateToo = item.firstDeficitDay !== null && item.oldestDaysLate > 0;
  return (
    <div title={item.reasonSummary}>
      <p className={cx("tabular-nums text-[13px] font-medium leading-snug", head.tone)}>{head.text}</p>
      {lateToo ? <p className="tabular-nums mt-0.5 text-[12px] text-warning">{item.oldestDaysLate}d late · {formatUnits(item.lateUnits)} u</p> : null}
      <span className="sr-only">{item.reasonSummary}</span>
    </div>
  );
}

function ReasonLabel({ item }: { item: InventoryListItemDto }) {
  const tone = REASON_TONE[item.primaryReason];
  const extra = item.secondaryFlags.map((f) => REASON_LABELS[f]).join(", ");
  return (
    <span className={cx("inline-flex items-center gap-1.5 text-[12px] font-medium", tone.text)} title={extra ? `Also: ${extra}` : undefined}>
      <span aria-hidden className={cx("h-1.5 w-1.5 rounded-full", tone.dot)} />
      {REASON_LABELS[item.primaryReason]}
      {item.secondaryFlags.length > 0 ? (
        <span className="text-ink-3">
          <span aria-hidden>+{item.secondaryFlags.length}</span>
          <span className="sr-only">, also {extra}</span>
        </span>
      ) : null}
    </span>
  );
}

function productMeta(item: InventoryListItemDto): string {
  const channel = item.primaryChannel === "dtc" ? "DTC" : item.primaryChannel === "retail" ? "Retail" : "Balanced";
  return `${item.categoryLabel} · ${item.primarySupplierCode} · ${channel}`;
}

function DesktopTable({ items, rankOffset, onOpenSku, activeSku }: { items: readonly InventoryListItemDto[]; rankOffset: number; onOpenSku: (sku: string) => void; activeSku: string | null }) {
  return (
    <div className="hidden md:block">
      <table className="w-full text-left">
        <caption className="sr-only">Priority-ranked SKUs. Select a product to open its detail drawer.</caption>
        <thead className="border-b border-hairline text-[11px] uppercase tracking-[0.06em] text-ink-3">
          <tr>
            <th scope="col" className="w-[140px] py-2.5 pl-5 pr-3 font-semibold">Priority</th>
            <th scope="col" className="py-2.5 pr-3 font-semibold">Product</th>
            <th scope="col" className="py-2.5 pr-3 font-semibold">Status</th>
            <th scope="col" className="w-[130px] py-2.5 pr-4 text-right font-semibold">Stock</th>
            <th scope="col" className="w-[100px] py-2.5 pr-4 text-right font-semibold">Impact</th>
            <th scope="col" className="w-[190px] py-2.5 pr-5 font-semibold">Action</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, idx) => (
            <tr
              key={item.sku}
              data-testid="priority-row"
              data-sku={item.sku}
              onClick={() => onOpenSku(item.sku)}
              className={cx("cursor-pointer border-b border-hairline align-top transition-colors last:border-b-0 hover:bg-subtle/70", activeSku === item.sku && "bg-brand-soft/60")}
            >
              <td className="py-4 pl-5 pr-3">
                <div className="flex items-baseline gap-2">
                  <span className="tabular-nums font-display text-[22px] font-semibold leading-none text-ink">{item.priorityScoreRounded}</span>
                  <span className="tabular-nums text-[11px] text-ink-3">#{rankOffset + idx + 1}</span>
                </div>
                <div className="mt-1.5"><ReasonLabel item={item} /></div>
              </td>
              <td className="py-4 pr-3">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSku(item.sku);
                  }}
                  className="text-left"
                  aria-label={`Open detail for ${item.sku} ${item.name}`}
                >
                  <span className="block text-[14px] font-medium leading-snug text-ink hover:text-brand hover:underline hover:underline-offset-2">{item.name}</span>
                  <span className="mt-0.5 block text-[12px] text-ink-3">
                    <span className="font-mono">{item.sku}</span> · {productMeta(item)}
                    {item.isPinnedScenario ? <span className="text-brand"> · Pinned</span> : null}
                  </span>
                </button>
              </td>
              <td className="py-4 pr-3"><WhyCell item={item} /></td>
              <td className="py-4 pr-4"><StockCell item={item} /></td>
              <td className="py-4 pr-4"><ImpactCell item={item} /></td>
              <td className="py-4 pr-5"><ActionCell item={item} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MobileCards({ items, rankOffset, onOpenSku }: { items: readonly InventoryListItemDto[]; rankOffset: number; onOpenSku: (sku: string) => void }) {
  return (
    <ul className="divide-y divide-hairline md:hidden">
      {items.map((item, idx) => (
        <li key={item.sku} data-testid="priority-row" data-sku={item.sku}>
          <button type="button" onClick={() => onOpenSku(item.sku)} className="block w-full px-4 py-4 text-left active:bg-subtle">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <span className="tabular-nums font-display text-[20px] font-semibold leading-none">{item.priorityScoreRounded}</span>
                  <ReasonLabel item={item} />
                  <span className="tabular-nums text-[11px] text-ink-3">#{rankOffset + idx + 1}</span>
                </div>
                <p className="mt-2 text-[14px] font-medium leading-snug">{item.name}</p>
                <p className="mt-0.5 text-[12px] text-ink-3"><span className="font-mono">{item.sku}</span> · {item.categoryLabel}{item.isPinnedScenario ? <span className="text-brand"> · Pinned</span> : null}</p>
              </div>
              <ImpactCell item={item} />
            </div>
            <div className="mt-2.5"><WhyCell item={item} /></div>
            <div className="mt-3 flex items-end justify-between gap-3">
              <ActionCell item={item} />
              <div className="w-[120px] shrink-0"><StockCell item={item} /></div>
            </div>
          </button>
        </li>
      ))}
    </ul>
  );
}

function TableRowsSkeleton({ rows }: { rows: number }) {
  return (
    <div aria-busy="true" aria-label="Loading SKUs" data-testid="inventory-loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="grid grid-cols-[60px_1fr_90px] gap-4 border-b border-hairline px-4 py-4 md:grid-cols-[80px_1fr_1fr_100px_100px_140px] md:px-5">
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="hidden h-8 md:block" />
          <Skeleton className="hidden h-8 md:block" />
          <Skeleton className="hidden h-8 md:block" />
        </div>
      ))}
    </div>
  );
}

export function InventoryTableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="overflow-hidden rounded-xl border border-hairline bg-card" aria-busy="true" aria-label="Loading priority table">
      <div className="space-y-3 border-b border-hairline p-4">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-5 w-64" />
        <div className="flex gap-2">
          <Skeleton className="h-8 w-72" />
          <Skeleton className="h-8 w-32" />
          <Skeleton className="h-8 w-32" />
        </div>
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="grid grid-cols-[80px_1fr_1fr_100px_100px_140px] gap-4 border-b border-hairline px-5 py-4">
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
        </div>
      ))}
    </div>
  );
}
