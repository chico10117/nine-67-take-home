/**
 * Thin data adapter for the UI.
 *
 * T3: every method resolves against `src/contracts/fixtures.ts` (client-side filter / sort /
 * paginate + deterministic fixture responses). T7 swaps each body for a `fetch("/api/...")`
 * call validated with the matching Zod schema — the signatures below are the stable seam.
 *
 * No business formulas live here: fixture mocks only re-arrange already-computed fixture facts.
 */
import {
  CATEGORY_META,
  DEFAULT_AS_OF_DATE,
  POLICY_VERSION,
  SAMPLE_ASK_QUESTIONS,
  type AskResponseDto,
  type DailyBalancePointDto,
  type InventoryListItemDto,
  type InventoryListQuery,
  type InventoryListResponseDto,
  type LoginRequest,
  type OpenPoLineDto,
  type SessionUserDto,
  type SimulateRequest,
  type SimulateResponseDto,
  type SkuDetailDto,
  type SnapshotSummaryDto,
  type SuppliersResponseDto,
  LoginRequestSchema,
} from "@/contracts";
import {
  FIXTURE_ASK_RESPONSE,
  FIXTURE_INVENTORY_ITEMS,
  FIXTURE_SKU_DETAIL,
  FIXTURE_SNAPSHOT_SUMMARY,
  FIXTURE_SUPPLIERS,
} from "@/contracts/fixtures";
import { addDaysIso, formatCurrencyCents, formatMonthDay, formatShortDate, formatUnits } from "./format";

export const DATA_SOURCE_MODE = "fixture" as const;

export type InventoryListParams = Partial<InventoryListQuery>;

export type LoginResult = { ok: true; user: SessionUserDto } | { ok: false; message: string; fieldErrors?: Partial<Record<"email" | "password", string>> };

const FIXTURE_LATENCY_MS = 120;

