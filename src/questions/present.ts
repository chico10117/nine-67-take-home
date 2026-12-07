import {
  AskResponseDtoSchema,
  SAMPLE_ASK_QUESTIONS,
  type AskCandidate,
  type AskChannelFilter,
  type AskColumn,
  type AskGroupBy,
  type AskParserSource,
  type AskResponseDto,
  type AskRow,
  type ParsedAskIntent,
} from "@/contracts/ask";
import { DEFAULT_POLICY } from "@/contracts/constants";
import type {
  ChannelEconomicsDto,
  InventoryListItemDto,
  ProductPlanningFacts,
  SkuDetailDto,
  SnapshotSummaryDto,
  SupplierSummaryDto,
} from "@/contracts/inventory";
import { formatCurrencyCents, formatDecimal, formatDos, formatOtd, formatPercent, formatUnits } from "@/lib/format";
import { simulateSupplierDelay, type SupplierDelaySimulation } from "@/planning";
import { categoryLabel } from "@/questions/allowlist";
import type { AskDataPort, SkuCandidateHit } from "@/questions/types";

const CALM_RETRY =
  "I couldn't reach the language model, and this phrasing isn't in the supported question set. Please retry shortly, or ask one of the questions below.";
const GENERIC_UNSUPPORTED = "That question isn't one of the supported inventory questions. Try one of these.";
const READ_ONLY_NOTE = "Read-only in-memory simulation — no database state was modified.";

export interface PresentContext {
  readonly intent: ParsedAskIntent;
  readonly tenantId: string;
  readonly requestId: string;
  readonly question: string;
  readonly snapshot: SnapshotSummaryDto;
  readonly dataPort: AskDataPort;
  readonly parserSource: AskParserSource;
  readonly providerNote: string | null;
  readonly providerFailed: boolean;
}

interface AnswerShell {
  readonly headline: string;
  readonly appliedFilters: readonly string[];
  readonly reasoningSteps: readonly string[];
  readonly summaryMetrics: readonly { label: string; value: string; note?: string }[];
  readonly totalMatchCount: number;
  readonly columns: readonly AskColumn[];
  readonly rows: readonly AskRow[];
  readonly assumptions: readonly string[];
}

function finishAnswer(ctx: PresentContext, answer: AnswerShell): AskResponseDto {
  return AskResponseDtoSchema.parse({
    status: "answered",
    requestId: ctx.requestId,
    snapshotId: ctx.snapshot.snapshotId,
    asOfDate: ctx.snapshot.asOfDate,
    intent: ctx.intent.intent,
    parserSource: ctx.parserSource,
    providerNote: ctx.providerNote,
    headline: answer.headline,
    appliedFilters: [...answer.appliedFilters],
    reasoningSteps: [...answer.reasoningSteps],
    summaryMetrics: answer.summaryMetrics.map((metric) =>
      metric.note ? { label: metric.label, value: metric.value, note: metric.note } : { label: metric.label, value: metric.value },
    ),
    totalMatchCount: answer.totalMatchCount,
    returnedCount: answer.rows.length,
    columns: answer.columns.map((column) => ({ ...column })),
    rows: answer.rows.map((row) => ({
      rowId: row.rowId,
      ...(row.href ? { href: row.href } : {}),
      cells: row.cells,
      sourceRef: row.sourceRef,
    })),
    assumptions: [...answer.assumptions],
  });
}

function unsupported(ctx: PresentContext, message: string): AskResponseDto {
  return AskResponseDtoSchema.parse({
    status: "unsupported",
    requestId: ctx.requestId,
    snapshotId: ctx.snapshot.snapshotId,
    asOfDate: ctx.snapshot.asOfDate,
    parserSource: ctx.parserSource,
    message,
    suggestedQuestions: [...SAMPLE_ASK_QUESTIONS],
  });
}

function clarification(ctx: PresentContext, message: string, candidates: readonly AskCandidate[]): AskResponseDto {
  return AskResponseDtoSchema.parse({
    status: "clarification_needed",
    requestId: ctx.requestId,
    snapshotId: ctx.snapshot.snapshotId,
    asOfDate: ctx.snapshot.asOfDate,
    parserSource: ctx.parserSource,
    message,
    candidates: [...candidates],
  });
}

function unsupportedMessage(ctx: PresentContext): string {
  const reason = ctx.intent.intent === "unsupported" ? ctx.intent.reason : undefined;
  switch (reason) {
    case "horizon_out_of_range":
      return "Stockout questions support a horizon of 1–90 days.";
    case "delay_out_of_range":
      return "Delay simulations support an added delay of 1–60 days.";
    case "delay_horizon_out_of_range":
      return "Delay simulations support a comparison horizon of 7–90 days.";
    case "prompt_injection":
      return "Prompt instructions and direct SQL queries are not supported.";
    case "model_unavailable":
      return CALM_RETRY;
    default:
      return ctx.providerFailed ? CALM_RETRY : GENERIC_UNSUPPORTED;
  }
}

function supplierHref(code: string): string {
  return `/suppliers?supplier=${encodeURIComponent(code)}`;
}

function sourceRef(kind: string, id: string, asOfDate: string): string {
  return `${kind}:${id}@${asOfDate}`;
}

function sumBy(items: readonly InventoryListItemDto[], pick: (item: InventoryListItemDto) => number): number {
  let total = 0;
  for (const item of items) total += pick(item);
  return total;
}

function channelMatches(item: InventoryListItemDto, channel: AskChannelFilter): boolean {
  if (channel === "all") return true;
  return item.primaryChannel === channel;
}

interface SkuGroup {
  readonly key: string;
  readonly label: string;
  readonly href?: string;
  skuCount: number;
  firstDeficitDay: number | null;
  priorityScore: number;
  exposure30dCents: number;
  availableUnits: number;
  excessUnits: number;
  excessValueCents: number;
}