function settle<T>(value: T, latency = FIXTURE_LATENCY_MS): Promise<T> {
  if (typeof window === "undefined") return Promise.resolve(value);
  return new Promise((resolve) => window.setTimeout(() => resolve(value), latency));
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

// ─────────────────────────────── Snapshot ───────────────────────────────

export function getSnapshotSummary(): Promise<SnapshotSummaryDto> {
  return settle(clone(FIXTURE_SNAPSHOT_SUMMARY), 0);
}

// ─────────────────────────────── Inventory list ───────────────────────────────

function matchesChannel(item: InventoryListItemDto, channel: InventoryListQuery["channel"]): boolean {
  if (channel === "all") return true;
  return item.primaryChannel === channel || item.primaryChannel === "balanced";
}

function compareItems(a: InventoryListItemDto, b: InventoryListItemDto, sortBy: InventoryListQuery["sortBy"], dir: 1 | -1): number {
  const nullsLast = (x: number | null, y: number | null, direction: 1 | -1 = dir): number => {
    if (x === null && y === null) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (x - y) * direction;
  };
  switch (sortBy) {
    case "priority_score": {
      const primary = (a.priorityScore - b.priorityScore) * dir;
      if (primary !== 0) return primary;
      const deficit = nullsLast(a.firstDeficitDay, b.firstDeficitDay, 1); // d ASC NULLS LAST
      return deficit !== 0 ? deficit : a.sku.localeCompare(b.sku);
    }
    case "first_deficit_day":
      return nullsLast(a.firstDeficitDay, b.firstDeficitDay) || a.sku.localeCompare(b.sku);
    case "exposure_30d":
      return (a.exposure30dCents - b.exposure30dCents) * dir || a.sku.localeCompare(b.sku);
    case "excess_value":
      return (a.excessValueCents - b.excessValueCents) * dir || a.sku.localeCompare(b.sku);
    case "days_of_supply":
      return nullsLast(a.daysOfSupply, b.daysOfSupply) || a.sku.localeCompare(b.sku);
    case "available_units":
      return (a.availableUnits - b.availableUnits) * dir || a.sku.localeCompare(b.sku);
    case "sku":
      return a.sku.localeCompare(b.sku) * dir;
  }
}

export function getInventoryList(params: InventoryListParams = {}): Promise<InventoryListResponseDto> {
  const channel = params.channel ?? "all";
  const sortBy = params.sortBy ?? "priority_score";
  const dir: 1 | -1 = (params.sortDir ?? "desc") === "asc" ? 1 : -1;
  const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 25));
  const q = (params.q ?? "").trim().toLowerCase();

  const filtered = FIXTURE_INVENTORY_ITEMS.filter((item) => {
    if (q) {
      const haystack = `${item.sku} ${item.name} ${item.primarySupplierCode} ${item.primarySupplierName} ${item.categoryLabel}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    if (params.reason) {
      const hit = item.primaryReason === params.reason || (params.reason !== "healthy" && item.secondaryFlags.includes(params.reason));
      if (!hit) return false;
    }
    if (params.onlyActionable && item.primaryReason === "healthy") return false;
    if (params.action && item.recommendedAction !== params.action) return false;
    if (params.category && item.category !== params.category) return false;
    if (params.supplierCode && item.primarySupplierCode !== params.supplierCode && item.recommendedSupplierCode !== params.supplierCode) return false;
    return matchesChannel(item, channel);
  }).sort((a, b) => compareItems(a, b, sortBy, dir));

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(totalPages, Math.max(1, params.page ?? 1));
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);

  return settle({
    snapshotId: FIXTURE_SNAPSHOT_SUMMARY.snapshotId,
    asOfDate: DEFAULT_AS_OF_DATE,
    page,
    pageSize,
    totalMatching: filtered.length,
    totalPages,
    filteredExposure30dCents: filtered.reduce((s, i) => s + i.exposure30dCents, 0),
    filteredExcessCashCents: filtered.reduce((s, i) => s + i.excessValueCents, 0),
    items: clone(items),
  });
}

/** Filter-option metadata for toolbar dropdowns. */
export function getFilterOptions(): {
  categories: { code: keyof typeof CATEGORY_META; label: string }[];
  suppliers: { code: string; name: string }[];
} {
  const suppliers = new Map<string, string>();
  for (const item of FIXTURE_INVENTORY_ITEMS) {
    suppliers.set(item.primarySupplierCode, item.primarySupplierName);
    suppliers.set(item.recommendedSupplierCode, item.recommendedSupplierName);
  }
  for (const s of FIXTURE_SUPPLIERS.suppliers) suppliers.set(s.supplierCode, s.name);
  return {
    categories: (Object.keys(CATEGORY_META) as (keyof typeof CATEGORY_META)[]).map((code) => ({ code, label: CATEGORY_META[code].label })),
    suppliers: [...suppliers.entries()].map(([code, name]) => ({ code, name })).sort((a, b) => a.code.localeCompare(b.code)),
  };
}

// ─────────────────────────────── SKU detail ───────────────────────────────

const FIXTURE_HORIZON_DAYS = 30;

/** Fixture-only: spreads already-computed 30d forecast evenly across days to draw a plausible B(t). */
function buildFixtureBalance(item: InventoryListItemDto, poLines: readonly OpenPoLineDto[]): DailyBalancePointDto[] {
  const daily = item.forecast30dUnits / FIXTURE_HORIZON_DAYS;
  const retailDaily = (daily * item.retailSharePct) / 100;
  let balance = item.availableUnits;
  const points: DailyBalancePointDto[] = [];
  for (let dayIndex = 1; dayIndex <= FIXTURE_HORIZON_DAYS; dayIndex += 1) {
    const date = addDaysIso(DEFAULT_AS_OF_DATE, dayIndex - 1);
    const arriving = poLines.filter((po) => !po.isUncertainOverdue && po.effectiveEtaDate === date);
    const receipt = arriving.reduce((s, po) => s + po.remainingUnits, 0);
    const opening = balance;
    balance = opening + receipt - daily;
    points.push({
      dayIndex,
      date,
      openingUnits: Math.round(opening * 10) / 10,
      credibleReceiptUnits: receipt,
      retailForecastUnits: Math.round(retailDaily * 10) / 10,
      dtcForecastUnits: Math.round((daily - retailDaily) * 10) / 10,
      totalForecastUnits: Math.round(daily * 10) / 10,
      closingUnits: Math.round(balance * 10) / 10,
      safetyStockUnits: item.safetyStockUnits,
      isDeficit: balance < 0,
      poNumbersArriving: arriving.map((po) => po.poNumber),
    });
  }
  return points;
}

function buildFallbackDetail(item: InventoryListItemDto): SkuDetailDto {
  const poLines = FIXTURE_SUPPLIERS.suppliers.flatMap((s) => s.overdueLines).filter((po) => po.sku === item.sku);
  const retailForecast = Math.round((item.forecast30dUnits * item.retailSharePct) / 100);
  const leadDays = 21;
  const arrivalDate = addDaysIso(DEFAULT_AS_OF_DATE, leadDays);
  const actionLine: Record<InventoryListItemDto["recommendedAction"], string> = {
    reorder: `Order ${formatUnits(item.recommendedQtyUnits)} units from ${item.recommendedSupplierName} (${item.recommendedMode}).`,
    confirm_or_expedite_po: `Confirm or expedite open PO with ${item.recommendedSupplierName}; replacement PO is conditional.`,
    hold: `Hold — no order today. Preferred future source: ${item.recommendedSupplierName}.`,
    stop_buying: `Stop buying — ${formatUnits(item.excessUnits)} excess units (${formatCurrencyCents(item.excessValueCents, { compact: true })} at standard cost).`,
  };
  return {
    snapshotId: FIXTURE_SNAPSHOT_SUMMARY.snapshotId,
    asOfDate: DEFAULT_AS_OF_DATE,
    policyVersion: POLICY_VERSION,
    summary: clone(item),
    description: `${item.name}. ${item.categoryLabel} assortment item sourced primarily from ${item.primarySupplierName}.`,
    annualNetSalesCents: 0,
    annualShippedUnits: 0,
    comparisonHorizonDays: leadDays + 7,
    excessHorizonDays: 90,
    cancellableInboundUnits: item.primaryReason === "excess_stock" ? item.firmInboundUnits : 0,
    cancellableInboundValueCents: item.primaryReason === "excess_stock" ? item.firmInboundUnits * item.standardCostCents : 0,
    pooledResidualStdUnits: 0,
    inventoryPositionUnits: item.availableUnits + item.firmInboundUnits,
    recommendationHeadline: actionLine[item.recommendedAction],
    recommendationRationale: [item.reasonSummary, "Fixture-mode detail: full rationale, demand history and supplier matrix are served by /api/inventory/[sku] in T7."],
    policyAssumptions: FIXTURE_SKU_DETAIL.policyAssumptions,
    scoreBreakdown: {
      stockoutComponent: item.primaryReason === "stockout_risk" ? item.priorityScore : item.secondaryFlags.includes("stockout_risk") ? Math.round(item.priorityScore * 0.6) : 0,
      excessComponent: item.primaryReason === "excess_stock" ? item.priorityScore : 0,
      lateSupplierComponent: item.primaryReason === "late_supplier" ? item.priorityScore : 0,
      ropComponent: item.primaryReason === "rop_trigger" || item.secondaryFlags.includes("rop_trigger") ? 25 : 0,
      winningReason: item.primaryReason,
    },
    channelForecasts: [
      {
        channel: "retail",
        trailing28dRawDailyUnits: (item.trailing28dDailyUnits * item.retailSharePct) / 100,
        weightedBaseVelocity: retailForecast / 30,
        velocityMethod: "retail_15_45_40",
        seasonalityApplied: false,
        dailyTrendRate: 0,
        trendApplied: false,
        trendSkipReason: "Fixture mode — trend support not evaluated",
        forecast30dUnits: retailForecast,
        avgNetPriceCents: 0,
        avgVariableCostCents: 0,
        unitContributionCents: 0,
      },
      {
        channel: "dtc",
        trailing28dRawDailyUnits: (item.trailing28dDailyUnits * (100 - item.retailSharePct)) / 100,
        weightedBaseVelocity: (item.forecast30dUnits - retailForecast) / 30,
        velocityMethod: "dtc_50_30_20",
        seasonalityApplied: true,
        dailyTrendRate: 0,
        trendApplied: false,
        trendSkipReason: "Fixture mode — trend support not evaluated",
        forecast30dUnits: item.forecast30dUnits - retailForecast,
        avgNetPriceCents: 0,
        avgVariableCostCents: 0,
        unitContributionCents: 0,
      },
    ],
    openPoLines: clone(poLines),
    supplierOptions: [
      {
        optionId: `${item.recommendedSupplierCode}:${item.recommendedMode}:${item.recommendedQtyUnits > 0 ? "base" : "hold_reference"}`,
        supplierCode: item.recommendedSupplierCode,
        supplierName: item.recommendedSupplierName,
        isPrimary: item.recommendedSupplierCode === item.primarySupplierCode,
        mode: item.recommendedMode,
        variant: item.recommendedQtyUnits > 0 ? "base" : "hold_reference",
        leadTimeMeanDays: leadDays,
        leadTimeStdDays: 3,
        leadTimeSource: "quoted_fallback",
        quotedLeadDays: leadDays,
        arrivalDay: leadDays + 1,
        arrivalDate,
        moqUnits: 1,
        packSizeUnits: 1,
        rawNeedUnits: item.recommendedQtyUnits,
        orderQtyUnits: item.recommendedQtyUnits,
        tierUnitCostCents: item.standardCostCents,
        freightCents: 0,
        orderCashCents: item.recommendedOrderCashCents,
        carryingCostCents: 0,
        acquisitionVarianceCents: 0,
        preArrivalUnmetRetailUnits: 0,
        preArrivalUnmetDtcUnits: 0,
        preArrivalExposureCents: 0,
        residualUnmetUnits: 0,
        residualExposureCents: 0,
        totalDecisionCostCents: 0,
        postOrderCoverDays: item.daysOfSupply,
        safetyStockHorizonUnits: item.safetyStockUnits,
        otdRate: null,
        otdNumerator: 0,
        otdDenominator: 0,
        historicalAvgDelayDays: 0,
        lateSensitivityDelayDays: 0,
        lateSensitivityExtraUnmetUnits: 0,
        lateSensitivityExtraExposureCents: 0,
        isRecommended: true,
        tradeOffSummary: item.recommendedQtyUnits > 0 ? "Recommended source (fixture summary)." : "Preferred future source & terms (reference only — no order today).",
        tieBreakNote: null,
      },
    ],
    dailyBalance: buildFixtureBalance(item, poLines),
    recentHistory: [],
  };
}

export function getSkuDetail(sku: string): Promise<SkuDetailDto | null> {
  const code = sku.trim().toUpperCase();
  if (code === FIXTURE_SKU_DETAIL.summary.sku) return settle(clone(FIXTURE_SKU_DETAIL));
  const item = FIXTURE_INVENTORY_ITEMS.find((i) => i.sku === code);
  return settle(item ? buildFallbackDetail(item) : null);
}

/** Synchronous variant for server components (fixture mode only). */
export function getSkuDetailSync(sku: string): SkuDetailDto | null {
  const code = sku.trim().toUpperCase();
  if (code === FIXTURE_SKU_DETAIL.summary.sku) return clone(FIXTURE_SKU_DETAIL);
  const item = FIXTURE_INVENTORY_ITEMS.find((i) => i.sku === code);
  return item ? buildFallbackDetail(item) : null;
}

/**
 * Fixture simulator: shifts credible receipt days in the fixture B(t) by `extraDelayDays`
 * and re-accumulates the already-computed daily forecast. T7 replaces this with
 * `POST /api/inventory/[sku]/simulate` (pure `src/planning` re-evaluation server-side).
 */
export async function simulateSku(sku: string, request: SimulateRequest): Promise<SimulateResponseDto | null> {
  const detail = await getSkuDetail(sku);
  if (!detail) return null;
  const options = detail.supplierOptions;
  const selectedOption =
    options.find((o) => o.mode === request.mode && (!request.supplierCode || o.supplierCode === request.supplierCode)) ??
    options.find((o) => !request.supplierCode || o.supplierCode === request.supplierCode) ??
    null;

  const base = detail.dailyBalance;
  const shiftedReceipts = new Map<number, { units: number; pos: string[] }>();
  for (const point of base) {
    if (point.credibleReceiptUnits <= 0) continue;
    const target = point.dayIndex + request.extraDelayDays;
    const prev = shiftedReceipts.get(target) ?? { units: 0, pos: [] };
    shiftedReceipts.set(target, { units: prev.units + point.credibleReceiptUnits, pos: [...prev.pos, ...point.poNumbersArriving] });
  }
  let balance = base[0]?.openingUnits ?? detail.summary.availableUnits;
  const simulatedBalance: DailyBalancePointDto[] = base.map((point) => {
    const receipt = shiftedReceipts.get(point.dayIndex);
    const opening = balance;
    balance = opening + (receipt?.units ?? 0) - point.totalForecastUnits;
    return {
      ...point,
      openingUnits: Math.round(opening * 10) / 10,
      credibleReceiptUnits: receipt?.units ?? 0,
      closingUnits: Math.round(balance * 10) / 10,
      isDeficit: balance < 0,
      poNumbersArriving: receipt?.pos ?? [],
    };
  });

  const firstDeficit = (points: readonly DailyBalancePointDto[]): number | null => points.find((p) => p.closingUnits < 0)?.dayIndex ?? null;
  const deficitUnits = (points: readonly DailyBalancePointDto[]): number =>
    points.filter((p) => p.dayIndex <= 30).reduce((worst, p) => Math.max(worst, -p.closingUnits), 0);
  const blendedContribution = (() => {
    const total = detail.channelForecasts.reduce((s, c) => s + c.forecast30dUnits, 0);
    if (total <= 0) return 0;
    return detail.channelForecasts.reduce((s, c) => s + c.unitContributionCents * c.forecast30dUnits, 0) / total;
  })();
  const extraUnits = Math.max(0, deficitUnits(simulatedBalance) - deficitUnits(base));

  return {
    sku: detail.summary.sku,
    asOfDate: detail.asOfDate,
    readOnly: true,
    appliedInputs: request,
    baselineFirstDeficitDay: detail.summary.firstDeficitDay,
    simulatedFirstDeficitDay: request.extraDelayDays === 0 ? detail.summary.firstDeficitDay : firstDeficit(simulatedBalance),
    baselineExposure30dCents: detail.summary.exposure30dCents,
    simulatedExposure30dCents: Math.max(0, Math.round(detail.summary.exposure30dCents + extraUnits * blendedContribution)),
    selectedOption,
    supplierOptions: options,
    simulatedBalance,
  };
}

// ─────────────────────────────── Suppliers ───────────────────────────────

export function getSuppliers(): Promise<SuppliersResponseDto> {
  return settle(clone(FIXTURE_SUPPLIERS), 0);
}

// ─────────────────────────────── Ask the Data ───────────────────────────────

let askCounter = 0;
function requestId(): string {
  askCounter += 1;
  return `req-fixture-${askCounter.toString().padStart(4, "0")}`;
}

const baseAnswer = {
  snapshotId: FIXTURE_SNAPSHOT_SUMMARY.snapshotId,
  asOfDate: DEFAULT_AS_OF_DATE,
  parserSource: "local_rule" as const,
  providerNote: null,
};

function stockoutAnswer(category: keyof typeof CATEGORY_META | null): AskResponseDto {
  if (!category) return { ...clone(FIXTURE_ASK_RESPONSE), requestId: requestId() };
  const items = FIXTURE_INVENTORY_ITEMS.filter((i) => i.category === category && i.firstDeficitDay !== null && i.firstDeficitDay <= 30).sort(
    (a, b) => (a.firstDeficitDay ?? 999) - (b.firstDeficitDay ?? 999) || a.sku.localeCompare(b.sku),
  );
  const label = CATEGORY_META[category].label;
  const exposure = items.reduce((s, i) => s + i.exposure30dCents, 0);
  const first = items[0];
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "stockouts",
    headline: `${items.length} ${label} product${items.length === 1 ? " is" : "s are"} projected to drop below zero within the next 30 days.`,
    appliedFilters: ["horizon: 1..30 days (inclusive)", `category: ${label}`, "channel: all", "groupBy: sku"],
    reasoningSteps: [...(FIXTURE_ASK_RESPONSE.status === "answered" ? FIXTURE_ASK_RESPONSE.reasoningSteps.slice(0, 3) : []), `Filtered to category = ${category}.`, "Sorted by earliest deficit date ascending, then SKU code."],
    summaryMetrics: [
      { label: "SKUs at Risk (≤30d)", value: String(items.length) },
      { label: "30d Contribution Exposure", value: formatCurrencyCents(exposure), note: "Potential EBITDA sensitivity" },
      { label: "Earliest Deficit", value: first?.firstDeficitDate ? `${first.firstDeficitDate} (Day ${first.firstDeficitDay ?? "—"})` : "None" },
    ],
    totalMatchCount: items.length,
    returnedCount: items.length,
    columns: FIXTURE_ASK_RESPONSE.status === "answered" ? FIXTURE_ASK_RESPONSE.columns : [],
    rows: items.map((item) => ({
      rowId: `sku:${item.sku}`,
      href: `/skus/${item.sku}`,
      sourceRef: `sku_metrics(${item.sku}) @ ${DEFAULT_AS_OF_DATE}`,
      cells: { sku: item.sku, name: item.name, firstDeficitDate: item.firstDeficitDate, availableUnits: item.availableUnits, exposure30dCents: item.exposure30dCents, action: item.recommendedAction },
    })),
    assumptions: FIXTURE_ASK_RESPONSE.status === "answered" ? FIXTURE_ASK_RESPONSE.assumptions : [],
  };
}

function excessAnswer(): AskResponseDto {
  const groups = new Map<string, { label: string; units: number; cents: number; skus: number }>();
  for (const item of FIXTURE_INVENTORY_ITEMS) {
    if (item.excessValueCents <= 0) continue;
    const g = groups.get(item.category) ?? { label: item.categoryLabel, units: 0, cents: 0, skus: 0 };
    groups.set(item.category, { label: g.label, units: g.units + item.excessUnits, cents: g.cents + item.excessValueCents, skus: g.skus + 1 });
  }
  const rows = [...groups.entries()].sort((a, b) => b[1].cents - a[1].cents);
  const total = rows.reduce((s, [, g]) => s + g.cents, 0);
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "excess_cash",
    headline: `${formatCurrencyCents(total)} of working capital is tied up above the 90-day policy horizon (fixture SKUs), concentrated in ${rows[0]?.[1].label ?? "—"}.`,
    appliedFilters: ["groupBy: category", "valuation: standard cost"],
    reasoningSteps: [
      "Evaluated frozen morning snapshot 2026-12-07 (policy v1.0-lean-pull).",
      "Excess units = max(0, floor(A − D(H) − SS(h_p))) with H = max(90, ceil(L_primary) + 7).",
      "Valued excess units at standard cost per unit (cash tied up, never summed with contribution exposure).",
      "Grouped by category and sorted by excess value descending.",
    ],
    summaryMetrics: [
      { label: "Excess Cash Tied Up", value: formatCurrencyCents(total), note: "At standard cost" },
      { label: "Categories Affected", value: String(rows.length) },
    ],
    totalMatchCount: rows.length,
    returnedCount: rows.length,
    columns: [
      { key: "category", label: "Category", align: "left", kind: "text" },
      { key: "skus", label: "SKUs", align: "right", kind: "number" },
      { key: "excessUnits", label: "Excess Units", align: "right", kind: "number" },
      { key: "excessValueCents", label: "Excess at Std Cost", align: "right", kind: "currency" },
    ],
    rows: rows.map(([code, g]) => ({ rowId: `category:${code}`, sourceRef: `sku_metrics(category=${code}) @ ${DEFAULT_AS_OF_DATE}`, cells: { category: g.label, skus: g.skus, excessUnits: g.units, excessValueCents: g.cents } })),
    assumptions: ["Cancellable open inbound is reported separately and not included in excess value."],
  };
}

function supplierAnswer(): AskResponseDto {
  const rows = FIXTURE_SUPPLIERS.suppliers.filter((s) => s.overduePoLinesCount > 0).sort((a, b) => b.overdueExposure30dCents - a.overdueExposure30dCents);
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "supplier_reliability",
    headline: `${rows.length} supplier${rows.length === 1 ? " has" : "s have"} open PO lines past original promise date.`,
    appliedFilters: ["onlyLate: true", "sortBy: overdue_exposure"],
    reasoningSteps: [
      "Late PO line = original promise date < 2026-12-07 AND remaining units > 0.",
      "OTD = lines delivered in full by original promise ÷ all lines due in trailing 180 days (open overdue lines count as misses).",
      "Sorted by overdue 30-day contribution exposure descending.",
    ],
    summaryMetrics: [
      { label: "Suppliers with Overdue POs", value: String(rows.length) },
      { label: "Overdue Lines", value: String(rows.reduce((s, r) => s + r.overduePoLinesCount, 0)) },
    ],
    totalMatchCount: rows.length,
    returnedCount: rows.length,
    columns: [
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "name", label: "Name", align: "left", kind: "text" },
      { key: "otd", label: "OTD (n/d)", align: "right", kind: "text" },
      { key: "overdueLines", label: "Overdue Lines", align: "right", kind: "number" },
      { key: "overdueUnits", label: "Overdue Units", align: "right", kind: "number" },
      { key: "overdueExposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
    ],
    rows: rows.map((s) => ({
      rowId: `supplier:${s.supplierCode}`,
      href: `/suppliers`,
      sourceRef: `supplier_metrics(${s.supplierCode}) @ ${DEFAULT_AS_OF_DATE}`,
      cells: {
        supplierCode: s.supplierCode,
        name: s.name,
        otd: s.otdRate === null ? `N/A (${s.otdNumerator}/${s.otdDenominator})` : `${Math.round(s.otdRate * 100)}% (${s.otdNumerator}/${s.otdDenominator})`,
        overdueLines: s.overduePoLinesCount,
        overdueUnits: s.overdueUnits,
        overdueExposure30dCents: s.overdueExposure30dCents,
      },
    })),
    assumptions: ["Confirmed revised ETAs never overwrite the original promise date used for lateness."],
  };
}

function channelAnswer(): AskResponseDto {
  const channels = FIXTURE_SNAPSHOT_SUMMARY.channels;
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "channel_performance",
    headline: `Retailers delivered ${formatCurrencyCents(channels[0]?.netSalesCents ?? 0, { compact: true })} net sales at ${channels[0]?.grossMarginPct.toFixed(1) ?? "—"}% GM; Website DTC delivered ${formatCurrencyCents(channels[1]?.netSalesCents ?? 0, { compact: true })} at ${channels[1]?.grossMarginPct.toFixed(1) ?? "—"}% GM.`,
    appliedFilters: ["window: trailing 365 days (2025-12-07 .. 2026-12-06)"],
    reasoningSteps: [
      "Summed net sales, standard COGS and variable cost on shipped units per channel.",
      "Gross margin = (net sales − standard COGS) ÷ net sales; contribution margin also subtracts variable cost.",
      "Unmet units = requested − shipped (uncensored demand).",
    ],
    summaryMetrics: [
      { label: "Combined Net Sales", value: formatCurrencyCents(FIXTURE_SNAPSHOT_SUMMARY.annualNetSalesCents, { compact: true }) },
      { label: "Combined GM", value: `${FIXTURE_SNAPSHOT_SUMMARY.annualGrossMarginPct.toFixed(2)}%` },
    ],
    totalMatchCount: channels.length,
    returnedCount: channels.length,
    columns: [
      { key: "channel", label: "Channel", align: "left", kind: "text" },
      { key: "netSalesCents", label: "Net Sales", align: "right", kind: "currency" },
      { key: "grossMarginPct", label: "GM %", align: "right", kind: "percent" },
      { key: "contributionMarginPct", label: "CM %", align: "right", kind: "percent" },
      { key: "shippedUnits", label: "Shipped", align: "right", kind: "number" },
      { key: "unmetUnits", label: "Unmet", align: "right", kind: "number" },
    ],
    rows: channels.map((c) => ({
      rowId: `channel:${c.channel}`,
      sourceRef: `channel_economics(${c.channel}) @ ${DEFAULT_AS_OF_DATE}`,
      cells: { channel: c.channel === "retail" ? "Retailers" : "Website DTC", netSalesCents: c.netSalesCents, grossMarginPct: c.grossMarginPct, contributionMarginPct: c.contributionMarginPct, shippedUnits: c.shippedUnits, unmetUnits: c.unmetUnits },
    })),
    assumptions: ["Retail unmet units reflect deferred PO risk, not guaranteed permanent loss."],
  };
}

function reorderAnswer(sku: string): AskResponseDto | null {
  const detail = getSkuDetailSync(sku);
  if (!detail) return null;
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "reorder_explanation",
    headline: detail.recommendationHeadline,
    appliedFilters: [`sku: ${detail.summary.sku}`],
    reasoningSteps: detail.recommendationRationale,
    summaryMetrics: [
      { label: "Inventory Position", value: `${formatUnits(detail.inventoryPositionUnits)} units` },
      { label: "Reorder Point", value: `${formatUnits(detail.summary.reorderPointUnits)} units` },
      { label: "First Deficit", value: detail.summary.firstDeficitDate ? `${formatMonthDay(detail.summary.firstDeficitDate)} (Day ${detail.summary.firstDeficitDay ?? "—"})` : "None" },
    ],
    totalMatchCount: detail.supplierOptions.length,
    returnedCount: detail.supplierOptions.length,
    columns: [
      { key: "supplier", label: "Supplier", align: "left", kind: "text" },
      { key: "mode", label: "Mode", align: "left", kind: "badge" },
      { key: "orderQty", label: "Order Qty", align: "right", kind: "number" },
      { key: "arrival", label: "Arrival", align: "left", kind: "date" },
      { key: "orderCashCents", label: "Order Cash", align: "right", kind: "currency" },
      { key: "preArrivalExposureCents", label: "Pre-Arrival Exposure", align: "right", kind: "currency" },
    ],
    rows: detail.supplierOptions.map((o) => ({
      rowId: `option:${o.optionId}`,
      href: `/skus/${detail.summary.sku}`,
      sourceRef: `supplier_options(${detail.summary.sku}, ${o.optionId}) @ ${DEFAULT_AS_OF_DATE}`,
      cells: { supplier: `${o.supplierCode}${o.isRecommended ? " ★" : ""}`, mode: o.mode, orderQty: o.orderQtyUnits, arrival: o.arrivalDate, orderCashCents: o.orderCashCents, preArrivalExposureCents: o.preArrivalExposureCents },
    })),
    assumptions: detail.policyAssumptions,
  };
}

function delayAnswer(supplierCode: string, days: number): AskResponseDto {
  const lines = FIXTURE_SUPPLIERS.suppliers.find((s) => s.supplierCode === supplierCode)?.overdueLines ?? [];
  const affected = FIXTURE_INVENTORY_ITEMS.filter((i) => lines.some((l) => l.sku === i.sku) || i.primarySupplierCode === supplierCode);
  return {
    ...baseAnswer,
    status: "answered",
    requestId: requestId(),
    intent: "delay_sensitivity",
    headline: `If ${supplierCode} slips +${days} days, ${affected.length} fixture SKU${affected.length === 1 ? "" : "s"} have open inbound shifted later; first deficits shown below.`,
    appliedFilters: [`supplier: ${supplierCode}`, `extraDelayDays: ${days}`, "horizon: 30 days", "read-only simulation"],
    reasoningSteps: [
      `Shifted every open ${supplierCode} PO credible ETA by +${days} days in memory (database unchanged).`,
      "Re-evaluated B(t) per affected SKU with receipts posted before demand.",
      "Compared baseline vs simulated first deficit day and 30-day contribution exposure.",
    ],
    summaryMetrics: [{ label: "SKUs Affected", value: String(affected.length) }, { label: "Delay Applied", value: `+${days} days` }],
    totalMatchCount: affected.length,
    returnedCount: affected.length,
    columns: [
      { key: "sku", label: "SKU", align: "left", kind: "text" },
      { key: "name", label: "Product", align: "left", kind: "text" },
      { key: "baselineDeficit", label: "Baseline Deficit", align: "left", kind: "date" },
      { key: "exposure30dCents", label: "Baseline 30d Exposure", align: "right", kind: "currency" },
    ],
    rows: affected.map((i) => ({
      rowId: `sku:${i.sku}`,
      href: `/skus/${i.sku}`,
      sourceRef: `simulate(${i.sku}, +${days}d) @ ${DEFAULT_AS_OF_DATE}`,
      cells: { sku: i.sku, name: i.name, baselineDeficit: i.firstDeficitDate, exposure30dCents: i.exposure30dCents },
    })),
    assumptions: ["Fixture mode: simulated deltas per SKU are computed in the SKU drawer what-if panel; live mode returns them inline."],
  };
}

export function askData(question: string): Promise<AskResponseDto> {
  const text = question.trim();
  const lower = text.toLowerCase();
  const skuMatch = /\bSKU-[A-Z0-9-]+\b/i.exec(text)?.[0]?.toUpperCase() ?? null;
  const supplierMatch = /\bSUP-\d{2}\b/i.exec(text)?.[0]?.toUpperCase() ?? null;
  const categoryMatch = (Object.keys(CATEGORY_META) as (keyof typeof CATEGORY_META)[]).find((c) => lower.includes(CATEGORY_META[c].label.toLowerCase()) || lower.includes(CATEGORY_META[c].shortLabel.toLowerCase())) ?? null;

  let response: AskResponseDto | null = null;
  if (/(late|delay|slip)/.test(lower) && supplierMatch && /(what if|what happens|if )/.test(lower)) {
    const days = Number(/(\d{1,2})\s*day/.exec(lower)?.[1] ?? 7);
    response = delayAnswer(supplierMatch, Math.min(60, Math.max(1, days)));
  } else if (/(run out|stock ?out|stockouts?|out of stock)/.test(lower)) {
    response = stockoutAnswer(categoryMatch);
  } else if (/excess|tied up|overstock/.test(lower)) {
    response = excessAnswer();
  } else if (/supplier|overdue|late/.test(lower)) {
    response = supplierAnswer();
  } else if (/(retail|dtc|channel|margin)/.test(lower)) {
    response = channelAnswer();
  } else if (/(reorder|why|recommend|order)/.test(lower)) {
    response = skuMatch ? reorderAnswer(skuMatch) : null;
    if (!response) {
      response = {
        status: "clarification_needed",
        requestId: requestId(),
        snapshotId: baseAnswer.snapshotId,
        asOfDate: DEFAULT_AS_OF_DATE,
        parserSource: "local_rule",
        message: skuMatch ? `No SKU matched “${skuMatch}”. Did you mean one of these?` : "Which product do you mean? Pick one to continue.",
        candidates: FIXTURE_INVENTORY_ITEMS.filter((i) => i.recommendedAction !== "hold").slice(0, 4).map((i) => ({
          code: i.sku,
          label: i.name,
          kind: "sku" as const,
          suggestedQuestion: `Why should we reorder ${i.sku} and from which supplier?`,
        })),
      };
    }
  }

  return settle(
    response ?? {
      status: "unsupported",
      requestId: requestId(),
      snapshotId: baseAnswer.snapshotId,
      asOfDate: DEFAULT_AS_OF_DATE,
      parserSource: "local_rule",
      message: "That question is outside the supported inventory intents (stockouts, excess cash, supplier reliability, channel performance, SKU comparison, reorder explanation, delay sensitivity).",
      suggestedQuestions: SAMPLE_ASK_QUESTIONS.slice(0, 4),
    },
    450,
  );
}

// ─────────────────────────────── Session ───────────────────────────────

const FIXTURE_USER: SessionUserDto = {
  id: "user-demo-ops",
  email: "ops.lead@meridian.example",
  displayName: "Demo Operations Lead",
  role: "demo_operator",
  tenantId: "tenant-meridian-home-goods",
  tenantName: "Meridian Home Goods",
  readOnly: true,
  expiresAt: "2026-12-07T16:00:00.000Z",
};

export function getSessionUser(): Promise<SessionUserDto | null> {
  return settle(clone(FIXTURE_USER), 0);
}

export async function login(input: LoginRequest): Promise<LoginResult> {
  const parsed = LoginRequestSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Partial<Record<"email" | "password", string>> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0];
      if ((key === "email" || key === "password") && !fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    return { ok: false, message: "Check the highlighted fields.", fieldErrors };
  }
  // T3 fixture stub: any well-formed credentials open the read-only demo workspace.
  // T7 replaces with POST /api/auth/login (scrypt verify + signed HttpOnly cookie).
  return settle({ ok: true, user: clone(FIXTURE_USER) }, 500);
}

export function logout(): Promise<void> {
  return settle(undefined, 150);
}

export const SNAPSHOT_LABEL = `As of ${formatShortDate(DEFAULT_AS_OF_DATE)} · ${POLICY_VERSION}`;