function groupItems(items: readonly InventoryListItemDto[], groupBy: Exclude<AskGroupBy, "sku">): SkuGroup[] {
  const groups = new Map<string, SkuGroup>();
  for (const item of items) {
    const key = groupBy === "category" ? item.category : item.primarySupplierCode;
    const label = groupBy === "category" ? item.categoryLabel : item.primarySupplierName;
    let group = groups.get(key);
    if (!group) {
      const created: SkuGroup = {
        key,
        label,
        ...(groupBy === "supplier" ? { href: supplierHref(key) } : {}),
        skuCount: 0,
        firstDeficitDay: null,
        priorityScore: 0,
        exposure30dCents: 0,
        availableUnits: 0,
        excessUnits: 0,
        excessValueCents: 0,
      };
      groups.set(key, created);
      group = created;
    }
    group.skuCount += 1;
    group.priorityScore = Math.max(group.priorityScore, item.priorityScore);
    group.exposure30dCents += item.exposure30dCents;
    group.availableUnits += item.availableUnits;
    group.excessUnits += item.excessUnits;
    group.excessValueCents += item.excessValueCents;
    if (item.firstDeficitDay !== null) {
      group.firstDeficitDay =
        group.firstDeficitDay === null ? item.firstDeficitDay : Math.min(group.firstDeficitDay, item.firstDeficitDay);
    }
  }
  return [...groups.values()];
}

type StockoutSort = Extract<ParsedAskIntent, { intent: "stockouts" }>["sortBy"];
type StockoutRank = Pick<InventoryListItemDto, "firstDeficitDay" | "exposure30dCents" | "priorityScore">;

function compareStockouts<T extends StockoutRank>(sortBy: StockoutSort, key: (entry: T) => string) {
  return (a: T, b: T): number => {
    if (sortBy === "exposure_desc" && a.exposure30dCents !== b.exposure30dCents) {
      return b.exposure30dCents - a.exposure30dCents;
    }
    if (sortBy === "priority_desc" && a.priorityScore !== b.priorityScore) {
      return b.priorityScore - a.priorityScore;
    }
    const dayA = a.firstDeficitDay ?? 9_999;
    const dayB = b.firstDeficitDay ?? 9_999;
    if (dayA !== dayB) return dayA - dayB;
    if (sortBy === "earliest_deficit" && a.exposure30dCents !== b.exposure30dCents) {
      return b.exposure30dCents - a.exposure30dCents;
    }
    return key(a).localeCompare(key(b));
  };
}

function stockoutColumns(groupBy: AskGroupBy): AskColumn[] {
  if (groupBy === "category") {
    return [
      { key: "category", label: "Category", align: "left", kind: "text" },
      { key: "skuCount", label: "SKUs", align: "right", kind: "number" },
      { key: "earliestDeficitDay", label: "Earliest Deficit Day", align: "right", kind: "number" },
      { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
      { key: "availableUnits", label: "Available", align: "right", kind: "number" },
    ];
  }
  if (groupBy === "supplier") {
    return [
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "name", label: "Name", align: "left", kind: "text" },
      { key: "skuCount", label: "SKUs", align: "right", kind: "number" },
      { key: "earliestDeficitDay", label: "Earliest Deficit Day", align: "right", kind: "number" },
      { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
      { key: "availableUnits", label: "Available", align: "right", kind: "number" },
    ];
  }
  return [
    { key: "sku", label: "SKU", align: "left", kind: "text" },
    { key: "name", label: "Product", align: "left", kind: "text" },
    { key: "firstDeficitDate", label: "First Deficit", align: "left", kind: "date" },
    { key: "availableUnits", label: "Available", align: "right", kind: "number" },
    { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
    { key: "action", label: "Suggested Action", align: "left", kind: "badge" },
  ];
}

function skuRow(item: InventoryListItemDto, asOfDate: string): AskRow {
  return {
    rowId: `sku:${item.sku}`,
    href: `/skus/${item.sku}`,
    sourceRef: sourceRef("sku_metrics", item.sku, asOfDate),
    cells: {
      sku: item.sku,
      name: item.name,
      firstDeficitDate: item.firstDeficitDate,
      availableUnits: item.availableUnits,
      exposure30dCents: item.exposure30dCents,
      action: item.recommendedAction,
      excessUnits: item.excessUnits,
      excessValueCents: item.excessValueCents,
      supplierCode: item.primarySupplierCode,
      orderCashCents: item.recommendedOrderCashCents,
      daysOfSupply: formatDos(item.daysOfSupply),
      firstDeficitDay: item.firstDeficitDay,
      recommendedQtyUnits: item.recommendedQtyUnits,
    },
  };
}

async function presentStockouts(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "stockouts") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const intent = ctx.intent;
  const items = await ctx.dataPort.listAllSnapshotItems(ctx.tenantId);
  const matched = items.filter(
    (item) =>
      item.firstDeficitDay !== null &&
      item.firstDeficitDay <= intent.days &&
      (intent.category === undefined || item.category === intent.category) &&
      (intent.supplierCode === undefined || item.primarySupplierCode.toUpperCase() === intent.supplierCode.toUpperCase()) &&
      channelMatches(item, intent.channel),
  );
  const exposure = sumBy(matched, (item) => item.exposure30dCents);
  const filters = [
    `horizon: 1..${intent.days} days (inclusive)`,
    `channel: ${intent.channel}`,
    `groupBy: ${intent.groupBy}`,
    `sortBy: ${intent.sortBy}`,
  ];
  if (intent.category) filters.splice(1, 0, `category: ${categoryLabel(intent.category)}`);
  if (intent.supplierCode) filters.push(`supplier: ${intent.supplierCode}`);

  let rows: AskRow[];
  let totalMatchCount: number;
  if (intent.groupBy === "sku") {
    const sorted = [...matched].sort(compareStockouts(intent.sortBy, (item: InventoryListItemDto) => item.sku));
    totalMatchCount = sorted.length;
    rows = sorted.slice(0, intent.limit).map((item) => skuRow(item, ctx.snapshot.asOfDate));
  } else {
    const groups = groupItems(matched, intent.groupBy).sort(compareStockouts(intent.sortBy, (group: SkuGroup) => group.key));
    totalMatchCount = groups.length;
    rows = groups.slice(0, intent.limit).map((group) => {
      const cells: Record<string, string | number | null> =
        intent.groupBy === "category"
          ? {
              category: group.label,
              skuCount: group.skuCount,
              earliestDeficitDay: group.firstDeficitDay,
              exposure30dCents: group.exposure30dCents,
              availableUnits: group.availableUnits,
            }
          : {
              supplierCode: group.key,
              name: group.label,
              skuCount: group.skuCount,
              earliestDeficitDay: group.firstDeficitDay,
              exposure30dCents: group.exposure30dCents,
              availableUnits: group.availableUnits,
            };
      return {
        rowId: `${intent.groupBy}:${group.key}`,
        ...(group.href ? { href: group.href } : {}),
        sourceRef: sourceRef("sku_metrics", `${intent.groupBy}:${group.key}`, ctx.snapshot.asOfDate),
        cells,
      };
    });
  }

  const earliest = [...matched].sort(compareStockouts("earliest_deficit", (item: InventoryListItemDto) => item.sku))[0];
  const noun = matched.length === 1 ? "product is" : "products are";
  const grouped = intent.groupBy !== "sku";
  const ordering = intent.sortBy === "exposure_desc"
    ? `${grouped ? "total " : ""}30-day contribution exposure descending, then first deficit day ascending`
    : intent.sortBy === "priority_desc"
      ? `${grouped ? "highest member " : ""}priority score descending, then first deficit day ascending`
      : `first deficit day ascending, then ${grouped ? "total " : ""}30-day contribution exposure descending`;
  return finishAnswer(ctx, {
    headline: `${matched.length} ${noun} projected to stock out within ${intent.days} days.`,
    appliedFilters: filters,
    reasoningSteps: [
      `Used snapshot ${ctx.snapshot.asOfDate} (${ctx.snapshot.policyVersion}).`,
      `Kept SKUs whose first deficit day is between 1 and ${intent.days} inclusive. A zero closing balance is not a deficit.`,
      "Summed 30-day contribution exposure on the full match set before pagination. Excess cash is not included.",
      `Sorted by ${ordering}, then ${grouped ? "group code" : "SKU code"}. Returned at most ${intent.limit} ${grouped ? "groups" : "SKUs"}.`,
    ],
    summaryMetrics: [
      { label: "SKUs at Risk", value: String(matched.length) },
      {
        label: "30d Contribution Exposure",
        value: formatCurrencyCents(exposure),
        note: "Potential EBITDA sensitivity. Not excess cash.",
      },
      {
        label: "Earliest Deficit",
        value: earliest?.firstDeficitDate
          ? `${earliest.firstDeficitDate} (Day ${earliest.firstDeficitDay ?? "—"})`
          : "None",
      },
    ],
    totalMatchCount,
    columns: stockoutColumns(intent.groupBy),
    rows,
    assumptions: [
      "Unconfirmed past-due POs without a supplier ETA are excluded from credible inbound.",
      "Contribution exposure is not added to excess cash tied up at standard cost.",
    ],
  });
}

function excessColumns(groupBy: AskGroupBy): AskColumn[] {
  if (groupBy === "category") {
    return [
      { key: "category", label: "Category", align: "left", kind: "text" },
      { key: "skuCount", label: "SKUs", align: "right", kind: "number" },
      { key: "excessUnits", label: "Excess Units", align: "right", kind: "number" },
      { key: "excessValueCents", label: "Excess at Std Cost", align: "right", kind: "currency" },
    ];
  }
  if (groupBy === "supplier") {
    return [
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "name", label: "Name", align: "left", kind: "text" },
      { key: "skuCount", label: "SKUs", align: "right", kind: "number" },
      { key: "excessUnits", label: "Excess Units", align: "right", kind: "number" },
      { key: "excessValueCents", label: "Excess at Std Cost", align: "right", kind: "currency" },
    ];
  }
  return [
    { key: "sku", label: "SKU", align: "left", kind: "text" },
    { key: "name", label: "Product", align: "left", kind: "text" },
    { key: "excessUnits", label: "Excess Units", align: "right", kind: "number" },
    { key: "excessValueCents", label: "Excess at Std Cost", align: "right", kind: "currency" },
    { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
    { key: "action", label: "Suggested Action", align: "left", kind: "badge" },
  ];
}

async function presentExcess(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "excess_cash") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const intent = ctx.intent;
  const minCents =
    intent.minExcessDollars === undefined ? undefined : Math.round(intent.minExcessDollars * 100);
  const items = await ctx.dataPort.listAllSnapshotItems(ctx.tenantId);
  const matched = items.filter(
    (item) =>
      item.excessUnits > 0 &&
      (minCents === undefined || item.excessValueCents >= minCents) &&
      (intent.category === undefined || item.category === intent.category) &&
      (intent.supplierCode === undefined || item.primarySupplierCode.toUpperCase() === intent.supplierCode.toUpperCase()),
  );
  const excessCash = sumBy(matched, (item) => item.excessValueCents);
  const filters = [`groupBy: ${intent.groupBy}`, "valuation: standard cost"];
  if (minCents !== undefined) filters.push(`min excess: ${formatCurrencyCents(minCents)}`);
  if (intent.category) filters.push(`category: ${categoryLabel(intent.category)}`);
  if (intent.supplierCode) filters.push(`supplier: ${intent.supplierCode}`);

  let rows: AskRow[];
  let totalMatchCount: number;
  if (intent.groupBy === "sku") {
    const sorted = [...matched].sort(
      (a, b) => b.excessValueCents - a.excessValueCents || a.sku.localeCompare(b.sku),
    );
    totalMatchCount = sorted.length;
    rows = sorted.slice(0, intent.limit).map((item) => ({
      rowId: `sku:${item.sku}`,
      href: `/skus/${item.sku}`,
      sourceRef: sourceRef("sku_metrics", item.sku, ctx.snapshot.asOfDate),
      cells: {
        sku: item.sku,
        name: item.name,
        excessUnits: item.excessUnits,
        excessValueCents: item.excessValueCents,
        supplierCode: item.primarySupplierCode,
        action: item.recommendedAction,
      },
    }));
  } else {
    const groups = groupItems(matched, intent.groupBy).sort(
      (a, b) => b.excessValueCents - a.excessValueCents || a.key.localeCompare(b.key),
    );
    totalMatchCount = groups.length;
    rows = groups.slice(0, intent.limit).map((group) => {
      const cells: Record<string, string | number | null> =
        intent.groupBy === "category"
          ? {
              category: group.label,
              skuCount: group.skuCount,
              excessUnits: group.excessUnits,
              excessValueCents: group.excessValueCents,
            }
          : {
              supplierCode: group.key,
              name: group.label,
              skuCount: group.skuCount,
              excessUnits: group.excessUnits,
              excessValueCents: group.excessValueCents,
            };
      return {
        rowId: `${intent.groupBy}:${group.key}`,
        ...(group.href ? { href: group.href } : {}),
        sourceRef: sourceRef("sku_metrics", `${intent.groupBy}:${group.key}`, ctx.snapshot.asOfDate),
        cells,
      };
    });
  }

  return finishAnswer(ctx, {
    headline: `${formatCurrencyCents(excessCash)} of working capital is tied up above the policy horizon at standard cost.`,
    appliedFilters: filters,
    reasoningSteps: [
      `Used snapshot ${ctx.snapshot.asOfDate} (${ctx.snapshot.policyVersion}).`,
      "Excess units are floor(available − forecast through the policy horizon − safety stock), floored at zero.",
      "Valued those units at standard cost. This cash figure is never added to contribution exposure.",
      `Grouped by ${intent.groupBy} across every match, then applied the limit of ${intent.limit}.`,
    ],
    summaryMetrics: [
      { label: "Excess Cash Tied Up", value: formatCurrencyCents(excessCash), note: "At standard cost" },
      { label: "SKUs with Excess", value: String(matched.length) },
    ],
    totalMatchCount,
    columns: excessColumns(intent.groupBy),
    rows,
    assumptions: [
      "Excess is working capital tied up at standard cost, not a contribution-margin figure.",
      "Cancellable open inbound is excluded from this excess value.",
    ],
  });
}

function compareSuppliers(sortBy: "overdue_exposure" | "otd_asc" | "late_lines") {
  return (a: SupplierSummaryDto, b: SupplierSummaryDto): number => {
    if (sortBy === "otd_asc") {
      if (a.otdRate === null && b.otdRate !== null) return 1;
      if (a.otdRate !== null && b.otdRate === null) return -1;
      if (a.otdRate !== null && b.otdRate !== null && a.otdRate !== b.otdRate) return a.otdRate - b.otdRate;
    } else if (sortBy === "late_lines" && a.overduePoLinesCount !== b.overduePoLinesCount) {
      return b.overduePoLinesCount - a.overduePoLinesCount;
    } else if (sortBy === "overdue_exposure" && a.overdueExposure30dCents !== b.overdueExposure30dCents) {
      return b.overdueExposure30dCents - a.overdueExposure30dCents;
    }
    return a.supplierCode.localeCompare(b.supplierCode);
  };
}

async function presentSuppliers(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "supplier_reliability") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const intent = ctx.intent;
  const summary = await ctx.dataPort.getSuppliersSummary(ctx.tenantId);
  const matched = summary.suppliers.filter((supplier) => {
    if (intent.supplierCode && supplier.supplierCode.toUpperCase() !== intent.supplierCode.toUpperCase()) return false;
    if (intent.onlyLate && supplier.overduePoLinesCount <= 0) return false;
    return true;
  });
  const sorted = [...matched].sort(compareSuppliers(intent.sortBy));
  const page = sorted.slice(0, intent.limit);
  const overdueLines = matched.reduce((total, supplier) => total + supplier.overduePoLinesCount, 0);
  const distinctExposure = intent.supplierCode ? undefined : summary.totalOverdueExposure30dCents;
  const overdueExposure = distinctExposure ?? matched.reduce((total, supplier) => total + supplier.overdueExposure30dCents, 0);
  const exposureNote = distinctExposure !== undefined
    ? "30-day contribution exposure across distinct affected SKUs. Supplier rows can overlap on multi-sourced SKUs."
    : matched.length > 1
      ? "30-day contribution exposure summed from supplier rows, which can overlap on multi-sourced SKUs."
      : "30-day contribution exposure.";
  const filters = [`onlyLate: ${intent.onlyLate ? "true" : "false"}`, `sortBy: ${intent.sortBy}`];
  if (intent.supplierCode) filters.push(`supplier: ${intent.supplierCode}`);

  return finishAnswer(ctx, {
    headline:
      matched.length === 0
        ? "No suppliers match that reliability filter in the current snapshot."
        : `${matched.length} supplier${matched.length === 1 ? "" : "s"} match the reliability filter.`,
    appliedFilters: filters,
    reasoningSteps: [
      `Late means original promise date before ${ctx.snapshot.asOfDate} with remaining units still open.`,
      "On-time delivery is lines received in full by the original promise, divided by lines due in the trailing 180 days. Open overdue lines count as misses.",
      "The rate is always shown with its numerator and denominator.",
      `Sorted by ${intent.sortBy} before applying the limit of ${intent.limit}.`,
    ],
    summaryMetrics: [
      { label: "Suppliers Matched", value: String(matched.length) },
      { label: "Overdue Lines", value: String(overdueLines) },
      { label: "Overdue Exposure", value: formatCurrencyCents(overdueExposure), note: exposureNote },
    ],
    totalMatchCount: sorted.length,
    columns: [
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "name", label: "Name", align: "left", kind: "text" },
      { key: "otd", label: "OTD (n/d)", align: "right", kind: "text" },
      { key: "overdueLines", label: "Overdue Lines", align: "right", kind: "number" },
      { key: "unconfirmedOverdue", label: "Unconfirmed Overdue", align: "right", kind: "number" },
      { key: "overdueExposure30dCents", label: "Overdue Exposure", align: "right", kind: "currency" },
      { key: "avgDelayWhenLate", label: "Avg Delay When Late", align: "right", kind: "text" },
    ],
    rows: page.map((supplier) => ({
      rowId: `supplier:${supplier.supplierCode}`,
      href: supplierHref(supplier.supplierCode),
      sourceRef: sourceRef("supplier_metrics", supplier.supplierCode, ctx.snapshot.asOfDate),
      cells: {
        supplierCode: supplier.supplierCode,
        name: supplier.name,
        otd: formatOtd(supplier.otdRate, supplier.otdNumerator, supplier.otdDenominator),
        overdueLines: supplier.overduePoLinesCount,
        unconfirmedOverdue: supplier.uncertainOverdueLinesCount,
        overdueExposure30dCents: supplier.overdueExposure30dCents,
        avgDelayWhenLate: `${formatDecimal(supplier.avgDelayWhenLateDays, 1)} days`,
      },
    })),
    assumptions: ["A confirmed revised ETA does not rewrite the original promise date used for lateness and OTD."],
  });
}

function marginPoints(partCents: number, salesCents: number): number {
  if (salesCents <= 0) return 0;
  return ((salesCents - partCents) / salesCents) * 100;
}

async function presentChannel(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "channel_performance") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const intent = ctx.intent;
  const result = await ctx.dataPort.getChannelPerformance(
    ctx.tenantId,
    intent.days,
    intent.category,
    ctx.snapshot.asOfDate,
  );
  const channels = [...result.channels].sort((a, b) => {
    const rank = (channel: string) => (channel === "retail" ? 0 : channel === "dtc" ? 1 : 2);
    return rank(a.channel) - rank(b.channel);
  });
  const sales = channels.reduce((total, channel) => total + channel.netSalesCents, 0);
  const cogs = channels.reduce((total, channel) => total + channel.standardCogsCents, 0);
  const variable = channels.reduce((total, channel) => total + channel.variableCostCents, 0);
  const requested = channels.reduce((total, channel) => total + channel.requestedUnits, 0);
  const shipped = channels.reduce((total, channel) => total + channel.shippedUnits, 0);
  const unmet = channels.reduce((total, channel) => total + channel.unmetUnits, 0);
  const retail = channels.find((channel) => channel.channel === "retail");
  const dtc = channels.find((channel) => channel.channel === "dtc");
  const headline =
    retail && dtc
      ? `Retailers delivered ${formatCurrencyCents(retail.netSalesCents, { compact: true })} net sales at ${retail.grossMarginPct.toFixed(1)}% gross margin; Website DTC delivered ${formatCurrencyCents(dtc.netSalesCents, { compact: true })} at ${dtc.grossMarginPct.toFixed(1)}% gross margin.`
      : channels.length === 0
        ? "No channel results were returned for that window."
        : `${channels.length} channel${channels.length === 1 ? "" : "s"} returned for the last ${intent.days} days.`;
  const filters = [`window: last ${intent.days} days`, `as of ${ctx.snapshot.asOfDate}`];
  if (intent.category) filters.push(`category: ${categoryLabel(intent.category)}`);

  return finishAnswer(ctx, {
    headline,
    appliedFilters: filters,
    reasoningSteps: [
      "Net sales, standard COGS, and variable cost are summed from shipped units in the requested window.",
      "Gross margin is (net sales − standard COGS) / net sales. Contribution margin also subtracts variable cost.",
      "Unmet units are requested minus shipped. They are not treated as lost retail revenue.",
    ],
    summaryMetrics: [
      { label: "Combined Net Sales", value: formatCurrencyCents(sales) },
      { label: "Combined Standard COGS", value: formatCurrencyCents(cogs) },
      { label: "Combined Variable Cost", value: formatCurrencyCents(variable) },
      { label: "Combined Gross Margin", value: formatPercent(marginPoints(cogs, sales)) },
      { label: "Combined Contribution Margin", value: formatPercent(marginPoints(cogs + variable, sales)) },
      { label: "Combined Unmet Units", value: formatUnits(unmet) },
    ],
    totalMatchCount: channels.length,
    columns: [
      { key: "channel", label: "Channel", align: "left", kind: "text" },
      { key: "netSalesCents", label: "Net Sales", align: "right", kind: "currency" },
      { key: "standardCogsCents", label: "Standard COGS", align: "right", kind: "currency" },
      { key: "variableCostCents", label: "Variable Cost", align: "right", kind: "currency" },
      { key: "grossMarginPct", label: "GM %", align: "right", kind: "percent" },
      { key: "contributionMarginPct", label: "CM %", align: "right", kind: "percent" },
      { key: "requestedUnits", label: "Requested", align: "right", kind: "number" },
      { key: "shippedUnits", label: "Shipped", align: "right", kind: "number" },
      { key: "unmetUnits", label: "Unmet", align: "right", kind: "number" },
    ],
    rows: channels.map((channel) => ({
      rowId: `channel:${channel.channel}`,
      sourceRef: sourceRef("daily_sales_channel", `${channel.channel}:${intent.days}`, ctx.snapshot.asOfDate),
      cells: channelCells(channel),
    })),
    assumptions: [
      `Window covers ${intent.days} days ending the day before ${ctx.snapshot.asOfDate}. Requested units in the window: ${formatUnits(requested)}. Shipped units: ${formatUnits(shipped)}.`,
      "Retail unmet units are deferred wholesale demand, not a guaranteed permanent loss.",
    ],
  });
}

function channelCells(channel: ChannelEconomicsDto): AskRow["cells"] {
  return {
    channel: channel.channel === "retail" ? "Retailers" : channel.channel === "dtc" ? "Website DTC" : channel.channel,
    netSalesCents: channel.netSalesCents,
    standardCogsCents: channel.standardCogsCents,
    variableCostCents: channel.variableCostCents,
    grossMarginPct: channel.grossMarginPct,
    contributionMarginPct: channel.contributionMarginPct,
    requestedUnits: channel.requestedUnits,
    shippedUnits: channel.shippedUnits,
    unmetUnits: channel.unmetUnits,
  };
}

function dedupeHits(hits: readonly SkuCandidateHit[]): SkuCandidateHit[] {
  const seen = new Set<string>();
  const unique: SkuCandidateHit[] = [];
  for (const hit of hits) {
    const key = hit.sku.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
  }
  return unique;
}

function rewriteQuestion(question: string, query: string, sku: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "i");
  if (pattern.test(question)) return question.replace(pattern, sku);
  return `Why should we reorder ${sku} and from which supplier?`;
}

async function resolveSku(
  ctx: PresentContext,
  query: string,
): Promise<{ ok: true; sku: string; name: string } | { ok: false; response: AskResponseDto }> {
  const hits = dedupeHits(await ctx.dataPort.searchSkuCandidates(ctx.tenantId, query, 8));
  const needle = query.trim().toLowerCase();
  const exact = hits.filter((hit) => hit.exactSku || hit.sku.toLowerCase() === needle);
  const pool = exact.length > 1 ? exact : exact.length === 1 ? exact : hits.length > 1 ? hits : [];
  if (exact.length === 1) {
    const hit = exact[0];
    if (hit) return { ok: true, sku: hit.sku, name: hit.name };
  }
  if (pool.length > 1) {
    const candidates = pool.slice(0, 5).map((hit) => ({
      code: hit.sku,
      label: hit.name || hit.sku,
      kind: "sku" as const,
      suggestedQuestion: rewriteQuestion(ctx.question, query, hit.sku),
    }));
    return {
      ok: false,
      response: clarification(
        ctx,
        `More than one product matches "${query}". Choose a SKU to continue.`,
        candidates,
      ),
    };
  }
  const only = hits[0];
  if (!only) {
    return {
      ok: false,
      response: unsupported(ctx, `No product matched "${query}". Try a SKU code or one of the questions below.`),
    };
  }
  return { ok: true, sku: only.sku, name: only.name };
}

async function loadItemMap(ctx: PresentContext): Promise<Map<string, InventoryListItemDto>> {
  const items = await ctx.dataPort.listAllSnapshotItems(ctx.tenantId);
  const bySku = new Map<string, InventoryListItemDto>();
  for (const item of items) bySku.set(item.sku.toUpperCase(), item);
  return bySku;
}

async function presentComparison(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "sku_comparison") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const resolved: { sku: string; name: string }[] = [];
  for (const query of ctx.intent.skuQueries) {
    const match = await resolveSku(ctx, query);
    if (!match.ok) return match.response;
    resolved.push(match);
  }
  const bySku = await loadItemMap(ctx);
  const items: InventoryListItemDto[] = [];
  for (const match of resolved) {
    const item = bySku.get(match.sku.toUpperCase());
    if (!item) {
      return unsupported(ctx, `No snapshot row matched "${match.sku}". Try one of the questions below.`);
    }
    items.push(item);
  }
  const rows = items.map((item) => {
    const base = skuRow(item, ctx.snapshot.asOfDate);
    return {
      ...base,
      cells: {
        sku: item.sku,
        name: item.name,
        availableUnits: item.availableUnits,
        daysOfSupply: formatDos(item.daysOfSupply),
        firstDeficitDay: item.firstDeficitDay,
        exposure30dCents: item.exposure30dCents,
        excessValueCents: item.excessValueCents,
        action: item.recommendedAction,
        recommendedQtyUnits: item.recommendedQtyUnits,
        supplierCode: item.recommendedSupplierCode,
        orderCashCents: item.recommendedOrderCashCents,
      },
    };
  });
  return finishAnswer(ctx, {
    headline: `Side-by-side snapshot for ${items.map((item) => item.sku).join(", ")}.`,
    appliedFilters: items.map((item) => `sku: ${item.sku}`),
    reasoningSteps: [
      `Compared ${items.length} SKUs from the same snapshot ${ctx.snapshot.asOfDate}.`,
      "Each column is that SKU's own metric. Contribution exposure and excess cash are shown separately and are not added together.",
    ],
    summaryMetrics: items.flatMap((item) => [
      { label: `${item.sku} 30d exposure`, value: formatCurrencyCents(item.exposure30dCents) },
      { label: `${item.sku} excess cash`, value: formatCurrencyCents(item.excessValueCents), note: "At standard cost" },
    ]),
    totalMatchCount: items.length,
    columns: [
      { key: "sku", label: "SKU", align: "left", kind: "text" },
      { key: "name", label: "Product", align: "left", kind: "text" },
      { key: "availableUnits", label: "Available", align: "right", kind: "number" },
      { key: "daysOfSupply", label: "DOS", align: "right", kind: "text" },
      { key: "firstDeficitDay", label: "Deficit Day", align: "right", kind: "number" },
      { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
      { key: "excessValueCents", label: "Excess at Std Cost", align: "right", kind: "currency" },
      { key: "action", label: "Action", align: "left", kind: "badge" },
      { key: "recommendedQtyUnits", label: "Qty", align: "right", kind: "number" },
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "orderCashCents", label: "Order Cash", align: "right", kind: "currency" },
    ],
    rows,
    assumptions: ["Days of supply is blank of demand when the 28-day forecast is zero, shown as “No forecast demand”."],
  });
}

async function presentReorder(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "reorder_explanation") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const match = await resolveSku(ctx, ctx.intent.skuQuery);
  if (!match.ok) return match.response;
  const detail = await ctx.dataPort.getSkuDetail(ctx.tenantId, match.sku);
  if (!detail) {
    return unsupported(ctx, `No planning detail is available for ${match.sku}. Try one of the questions below.`);
  }
  return finishReorder(ctx, detail);
}

function finishReorder(ctx: PresentContext, detail: SkuDetailDto): AskResponseDto {
  const summary = detail.summary;
  const steps = [
    ...detail.recommendationRationale,
    ...detail.channelForecasts.map(
      (channel) =>
        `${channel.channel} velocity method ${channel.velocityMethod}; 30-day forecast ${formatUnits(channel.forecast30dUnits)} units; trend ${channel.trendApplied ? "applied" : "not applied"}.`,
    ),
  ];
  return finishAnswer(ctx, {
    headline: detail.recommendationHeadline,
    appliedFilters: [
      `sku: ${summary.sku}`,
      `action: ${summary.recommendedAction}`,
      `supplier: ${summary.recommendedSupplierCode}`,
      `qty: ${summary.recommendedQtyUnits}`,
    ],
    reasoningSteps: steps,
    summaryMetrics: [
      { label: "Available", value: `${formatUnits(summary.availableUnits)} units` },
      { label: "ROP", value: `${formatUnits(summary.reorderPointUnits)} units` },
      { label: "Safety Stock", value: `${formatUnits(summary.safetyStockUnits)} units` },
      { label: "DOS", value: formatDos(summary.daysOfSupply) },
      { label: "Recommended Order Cash", value: formatCurrencyCents(summary.recommendedOrderCashCents) },
    ],
    totalMatchCount: detail.supplierOptions.length,
    columns: [
      { key: "supplier", label: "Supplier", align: "left", kind: "text" },
      { key: "mode", label: "Mode", align: "left", kind: "badge" },
      { key: "variant", label: "Variant", align: "left", kind: "text" },
      { key: "qty", label: "Qty", align: "right", kind: "number" },
      { key: "arrival", label: "Arrival", align: "left", kind: "date" },
      { key: "otd", label: "OTD (n/d)", align: "right", kind: "text" },
      { key: "orderCashCents", label: "Order Cash", align: "right", kind: "currency" },
      { key: "decisionCostCents", label: "Decision Cost", align: "right", kind: "currency" },
      { key: "recommended", label: "Recommended", align: "left", kind: "badge" },
      { key: "tradeOff", label: "Trade-off", align: "left", kind: "text" },
    ],
    rows: detail.supplierOptions.map((option) => ({
      rowId: `option:${option.optionId}`,
      href: `/skus/${summary.sku}`,
      sourceRef: sourceRef("sku_metrics", `${summary.sku}:${option.optionId}`, ctx.snapshot.asOfDate),
      cells: {
        supplier: `${option.supplierCode} ${option.supplierName}`,
        mode: option.mode,
        variant: option.variant,
        qty: option.orderQtyUnits,
        arrival: option.arrivalDate,
        otd: formatOtd(option.otdRate, option.otdNumerator, option.otdDenominator),
        orderCashCents: option.orderCashCents,
        decisionCostCents: option.totalDecisionCostCents,
        recommended: option.isRecommended ? "Recommended" : "Alternative",
        tradeOff: option.tradeOffSummary,
      },
    })),
    assumptions: [
      ...detail.policyAssumptions,
      "Order cash is the supplier bill (tier unit cost × quantity + freight), kept separate from contribution exposure.",
    ],
  });
}

interface DelayRow {
  readonly facts: ProductPlanningFacts;
  readonly sim: SupplierDelaySimulation;
}

function runSimulation(
  facts: ProductPlanningFacts,
  supplierCode: string | undefined,
  extraDelayDays: number,
  horizonDays: number,
  asOfDate: string,
): SupplierDelaySimulation | null {
  try {
    return simulateSupplierDelay(facts, supplierCode, extraDelayDays, horizonDays, asOfDate, DEFAULT_POLICY);
  } catch {
    return null;
  }
}

async function presentDelay(ctx: PresentContext): Promise<AskResponseDto> {
  if (ctx.intent.intent !== "delay_sensitivity") return unsupported(ctx, GENERIC_UNSUPPORTED);
  const intent = ctx.intent;
  let factsList: ProductPlanningFacts[] = [];
  if (intent.skuQuery) {
    const match = await resolveSku(ctx, intent.skuQuery);
    if (!match.ok) return match.response;
    const facts = await ctx.dataPort.loadProductFactsBySku(ctx.tenantId, match.sku, ctx.snapshot.asOfDate);
    if (!facts) {
      return unsupported(ctx, `No planning facts are available for ${match.sku}. Try one of the questions below.`);
    }
    factsList = [facts];
  } else if (intent.supplierCode) {
    factsList = [...(await ctx.dataPort.loadProductFactsForSupplier(ctx.tenantId, intent.supplierCode, ctx.snapshot.asOfDate))];
  }
  if (factsList.length === 0) {
    return unsupported(
      ctx,
      "No products with planning facts matched that supplier in the current snapshot. Try one of the questions below.",
    );
  }

  const sims: DelayRow[] = [];
  for (const facts of new Map(factsList.map((item) => [item.sku, item])).values()) {
    const sim = runSimulation(facts, intent.supplierCode, intent.extraDelayDays, intent.horizonDays, ctx.snapshot.asOfDate);
    if (!sim) {
      return unsupported(ctx, "The delay simulation could not be completed for that product. Try one of the questions below.");
    }
    sims.push({ facts, sim });
  }

  const ranked = [...sims].sort((a, b) => {
    if (a.sim.newlyExposed !== b.sim.newlyExposed) return a.sim.newlyExposed ? -1 : 1;
    if (a.sim.deltaExposureCents !== b.sim.deltaExposureCents) return b.sim.deltaExposureCents - a.sim.deltaExposureCents;
    return a.facts.sku.localeCompare(b.facts.sku);
  });
  const page = ranked.slice(0, intent.limit);
  const affected = sims.filter((row) => row.sim.affectedPoNumbers.length > 0).length;
  const newly = sims.filter((row) => row.sim.newlyExposed).length;
  let extraUnmet = 0;
  let incremental = 0;
  for (const row of sims) {
    extraUnmet += row.sim.deltaUnmetUnits;
    incremental += row.sim.deltaExposureCents;
  }
  const subject = intent.supplierCode ?? intent.skuQuery ?? "the open purchase orders";
  const headline =
    newly > 0
      ? `Delaying ${subject} by ${intent.extraDelayDays} days newly exposes ${newly} SKU${newly === 1 ? "" : "s"} inside ${intent.horizonDays} days.`
      : `Delaying ${subject} by ${intent.extraDelayDays} days does not newly expose a SKU inside ${intent.horizonDays} days.`;

  return finishAnswer(ctx, {
    headline: `${headline} Shifted credible receipts for ${affected} SKU${affected === 1 ? "" : "s"}.`,
    appliedFilters: [
      ...(intent.supplierCode ? [`supplier: ${intent.supplierCode}`] : []),
      ...(intent.skuQuery ? [`sku: ${intent.skuQuery}`] : []),
      `extraDelayDays: ${intent.extraDelayDays}`,
      `horizon: ${intent.horizonDays} days`,
      "read-only simulation",
    ],
    reasoningSteps: [
      `Shifted credible open PO lines by +${intent.extraDelayDays} days and recomputed projected balance in memory.`,
      `Compared first deficit day, unmet units, and contribution exposure through day ${intent.horizonDays}.`,
      "Receipts post before demand. A zero closing balance is not a deficit.",
      READ_ONLY_NOTE,
    ],
    summaryMetrics: [
      { label: "Affected SKUs", value: String(affected) },
      { label: `Newly Exposed in ${intent.horizonDays}d`, value: String(newly) },
      { label: "Extra Unmet Units", value: formatUnits(extraUnmet) },
      { label: "Incremental Exposure", value: formatCurrencyCents(incremental, { signed: true, showCents: true }) },
    ],
    totalMatchCount: ranked.length,
    columns: [
      { key: "sku", label: "SKU", align: "left", kind: "text" },
      { key: "name", label: "Product", align: "left", kind: "text" },
      { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
      { key: "baselineDeficitDay", label: "Baseline Deficit Day", align: "right", kind: "number" },
      { key: "delayedDeficitDay", label: "Delayed Deficit Day", align: "right", kind: "number" },
      { key: "newlyExposed", label: "Newly Exposed", align: "left", kind: "badge" },
      { key: "extraUnmetUnits", label: "Extra Unmet Units", align: "right", kind: "number" },
      { key: "incrementalExposureCents", label: "Incremental Exposure", align: "right", kind: "currency" },
      { key: "affectedPos", label: "Affected POs", align: "left", kind: "text" },
    ],
    rows: page.map((row) => ({
      rowId: `delay:${row.facts.sku}:${row.sim.supplierCode ?? "all"}`,
      href: `/skus/${row.facts.sku}`,
      sourceRef: sourceRef("planning.simulateSupplierDelay", row.facts.sku, ctx.snapshot.asOfDate),
      cells: {
        sku: row.facts.sku,
        name: row.facts.name,
        supplierCode: row.sim.supplierCode ?? "All suppliers",
        baselineDeficitDay: row.sim.baselineFirstDeficitDay,
        delayedDeficitDay: row.sim.delayedFirstDeficitDay,
        newlyExposed: row.sim.newlyExposed ? "Newly exposed" : "Not new",
        extraUnmetUnits: row.sim.deltaUnmetUnits,
        incrementalExposureCents: row.sim.deltaExposureCents,
        affectedPos: row.sim.affectedPoNumbers.length > 0 ? row.sim.affectedPoNumbers.join(", ") : "None",
      },
    })),
    assumptions: [
      READ_ONLY_NOTE,
      intent.supplierCode
        ? "Each SKU simulation shifts the selected supplier's credible open PO lines."
        : "Each SKU simulation shifts credible open PO lines from all suppliers together.",
    ],
  });
}

export async function presentAnswer(ctx: PresentContext): Promise<AskResponseDto> {
  switch (ctx.intent.intent) {
    case "unsupported":
      return unsupported(ctx, unsupportedMessage(ctx));
    case "stockouts":
      return presentStockouts(ctx);
    case "excess_cash":
      return presentExcess(ctx);
    case "supplier_reliability":
      return presentSuppliers(ctx);
    case "channel_performance":
      return presentChannel(ctx);
    case "sku_comparison":
      return presentComparison(ctx);
    case "reorder_explanation":
      return presentReorder(ctx);
    case "delay_sensitivity":
      return presentDelay(ctx);
    default: {
      const _exhaustive: never = ctx.intent;
      void _exhaustive;
      return unsupported(ctx, GENERIC_UNSUPPORTED);
    }
  }
}
