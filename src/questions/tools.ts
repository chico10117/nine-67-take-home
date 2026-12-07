import { z } from "zod";
import type { AskColumn, AskMetric, AskRow } from "@/contracts/ask";
import {
  CATEGORY_CODES,
  DEFAULT_POLICY,
  POLICY_VERSION,
  PRIORITY_REASONS,
  RECOMMENDED_ACTIONS,
  type CategoryCode,
  type PriorityReason,
  type RecommendedAction,
} from "@/contracts/constants";
import {
  InventorySortKeySchema,
  SkuCodeSchema,
  SupplierCodeSchema,
  type DailyBalancePointDto,
  type InventoryListItemDto,
  type InventoryListQuery,
  type InventorySortKey,
  type ProductPlanningFacts,
  type SimulateRequest,
  type SimulateResponseDto,
  type SkuDetailDto,
  type SnapshotSummaryDto,
  type SupplierOptionDto,
} from "@/contracts/inventory";
import {
  ACTION_LABELS,
  REASON_LABELS,
  formatCurrencyCents,
  formatDecimal,
  formatDos,
  formatOtd,
  formatPercent,
  formatShortDate,
  formatUnits,
} from "@/lib/format";
import { simulateProduct, simulateSupplierDelay, type SupplierDelaySimulation } from "@/planning";
import { categoryLabel } from "@/questions/allowlist";
import type { AskDataPort } from "@/questions/types";

// ─────────────────────────────── Shared types ───────────────────────────────

/** Verifiable rows extracted straight from a tool's PostgreSQL / planning result. */
export interface EvidenceTable {
  readonly columns: AskColumn[];
  readonly rows: AskRow[];
  readonly totalMatchCount: number;
  readonly totalIsTruncated?: boolean;
  readonly summaryMetrics: AskMetric[];
  readonly appliedFilters: string[];
}

export interface ToolOutcome {
  /** JSON-serializable result returned to the model as `function_call_output`. */
  readonly output: unknown;
  readonly summary: string;
  readonly rowCount: number | null;
  readonly sql?: string | null;
  readonly evidence?: EvidenceTable;
}

export interface ToolContext {
  readonly tenantId: string;
  readonly snapshot: SnapshotSummaryDto;
  readonly dataPort: AskDataPort;
  /** Memoized `listAllSnapshotItems` (one DB read per assistant turn). */
  readonly items: () => Promise<readonly InventoryListItemDto[]>;
}

export interface ToolSpec {
  readonly name: string;
  /** Streaming status pill text shown while the tool runs. */
  readonly status: string;
  /** Short label shown in the reasoning & tool trace. */
  readonly label: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly execute: (args: unknown, ctx: ToolContext) => Promise<ToolOutcome>;
}

/** OpenAI Responses API function tool definition. */
export interface ResponsesFunctionTool {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly strict: false;
}

export const TOOL_OUTPUT_MAX_CHARS = 16_000;

// ─────────────────────────────── Helpers ───────────────────────────────

const usd = (cents: number): string => formatCurrencyCents(cents);
const usdCompact = (cents: number): string => formatCurrencyCents(cents, { compact: true });
const date = (iso: string | null): string | null => (iso ? formatShortDate(iso) : null);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function supplierHref(code: string): string {
  return `/suppliers?supplier=${encodeURIComponent(code)}`;
}

function sourceRef(kind: string, id: string, asOfDate: string): string {
  return `${kind}:${id}@${asOfDate}`;
}

/** Models sometimes send `null` for omitted optionals; treat it as "not provided". */
function dropNulls(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && entry !== "") out[key] = entry;
  }
  return out;
}

function invalidArgs(error: z.ZodError): ToolOutcome {
  const issues = error.issues.slice(0, 4).map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`);
  return { output: { error: "invalid_arguments", issues }, summary: "Rejected invalid tool arguments", rowCount: null };
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncatedPreviewJson(raw: string, maxBytes: number): string {
  const envelope = '{"truncatedForContext":true,"preview":""}';
  const budget = Math.max(0, maxBytes - utf8Bytes(envelope));
  let lo = 0;
  let hi = Math.min(raw.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = JSON.stringify({ truncatedForContext: true, preview: raw.slice(0, mid) });
    if (utf8Bytes(candidate) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return JSON.stringify({ truncatedForContext: true, preview: raw.slice(0, lo) });
}

/** Caps a tool output strictly at `maxBytes` UTF-8 bytes by halving its largest array until the JSON fits. */
export function capToolOutput(output: unknown, maxBytes = TOOL_OUTPUT_MAX_CHARS): string {
  let json = JSON.stringify(output);
  if (utf8Bytes(json) <= maxBytes) return json;
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return truncatedPreviewJson(json, maxBytes);
  }
  const copy: Record<string, unknown> = { ...(output as Record<string, unknown>), truncatedForContext: true };
  for (let guard = 0; guard < 24 && utf8Bytes(json) > maxBytes; guard += 1) {
    let largestKey: string | null = null;
    let largestLength = 1;
    for (const [key, value] of Object.entries(copy)) {
      if (Array.isArray(value) && value.length > largestLength) {
        largestKey = key;
        largestLength = value.length;
      }
    }
    if (largestKey === null) break;
    const array = copy[largestKey] as unknown[];
    copy[largestKey] = array.slice(0, Math.max(1, Math.floor(array.length / 2)));
    json = JSON.stringify(copy);
  }
  if (utf8Bytes(json) > maxBytes) {
    return truncatedPreviewJson(json, maxBytes);
  }
  return json;
}

const ReasonSchema = z.enum(PRIORITY_REASONS);
const ActionSchema = z.enum(RECOMMENDED_ACTIONS);
const CategorySchema = z.enum(CATEGORY_CODES);
const ChannelFilterSchema = z.enum(["all", "retail", "dtc"]);
const SupplierArg = SupplierCodeSchema.transform((code) => code.toUpperCase());

interface ItemFilters {
  readonly q?: string;
  readonly reason?: PriorityReason;
  readonly action?: RecommendedAction;
  readonly category?: CategoryCode;
  readonly supplierCode?: string;
  readonly channel?: "all" | "retail" | "dtc";
  readonly onlyActionable?: boolean;
}

/** Same semantics as `listInventory` SQL: reason matches the primary reason or a secondary flag. */
function matchesFilters(item: InventoryListItemDto, filters: ItemFilters): boolean {
  if (filters.reason) {
    const hit = item.primaryReason === filters.reason
      || (filters.reason !== "healthy" && item.secondaryFlags.includes(filters.reason));
    if (!hit) return false;
  }
  if (filters.action && item.recommendedAction !== filters.action) return false;
  if (filters.category && item.category !== filters.category) return false;
  if (filters.supplierCode && item.primarySupplierCode.toUpperCase() !== filters.supplierCode.toUpperCase()) return false;
  if (filters.channel && filters.channel !== "all" && item.primaryChannel !== filters.channel) return false;
  if (filters.onlyActionable && !(item.priorityScore > 0)) return false;
  if (filters.q) {
    const needle = filters.q.trim().toLowerCase();
    const haystack = [item.sku, item.name, item.primarySupplierCode, item.primarySupplierName].map((v) => v.toLowerCase());
    if (!haystack.some((value) => value.includes(needle))) return false;
  }
  return true;
}

function filterLabels(filters: ItemFilters): string[] {
  const labels: string[] = [];
  if (filters.q) labels.push(`search: ${filters.q}`);
  if (filters.reason) labels.push(`reason: ${filters.reason}`);
  if (filters.action) labels.push(`action: ${filters.action}`);
  if (filters.category) labels.push(`category: ${categoryLabel(filters.category)}`);
  if (filters.supplierCode) labels.push(`supplier: ${filters.supplierCode}`);
  if (filters.channel && filters.channel !== "all") labels.push(`channel: ${filters.channel}`);
  if (filters.onlyActionable) labels.push("actionable only");
  return labels;
}

function sortValue(item: InventoryListItemDto, key: InventorySortKey): number | string | null {
  switch (key) {
    case "priority_score": return item.priorityScore;
    case "first_deficit_day": return item.firstDeficitDay;
    case "exposure_30d": return item.exposure30dCents;
    case "excess_value": return item.excessValueCents;
    case "days_of_supply": return item.daysOfSupply;
    case "available_units": return item.availableUnits;
    case "sku": return item.sku;
  }
}

function sortItems(items: readonly InventoryListItemDto[], key: InventorySortKey, dir: "asc" | "desc"): InventoryListItemDto[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va !== vb) {
      if (va === null) return 1;
      if (vb === null) return -1;
      if (typeof va === "string" && typeof vb === "string") return sign * va.localeCompare(vb);
      if (typeof va === "number" && typeof vb === "number") return sign * (va - vb);
    }
    if (a.priorityScore !== b.priorityScore) return b.priorityScore - a.priorityScore;
    const da = a.firstDeficitDay ?? Number.MAX_SAFE_INTEGER;
    const db = b.firstDeficitDay ?? Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    return a.sku.localeCompare(b.sku);
  });
}

function compactItem(item: InventoryListItemDto) {
  return {
    sku: item.sku,
    name: item.name,
    category: item.categoryLabel,
    primarySupplierCode: item.primarySupplierCode,
    primaryChannel: item.primaryChannel,
    primaryReason: item.primaryReason,
    secondaryFlags: item.secondaryFlags,
    priorityScore: item.priorityScoreRounded,
    firstDeficitDate: date(item.firstDeficitDate),
    firstDeficitDay: item.firstDeficitDay,
    actionDeadline: date(item.actionDeadlineDate),
    daysOfSupply: formatDos(item.daysOfSupply),
    availableUnits: item.availableUnits,
    forecast30dUnits: Math.round(item.forecast30dUnits),
    exposure30d: usd(item.exposure30dCents),
    excessUnits: item.excessUnits,
    excessCashAtStandardCost: usd(item.excessValueCents),
    lateUnits: item.lateUnits,
    oldestDaysLate: item.oldestDaysLate,
    recommendedAction: item.recommendedAction,
    recommendedQtyUnits: item.recommendedQtyUnits,
    recommendedSupplierCode: item.recommendedSupplierCode,
    recommendedMode: item.recommendedMode,
    recommendedOrderCash: usd(item.recommendedOrderCashCents),
    reasonSummary: item.reasonSummary,
  };
}

const INVENTORY_COLUMNS: AskColumn[] = [
  { key: "sku", label: "SKU", align: "left", kind: "text" },
  { key: "name", label: "Product", align: "left", kind: "text" },
  { key: "reason", label: "Primary Reason", align: "left", kind: "text" },
  { key: "firstDeficitDate", label: "First Deficit", align: "left", kind: "date" },
  { key: "availableUnits", label: "Available", align: "right", kind: "number" },
  { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
  { key: "excessValueCents", label: "Excess Cash", align: "right", kind: "currency" },
  { key: "action", label: "Suggested Action", align: "left", kind: "badge" },
];

function inventoryRow(item: InventoryListItemDto, asOfDate: string): AskRow {
  return {
    rowId: `sku:${item.sku}`,
    href: `/skus/${item.sku}`,
    sourceRef: sourceRef("sku_metrics", item.sku, asOfDate),
    cells: {
      sku: item.sku,
      name: item.name,
      reason: REASON_LABELS[item.primaryReason],
      firstDeficitDate: item.firstDeficitDate,
      availableUnits: item.availableUnits,
      exposure30dCents: item.exposure30dCents,
      excessValueCents: item.excessValueCents,
      action: item.recommendedAction,
    },
  };
}

// ─────────────────────────────── 1. get_snapshot_overview ───────────────────────────────

async function getSnapshotOverview(_args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const s = ctx.snapshot;
  const output = {
    company: s.companyName,
    asOfDate: date(s.asOfDate),
    policyVersion: s.policyVersion,
    totalSkus: s.totalSkus,
    totalSuppliers: s.totalSuppliers,
    actionableSkus: s.actionableSkusCount,
    stockoutRisk30dSkus: s.stockout30dCount,
    excessSkus: s.excessSkusCount,
    lateSupplierSkus: s.lateSupplierSkusCount,
    ropTriggerSkus: s.ropTriggerCount,
    healthySkus: s.healthySkusCount,
    exposure30d: usd(s.exposure30dCents),
    exposure30dCents: s.exposure30dCents,
    excessCashTiedUpAtStandardCost: usd(s.excessCashCents),
    excessCashCents: s.excessCashCents,
    currentInventoryValue: usd(s.currentInventoryValueCents),
    avgDailyInventoryValue: usd(s.avgDailyInventoryValueCents),
    annualInventoryTurns: Math.round(s.annualInventoryTurns * 100) / 100,
    inventoryDaysOnHand: Math.round(s.inventoryDaysOnHand * 10) / 10,
    openOverduePoLines: s.openOverduePoLinesCount,
    suppliersWithOverduePos: s.overdueSupplierCount,
    annualNetSales: usdCompact(s.annualNetSalesCents),
    annualNetSalesCents: s.annualNetSalesCents,
    annualGrossMarginPct: formatPercent(s.annualGrossMarginPct, 2),
    channels: s.channels.map((channel) => ({
      channel: channel.channel,
      netSales: usdCompact(channel.netSalesCents),
      grossMarginPct: formatPercent(channel.grossMarginPct, 2),
      contributionMarginPct: formatPercent(channel.contributionMarginPct, 2),
      unmetUnits: channel.unmetUnits,
    })),
    note: "30-day contribution exposure and excess cash are different measures and must never be added together.",
  };
  return {
    output,
    summary: `${s.stockout30dCount} stockout-risk SKUs · ${usd(s.exposure30dCents)} 30d exposure · ${usd(s.excessCashCents)} excess`,
    rowCount: null,
    evidence: {
      columns: [],
      rows: [],
      totalMatchCount: 0,
      appliedFilters: [`snapshot: ${s.asOfDate}`, `policy: ${s.policyVersion}`],
      summaryMetrics: [
        { label: "30d Stockout Risk", value: `${s.stockout30dCount} SKUs` },
        { label: "30d Contribution Exposure", value: usd(s.exposure30dCents), note: "Potential EBITDA sensitivity" },
        { label: "Excess Cash Tied Up", value: usd(s.excessCashCents), note: "At standard cost · never summed with exposure" },
        { label: "Overdue PO Lines", value: String(s.openOverduePoLinesCount), note: `${plural(s.overdueSupplierCount, "supplier")}` },
      ],
    },
  };
}

// ─────────────────────────────── 2. query_inventory ───────────────────────────────

const QueryInventoryArgs = z.object({
  q: z.string().trim().min(1).max(80).optional(),
  reason: ReasonSchema.optional(),
  action: ActionSchema.optional(),
  category: CategorySchema.optional(),
  supplierCode: SupplierArg.optional(),
  channel: ChannelFilterSchema.default("all"),
  onlyActionable: z.boolean().default(false),
  sortBy: InventorySortKeySchema.default("priority_score"),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
  limit: z.number().int().min(1).max(25).default(10),
});

async function queryInventory(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = QueryInventoryArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const a = parsed.data;
  let totalMatching: number;
  let exposure: number;
  let excess: number;
  let page: InventoryListItemDto[];
  if (ctx.dataPort.listInventory) {
    const query: InventoryListQuery = {
      ...(a.q ? { q: a.q } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
      ...(a.action ? { action: a.action } : {}),
      ...(a.category ? { category: a.category } : {}),
      ...(a.supplierCode ? { supplierCode: a.supplierCode } : {}),
      channel: a.channel,
      onlyActionable: a.onlyActionable,
      sortBy: a.sortBy,
      sortDir: a.sortDir,
      page: 1,
      pageSize: a.limit,
    };
    const result = await ctx.dataPort.listInventory(ctx.tenantId, query);
    totalMatching = result.totalMatching;
    exposure = result.filteredExposure30dCents;
    excess = result.filteredExcessCashCents;
    page = result.items;
  } else {
    const matched = sortItems((await ctx.items()).filter((item) => matchesFilters(item, a)), a.sortBy, a.sortDir);
    totalMatching = matched.length;
    exposure = matched.reduce((sum, item) => sum + item.exposure30dCents, 0);
    excess = matched.reduce((sum, item) => sum + item.excessValueCents, 0);
    page = matched.slice(0, a.limit);
  }
  const filters = filterLabels(a);
  return {
    output: {
      totalMatching,
      returned: page.length,
      filteredExposure30d: usd(exposure),
      filteredExposure30dCents: exposure,
      filteredExcessCashAtStandardCost: usd(excess),
      filteredExcessCashCents: excess,
      sortedBy: `${a.sortBy} ${a.sortDir}`,
      appliedFilters: filters,
      items: page.map(compactItem),
    },
    summary: `${plural(totalMatching, "SKU")} matched · ${usd(exposure)} 30d exposure · ${usd(excess)} excess`,
    rowCount: totalMatching,
    evidence: {
      columns: INVENTORY_COLUMNS,
      rows: page.map((item) => inventoryRow(item, ctx.snapshot.asOfDate)),
      totalMatchCount: totalMatching,
      appliedFilters: [...filters, `sort: ${a.sortBy} ${a.sortDir}`],
      summaryMetrics: [
        { label: "Matching SKUs", value: String(totalMatching) },
        { label: "30d Exposure (filtered)", value: usd(exposure) },
        { label: "Excess Cash (filtered)", value: usd(excess), note: "At standard cost" },
      ],
    },
  };
}

// ─────────────────────────────── 3. aggregate_inventory ───────────────────────────────

export const AggregateInventoryArgs = z.object({
  groupBy: z.enum(["category", "supplier", "channel", "primary_reason", "recommended_action"]),
  reason: ReasonSchema.optional(),
  action: ActionSchema.optional(),
  category: CategorySchema.optional(),
  channel: ChannelFilterSchema.optional(),
  supplierCode: SupplierArg.optional(),
});
export type AggregateInventoryInput = z.input<typeof AggregateInventoryArgs>;

export interface AggregateGroup {
  readonly key: string;
  readonly label: string;
  readonly skuCount: number;
  readonly exposure30dCents: number;
  readonly excessValueCents: number;
  readonly excessUnits: number;
  readonly lateUnits: number;
  readonly availableUnits: number;
  readonly recommendedOrderCashCents: number;
}

export interface AggregateResult {
  readonly groupBy: z.infer<typeof AggregateInventoryArgs>["groupBy"];
  readonly matchedSkus: number;
  readonly groups: AggregateGroup[];
  readonly totals: Omit<AggregateGroup, "key" | "label">;
}

type MutableAggregateTotals = { -readonly [K in keyof Omit<AggregateGroup, "key" | "label">]: number };

/** Exact pure rollup over every snapshot SKU (no pagination, integer cents). */
export function aggregateInventory(items: readonly InventoryListItemDto[], input: AggregateInventoryInput): AggregateResult {
  const args = AggregateInventoryArgs.parse(input);
  const matched = items.filter((item) => matchesFilters(item, args));
  const groups = new Map<string, { label: string; acc: MutableAggregateTotals }>();
  const empty = (): MutableAggregateTotals => ({
    skuCount: 0, exposure30dCents: 0, excessValueCents: 0, excessUnits: 0, lateUnits: 0, availableUnits: 0,
    recommendedOrderCashCents: 0,
  });
  const totals = empty();
  for (const item of matched) {
    let key: string;
    let label: string;
    switch (args.groupBy) {
      case "category": key = item.category; label = item.categoryLabel; break;
      case "supplier": key = item.primarySupplierCode; label = `${item.primarySupplierCode} · ${item.primarySupplierName}`; break;
      case "channel": key = item.primaryChannel; label = item.primaryChannel; break;
      case "primary_reason": key = item.primaryReason; label = REASON_LABELS[item.primaryReason]; break;
      case "recommended_action": key = item.recommendedAction; label = ACTION_LABELS[item.recommendedAction]; break;
    }
    const entry = groups.get(key) ?? { label, acc: empty() };
    for (const target of [entry.acc, totals]) {
      target.skuCount += 1;
      target.exposure30dCents += item.exposure30dCents;
      target.excessValueCents += item.excessValueCents;
      target.excessUnits += item.excessUnits;
      target.lateUnits += item.lateUnits;
      target.availableUnits += item.availableUnits;
      target.recommendedOrderCashCents += item.recommendedOrderCashCents;
    }
    groups.set(key, entry);
  }
  const list = [...groups.entries()].map(([key, { label, acc }]) => ({ key, label, ...acc }));
  list.sort((a, b) => b.exposure30dCents - a.exposure30dCents || b.excessValueCents - a.excessValueCents
    || a.key.localeCompare(b.key));
  return { groupBy: args.groupBy, matchedSkus: matched.length, groups: list, totals };
}

async function aggregateInventoryTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = AggregateInventoryArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const result = aggregateInventory(await ctx.items(), parsed.data);
  const filters = filterLabels(parsed.data);
  return {
    output: {
      groupBy: result.groupBy,
      matchedSkus: result.matchedSkus,
      appliedFilters: filters,
      totals: {
        skuCount: result.totals.skuCount,
        exposure30d: usd(result.totals.exposure30dCents),
        exposure30dCents: result.totals.exposure30dCents,
        excessCashAtStandardCost: usd(result.totals.excessValueCents),
        excessCashCents: result.totals.excessValueCents,
        excessUnits: result.totals.excessUnits,
        lateUnits: result.totals.lateUnits,
        availableUnits: result.totals.availableUnits,
        recommendedOrderCash: usd(result.totals.recommendedOrderCashCents),
      },
      groups: result.groups.map((group) => ({
        group: group.label,
        key: group.key,
        skuCount: group.skuCount,
        exposure30d: usd(group.exposure30dCents),
        exposure30dCents: group.exposure30dCents,
        excessCashAtStandardCost: usd(group.excessValueCents),
        excessCashCents: group.excessValueCents,
        excessUnits: group.excessUnits,
        lateUnits: group.lateUnits,
        availableUnits: group.availableUnits,
        recommendedOrderCash: usd(group.recommendedOrderCashCents),
      })),
    },
    summary: `${plural(result.groups.length, "group")} by ${result.groupBy} across ${plural(result.matchedSkus, "SKU")}`,
    rowCount: result.groups.length,
    evidence: {
      columns: [
        { key: "group", label: "Group", align: "left", kind: "text" },
        { key: "skuCount", label: "SKUs", align: "right", kind: "number" },
        { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
        { key: "excessValueCents", label: "Excess Cash", align: "right", kind: "currency" },
        { key: "excessUnits", label: "Excess Units", align: "right", kind: "number" },
        { key: "lateUnits", label: "Late Units", align: "right", kind: "number" },
        { key: "recommendedOrderCashCents", label: "Rec. Order Cash", align: "right", kind: "currency" },
      ],
      rows: result.groups.map((group) => ({
        rowId: `agg:${result.groupBy}:${group.key}`,
        ...(result.groupBy === "supplier" ? { href: supplierHref(group.key) } : {}),
        sourceRef: sourceRef("sku_metrics.rollup", group.key, ctx.snapshot.asOfDate),
        cells: {
          group: group.label,
          skuCount: group.skuCount,
          exposure30dCents: group.exposure30dCents,
          excessValueCents: group.excessValueCents,
          excessUnits: group.excessUnits,
          lateUnits: group.lateUnits,
          recommendedOrderCashCents: group.recommendedOrderCashCents,
        },
      })),
      totalMatchCount: result.groups.length,
      appliedFilters: [`group by: ${result.groupBy}`, ...filters],
      summaryMetrics: [
        { label: "SKUs Rolled Up", value: String(result.matchedSkus) },
        { label: "30d Exposure", value: usd(result.totals.exposure30dCents) },
        { label: "Excess Cash", value: usd(result.totals.excessValueCents), note: "At standard cost" },
      ],
    },
  };
}

// ─────────────────────────────── 4. get_sku_detail ───────────────────────────────

const SkuDetailArgs = z.object({ sku: z.string().trim().min(2).max(80) });

function balanceMilestones(balance: readonly DailyBalancePointDto[], firstDeficitDay: number | null) {
  const wanted = new Set([1, 7, 14, 30]);
  if (firstDeficitDay !== null) wanted.add(firstDeficitDay);
  let minWithin30: DailyBalancePointDto | null = null;
  for (const point of balance) {
    if (point.dayIndex <= 30 && (minWithin30 === null || point.closingUnits < minWithin30.closingUnits)) minWithin30 = point;
    if (point.poNumbersArriving.length > 0 && point.dayIndex <= 90) wanted.add(point.dayIndex);
  }
  if (minWithin30) wanted.add(minWithin30.dayIndex);
  return balance
    .filter((point) => wanted.has(point.dayIndex))
    .slice(0, 14)
    .map((point) => ({
      day: point.dayIndex,
      date: date(point.date),
      closingUnits: Math.round(point.closingUnits),
      receiptUnits: point.credibleReceiptUnits,
      safetyStockUnits: point.safetyStockUnits,
      isDeficit: point.isDeficit,
      ...(point.poNumbersArriving.length > 0 ? { posArriving: point.poNumbersArriving } : {}),
    }));
}

function compactOption(option: SupplierOptionDto) {
  return {
    optionId: option.optionId,
    supplierCode: option.supplierCode,
    supplierName: option.supplierName,
    isPrimary: option.isPrimary,
    mode: option.mode,
    variant: option.variant,
    isRecommended: option.isRecommended,
    orderQtyUnits: option.orderQtyUnits,
    orderCash: usd(option.orderCashCents),
    tierUnitCost: formatCurrencyCents(option.tierUnitCostCents, { showCents: true }),
    freight: usd(option.freightCents),
    arrivalDate: date(option.arrivalDate),
    moqUnits: option.moqUnits,
    packSizeUnits: option.packSizeUnits,
    leadTimeMeanDays: Number(option.leadTimeMeanDays.toFixed(1)),
    leadTimeSource: option.leadTimeSource,
    otd: formatOtd(option.otdRate, option.otdNumerator, option.otdDenominator),
    preArrivalExposure: usd(option.preArrivalExposureCents),
    residualExposure: usd(option.residualExposureCents),
    carryingCost: usd(option.carryingCostCents),
    totalDecisionCost: usd(option.totalDecisionCostCents),
    postOrderCoverDays: option.postOrderCoverDays === null ? null : Number(option.postOrderCoverDays.toFixed(1)),
    lateSensitivityExtraExposure: usd(option.lateSensitivityExtraExposureCents),
    tradeOffSummary: option.tradeOffSummary,
  };
}

function skuDossier(detail: SkuDetailDto) {
  const s = detail.summary;
  return {
    sku: s.sku,
    name: s.name,
    category: s.categoryLabel,
    description: detail.description,
    primarySupplier: `${s.primarySupplierCode} · ${s.primarySupplierName}`,
    primaryChannel: s.primaryChannel,
    retailSharePct: formatPercent(s.retailSharePct),
    priorityScore: s.priorityScoreRounded,
    primaryReason: s.primaryReason,
    secondaryFlags: s.secondaryFlags,
    reasonSummary: s.reasonSummary,
    scoreBreakdown: detail.scoreBreakdown,
    stock: {
      onHandUnits: s.onHandUnits,
      reservedUnits: s.reservedUnits,
      availableUnits: s.availableUnits,
      firmInboundUnits: s.firmInboundUnits,
      uncertainOverdueUnits: s.uncertainOverdueUnits,
      inventoryPositionUnits: detail.inventoryPositionUnits,
      reorderPointUnits: s.reorderPointUnits,
      safetyStockUnits: s.safetyStockUnits,
      daysOfSupply: formatDos(s.daysOfSupply),
    },
    risk: {
      firstDeficitDay: s.firstDeficitDay,
      firstDeficitDate: date(s.firstDeficitDate),
      actionDeadline: date(s.actionDeadlineDate),
      exposure30d: usd(s.exposure30dCents),
      excessUnits: s.excessUnits,
      excessCashAtStandardCost: usd(s.excessValueCents),
      cancellableInboundUnits: detail.cancellableInboundUnits,
      cancellableInboundValueAtPoCost: usd(detail.cancellableInboundValueCents),
      lateUnits: s.lateUnits,
      oldestDaysLate: s.oldestDaysLate,
    },
    recommendation: {
      action: s.recommendedAction,
      qtyUnits: s.recommendedQtyUnits,
      supplierCode: s.recommendedSupplierCode,
      mode: s.recommendedMode,
      orderCash: usd(s.recommendedOrderCashCents),
      headline: detail.recommendationHeadline,
      rationale: detail.recommendationRationale,
    },
    channelForecasts: detail.channelForecasts.map((forecast) => ({
      channel: forecast.channel,
      trailing28dRawDailyUnits: Number(forecast.trailing28dRawDailyUnits.toFixed(2)),
      weightedBaseVelocity: Number(forecast.weightedBaseVelocity.toFixed(2)),
      velocityMethod: forecast.velocityMethod,
      seasonalityApplied: forecast.seasonalityApplied,
      trendApplied: forecast.trendApplied,
      forecast30dUnits: Math.round(forecast.forecast30dUnits),
      unitContribution: formatCurrencyCents(forecast.unitContributionCents, { showCents: true }),
    })),
    supplierOptions: detail.supplierOptions.slice(0, 8).map(compactOption),
    openPoLines: detail.openPoLines.map((line) => ({
      poNumber: line.poNumber,
      lineNumber: line.lineNumber,
      supplierCode: line.supplierCode,
      orderDate: date(line.orderDate),
      originalPromiseDate: date(line.originalPromiseDate),
      confirmedEtaDate: date(line.confirmedEtaDate),
      orderedUnits: line.orderedUnits,
      receivedUnits: line.receivedUnits,
      remainingUnits: line.remainingUnits,
      partialReceipts: line.receipts.length,
      isLate: line.isLate,
      daysLate: line.daysLate,
      isUncertainOverdue: line.isUncertainOverdue,
      isCancellable: line.isCancellable,
    })),
    balanceMilestones: balanceMilestones(detail.dailyBalance, s.firstDeficitDay),
  };
}

async function getSkuDetailTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = SkuDetailArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const query = parsed.data.sku;
  let detail: SkuDetailDto | null = null;
  if (SkuCodeSchema.safeParse(query).success) detail = await ctx.dataPort.getSkuDetail(ctx.tenantId, query.toUpperCase());
  if (!detail) {
    const hits = await ctx.dataPort.searchSkuCandidates(ctx.tenantId, query, 6);
    const exact = hits.find((hit) => hit.exactSku);
    const only = hits.length === 1 ? hits[0] : undefined;
    const pick = exact ?? only;
    if (pick) detail = await ctx.dataPort.getSkuDetail(ctx.tenantId, pick.sku);
    if (!detail) {
      return {
        output: {
          found: false,
          query,
          candidates: hits.map((hit) => ({ sku: hit.sku, name: hit.name, category: categoryLabel(hit.category) })),
          note: hits.length > 0 ? "Ambiguous: ask the user which SKU, or call get_sku_detail with an exact code." : "No SKU matched.",
        },
        summary: hits.length > 0 ? `${plural(hits.length, "candidate")} for "${query}"` : `No SKU matched "${query}"`,
        rowCount: hits.length,
      };
    }
  }
  const s = detail.summary;
  return {
    output: skuDossier(detail),
    summary: `${s.sku}: ${ACTION_LABELS[s.recommendedAction]} · ${usd(s.exposure30dCents)} 30d exposure`,
    rowCount: detail.supplierOptions.length,
    evidence: {
      columns: [
        { key: "supplier", label: "Supplier", align: "left", kind: "text" },
        { key: "mode", label: "Mode", align: "left", kind: "text" },
        { key: "arrivalDate", label: "Arrival", align: "left", kind: "date" },
        { key: "orderQtyUnits", label: "Order Qty", align: "right", kind: "number" },
        { key: "orderCashCents", label: "Order Cash", align: "right", kind: "currency" },
        { key: "preArrivalExposureCents", label: "Pre-arrival Exposure", align: "right", kind: "currency" },
        { key: "otd", label: "OTD (n/d)", align: "left", kind: "text" },
        { key: "recommended", label: "Pick", align: "left", kind: "text" },
      ],
      rows: detail.supplierOptions.map((option) => ({
        rowId: `option:${s.sku}:${option.optionId}`,
        href: supplierHref(option.supplierCode),
        sourceRef: sourceRef("planning.supplierOptions", `${s.sku}/${option.optionId}`, detail.asOfDate),
        cells: {
          supplier: option.supplierCode,
          mode: option.variant === "base" ? option.mode : `${option.mode} · ${option.variant.replace("_", " ")}`,
          arrivalDate: option.arrivalDate,
          orderQtyUnits: option.orderQtyUnits,
          orderCashCents: option.orderCashCents,
          preArrivalExposureCents: option.preArrivalExposureCents,
          otd: formatOtd(option.otdRate, option.otdNumerator, option.otdDenominator),
          recommended: option.isRecommended ? "Recommended" : "—",
        },
      })),
      totalMatchCount: detail.supplierOptions.length,
      appliedFilters: [`sku: ${s.sku}`],
      summaryMetrics: [
        { label: "Recommended", value: ACTION_LABELS[s.recommendedAction], note: s.recommendedQtyUnits > 0 ? `${formatUnits(s.recommendedQtyUnits)} units from ${s.recommendedSupplierCode}` : undefined },
        { label: "First Deficit", value: s.firstDeficitDate ? formatShortDate(s.firstDeficitDate) : "None in horizon" },
        { label: "30d Exposure", value: usd(s.exposure30dCents) },
        { label: "Excess Cash", value: usd(s.excessValueCents), note: "At standard cost" },
      ].map((metric) => (metric.note ? metric : { label: metric.label, value: metric.value })),
    },
  };
}

// ─────────────────────────────── 5. get_suppliers ───────────────────────────────

const SuppliersArgs = z.object({
  onlyLate: z.boolean().default(false),
  sortBy: z.enum(["overdue_exposure", "otd_asc", "late_lines"]).default("overdue_exposure"),
  supplierCode: SupplierArg.optional(),
});

async function getSuppliersTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = SuppliersArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const a = parsed.data;
  const data = await ctx.dataPort.getSuppliersSummary(ctx.tenantId);
  let suppliers = data.suppliers.filter((supplier) =>
    (!a.onlyLate || supplier.overduePoLinesCount > 0) && (!a.supplierCode || supplier.supplierCode === a.supplierCode));
  suppliers = [...suppliers].sort((x, y) => {
    if (a.sortBy === "otd_asc") return (x.otdRate ?? 2) - (y.otdRate ?? 2) || x.supplierCode.localeCompare(y.supplierCode);
    if (a.sortBy === "late_lines") return y.overduePoLinesCount - x.overduePoLinesCount || x.supplierCode.localeCompare(y.supplierCode);
    return y.overdueExposure30dCents - x.overdueExposure30dCents || y.overduePoLinesCount - x.overduePoLinesCount
      || x.supplierCode.localeCompare(y.supplierCode);
  });
  const dedupedOverdueExposure = data.totalOverdueExposure30dCents ?? null;
  const detailed = Boolean(a.supplierCode);
  return {
    output: {
      totalSuppliers: data.totalSuppliers,
      suppliersWithOverdue: data.suppliersWithOverdue,
      totalOverdueLines: data.totalOverdueLines,
      ...(dedupedOverdueExposure !== null
        ? { totalOverdueExposure30dDeduplicated: usd(dedupedOverdueExposure) }
        : {}),
      note: "Per-supplier overdue exposure can double count SKUs shared by suppliers; use the deduplicated portfolio total when provided.",
      returned: suppliers.length,
      suppliers: suppliers.map((supplier) => ({
        supplierCode: supplier.supplierCode,
        name: supplier.name,
        country: supplier.country,
        paymentTerms: supplier.paymentTerms,
        activeSkus: supplier.activeSkusCount,
        primarySkus: supplier.primarySkusCount,
        otd: formatOtd(supplier.otdRate, supplier.otdNumerator, supplier.otdDenominator),
        avgLeadDaysActual: supplier.avgLeadDaysActual === null ? null : Number(supplier.avgLeadDaysActual.toFixed(1)),
        leadTimeStdDaysActual: supplier.leadTimeStdDaysActual === null ? null : Number(supplier.leadTimeStdDaysActual.toFixed(1)),
        avgDelayWhenLateDays: Number(supplier.avgDelayWhenLateDays.toFixed(1)),
        openPoLines: supplier.openPoLinesCount,
        overduePoLines: supplier.overduePoLinesCount,
        uncertainOverdueLines: supplier.uncertainOverdueLinesCount,
        overdueUnits: supplier.overdueUnits,
        overdueExposure30d: usd(supplier.overdueExposure30dCents),
        openOrderValueAtPoCost: usd(supplier.openOrderValueCents),
        ...(detailed || supplier.overdueLines.length <= 4
          ? {
              overdueLines: supplier.overdueLines.map((line) => ({
                poNumber: line.poNumber,
                sku: line.sku,
                remainingUnits: line.remainingUnits,
                daysLate: line.daysLate,
                originalPromiseDate: date(line.originalPromiseDate),
                confirmedEtaDate: date(line.confirmedEtaDate),
                isUncertainOverdue: line.isUncertainOverdue,
              })),
            }
          : {}),
      })),
    },
    summary: dedupedOverdueExposure !== null
      ? `${plural(suppliers.length, "supplier")} · ${data.suppliersWithOverdue} with overdue POs · ${usd(dedupedOverdueExposure)} deduplicated overdue exposure`
      : `${plural(suppliers.length, "supplier")} · ${data.suppliersWithOverdue} with overdue POs`,
    rowCount: suppliers.length,
    evidence: {
      columns: [
        { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
        { key: "name", label: "Name", align: "left", kind: "text" },
        { key: "otd", label: "OTD (n/d)", align: "left", kind: "text" },
        { key: "avgLead", label: "Avg Lead", align: "right", kind: "text" },
        { key: "openPoLines", label: "Open Lines", align: "right", kind: "number" },
        { key: "overduePoLines", label: "Overdue Lines", align: "right", kind: "number" },
        { key: "overdueUnits", label: "Overdue Units", align: "right", kind: "number" },
        { key: "overdueExposure30dCents", label: "Overdue 30d Exposure", align: "right", kind: "currency" },
      ],
      rows: suppliers.map((supplier) => ({
        rowId: `supplier:${supplier.supplierCode}`,
        href: supplierHref(supplier.supplierCode),
        sourceRef: sourceRef("suppliers", supplier.supplierCode, data.asOfDate),
        cells: {
          supplierCode: supplier.supplierCode,
          name: supplier.name,
          otd: formatOtd(supplier.otdRate, supplier.otdNumerator, supplier.otdDenominator),
          avgLead: supplier.avgLeadDaysActual === null ? "—" : `${formatDecimal(supplier.avgLeadDaysActual, 1)} d`,
          openPoLines: supplier.openPoLinesCount,
          overduePoLines: supplier.overduePoLinesCount,
          overdueUnits: supplier.overdueUnits,
          overdueExposure30dCents: supplier.overdueExposure30dCents,
        },
      })),
      totalMatchCount: suppliers.length,
      appliedFilters: [
        ...(a.onlyLate ? ["only late"] : []),
        ...(a.supplierCode ? [`supplier: ${a.supplierCode}`] : []),
        `sort: ${a.sortBy}`,
      ],
      summaryMetrics: [
        { label: "Suppliers w/ Overdue POs", value: `${data.suppliersWithOverdue} of ${data.totalSuppliers}` },
        { label: "Overdue PO Lines", value: String(data.totalOverdueLines) },
        ...(dedupedOverdueExposure !== null
          ? [{ label: "Overdue 30d Exposure", value: usd(dedupedOverdueExposure), note: "Deduplicated across SKUs" }]
          : []),
      ],
    },
  };
}

// ─────────────────────────────── 6. get_channel_performance ───────────────────────────────

const ChannelArgs = z.object({
  days: z.union([z.literal(28), z.literal(90), z.literal(365)]).default(365),
  category: CategorySchema.optional(),
});

async function getChannelPerformanceTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = ChannelArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const { days, category } = parsed.data;
  const result = await ctx.dataPort.getChannelPerformance(ctx.tenantId, days, category, ctx.snapshot.asOfDate);
  const totalSales = result.channels.reduce((sum, channel) => sum + channel.netSalesCents, 0);
  return {
    output: {
      windowDays: days,
      windowEnds: date(result.asOfDate),
      category: category ? categoryLabel(category) : "All categories",
      combinedNetSales: usd(totalSales),
      channels: result.channels.map((channel) => ({
        channel: channel.channel,
        netSales: usd(channel.netSalesCents),
        netSalesCents: channel.netSalesCents,
        standardCogs: usd(channel.standardCogsCents),
        variableCost: usd(channel.variableCostCents),
        grossMarginPct: formatPercent(channel.grossMarginPct, 2),
        contributionMarginPct: formatPercent(channel.contributionMarginPct, 2),
        requestedUnits: channel.requestedUnits,
        shippedUnits: channel.shippedUnits,
        unmetUnits: channel.unmetUnits,
      })),
    },
    summary: `Retail vs DTC over ${days} days${category ? ` · ${categoryLabel(category)}` : ""} · ${usd(totalSales)} net sales`,
    rowCount: result.channels.length,
    evidence: {
      columns: [
        { key: "channel", label: "Channel", align: "left", kind: "text" },
        { key: "netSalesCents", label: "Net Sales", align: "right", kind: "currency" },
        { key: "grossMarginPct", label: "Gross Margin", align: "right", kind: "percent" },
        { key: "contributionMarginPct", label: "Contribution Margin", align: "right", kind: "percent" },
        { key: "requestedUnits", label: "Requested", align: "right", kind: "number" },
        { key: "shippedUnits", label: "Shipped", align: "right", kind: "number" },
        { key: "unmetUnits", label: "Unmet", align: "right", kind: "number" },
      ],
      rows: result.channels.map((channel) => ({
        rowId: `channel:${channel.channel}:${days}:${category ?? "all"}`,
        sourceRef: sourceRef("daily_sales_channel", `${channel.channel}/${days}d`, result.asOfDate),
        cells: {
          channel: channel.channel === "dtc" ? "DTC" : "Retail",
          netSalesCents: channel.netSalesCents,
          grossMarginPct: channel.grossMarginPct,
          contributionMarginPct: channel.contributionMarginPct,
          requestedUnits: channel.requestedUnits,
          shippedUnits: channel.shippedUnits,
          unmetUnits: channel.unmetUnits,
        },
      })),
      totalMatchCount: result.channels.length,
      appliedFilters: [`window: ${days} days`, ...(category ? [`category: ${categoryLabel(category)}`] : [])],
      summaryMetrics: [{ label: `Net Sales (${days}d)`, value: usd(totalSales) }],
    },
  };
}

// ─────────────────────────────── 7. simulate_sku ───────────────────────────────

const SimulateSkuArgs = z.object({
  sku: SkuCodeSchema.transform((code) => code.toUpperCase()),
  mode: z.enum(["standard", "expedite"]).default("standard"),
  extraDelayDays: z.number().int().min(0).max(60).default(0),
  delayScope: z.enum(["both", "existing_pos", "proposed_receipt"]).optional(),
  supplierCode: SupplierArg.optional(),
  overrideOrderQtyUnits: z.number().int().min(0).max(1_000_000).optional(),
  includeConditionalReplacement: z.boolean().optional(),
});

async function simulateSkuTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = SimulateSkuArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const { sku, ...rest } = parsed.data;
  const input: SimulateRequest = {
    mode: rest.mode,
    extraDelayDays: rest.extraDelayDays,
    ...(rest.delayScope ? { delayScope: rest.delayScope } : {}),
    ...(rest.supplierCode ? { supplierCode: rest.supplierCode } : {}),
    ...(rest.overrideOrderQtyUnits !== undefined ? { overrideOrderQtyUnits: rest.overrideOrderQtyUnits } : {}),
    ...(rest.includeConditionalReplacement !== undefined ? { includeConditionalReplacement: rest.includeConditionalReplacement } : {}),
  };
  let sim: SimulateResponseDto | null = null;
  if (ctx.dataPort.simulateSkuByCode) {
    sim = await ctx.dataPort.simulateSkuByCode(ctx.tenantId, sku, input);
  } else {
    const facts = await ctx.dataPort.loadProductFactsBySku(ctx.tenantId, sku, ctx.snapshot.asOfDate);
    if (facts) sim = simulateProduct(facts, input, ctx.snapshot.asOfDate);
  }
  if (!sim) return { output: { found: false, sku, note: "No SKU with that exact code." }, summary: `No SKU ${sku}`, rowCount: 0 };
  const delta = sim.simulatedExposure30dCents - sim.baselineExposure30dCents;
  return {
    output: {
      sku: sim.sku,
      readOnly: true,
      appliedInputs: sim.appliedInputs,
      baselineFirstDeficitDay: sim.baselineFirstDeficitDay,
      simulatedFirstDeficitDay: sim.simulatedFirstDeficitDay,
      baselineExposure30d: usd(sim.baselineExposure30dCents),
      simulatedExposure30d: usd(sim.simulatedExposure30dCents),
      exposureDelta30d: formatCurrencyCents(delta, { signed: true }),
      selectedOption: sim.selectedOption ? compactOption(sim.selectedOption) : null,
      scenarioWarning: sim.scenarioWarning ?? null,
    },
    summary: `${sim.sku} what-if: exposure ${usd(sim.baselineExposure30dCents)} → ${usd(sim.simulatedExposure30dCents)}`,
    rowCount: null,
    evidence: {
      columns: [],
      rows: [],
      totalMatchCount: 0,
      appliedFilters: [`sku: ${sim.sku}`, `mode: ${input.mode}`, `extraDelayDays: ${input.extraDelayDays}`, "read-only simulation"],
      summaryMetrics: [
        { label: "Baseline Deficit Day", value: sim.baselineFirstDeficitDay === null ? "None" : `Day ${sim.baselineFirstDeficitDay}` },
        { label: "Simulated Deficit Day", value: sim.simulatedFirstDeficitDay === null ? "None" : `Day ${sim.simulatedFirstDeficitDay}` },
        { label: "Baseline 30d Exposure", value: usd(sim.baselineExposure30dCents) },
        { label: "Simulated 30d Exposure", value: usd(sim.simulatedExposure30dCents), note: formatCurrencyCents(delta, { signed: true }) },
      ],
    },
  };
}

// ─────────────────────────────── 8. simulate_delay ───────────────────────────────

const SimulateDelayArgs = z
  .object({
    supplierCode: SupplierArg.optional(),
    sku: z.string().trim().min(2).max(80).optional(),
    extraDelayDays: z.number().int().min(1).max(60).default(7),
    horizonDays: z.number().int().min(7).max(90).default(30),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .refine((value) => Boolean(value.supplierCode || value.sku), { message: "Provide supplierCode or sku", path: ["supplierCode"] });

async function simulateDelayTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = SimulateDelayArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const a = parsed.data;
  let factsList: ProductPlanningFacts[] = [];
  if (a.sku) {
    let sku = SkuCodeSchema.safeParse(a.sku).success ? a.sku.toUpperCase() : null;
    let facts = sku ? await ctx.dataPort.loadProductFactsBySku(ctx.tenantId, sku, ctx.snapshot.asOfDate) : null;
    if (!facts) {
      const hits = await ctx.dataPort.searchSkuCandidates(ctx.tenantId, a.sku, 6);
      const pick = hits.find((hit) => hit.exactSku) ?? (hits.length === 1 ? hits[0] : undefined);
      if (!pick) {
        return {
          output: { found: false, query: a.sku, candidates: hits.map((hit) => ({ sku: hit.sku, name: hit.name })) },
          summary: `Could not resolve SKU "${a.sku}"`,
          rowCount: 0,
        };
      }
      sku = pick.sku;
      facts = await ctx.dataPort.loadProductFactsBySku(ctx.tenantId, sku, ctx.snapshot.asOfDate);
    }
    if (facts) factsList = [facts];
  } else if (a.supplierCode) {
    factsList = [...(await ctx.dataPort.loadProductFactsForSupplier(ctx.tenantId, a.supplierCode, ctx.snapshot.asOfDate))];
  }
  if (factsList.length === 0) {
    return { output: { found: false, note: "No products with planning facts matched." }, summary: "No matching products", rowCount: 0 };
  }
  const sims: Array<{ facts: ProductPlanningFacts; sim: SupplierDelaySimulation }> = [];
  for (const facts of new Map(factsList.map((item) => [item.sku, item])).values()) {
    sims.push({ facts, sim: simulateSupplierDelay(facts, a.supplierCode, a.extraDelayDays, a.horizonDays, ctx.snapshot.asOfDate, DEFAULT_POLICY) });
  }
  const ranked = [...sims].sort((x, y) => {
    if (x.sim.newlyExposed !== y.sim.newlyExposed) return x.sim.newlyExposed ? -1 : 1;
    return y.sim.deltaExposureCents - x.sim.deltaExposureCents || x.facts.sku.localeCompare(y.facts.sku);
  });
  const affected = sims.filter((row) => row.sim.affectedPoNumbers.length > 0).length;
  const newly = sims.filter((row) => row.sim.newlyExposed).length;
  const extraUnmet = sims.reduce((sum, row) => sum + row.sim.deltaUnmetUnits, 0);
  const incremental = sims.reduce((sum, row) => sum + row.sim.deltaExposureCents, 0);
  const page = ranked.slice(0, a.limit);
  const subject = a.supplierCode ?? a.sku ?? "open POs";
  return {
    output: {
      readOnly: true,
      subject,
      extraDelayDays: a.extraDelayDays,
      horizonDays: a.horizonDays,
      skusSimulated: sims.length,
      skusWithShiftedReceipts: affected,
      newlyExposedSkus: newly,
      extraUnmetUnits: extraUnmet,
      incrementalExposure: formatCurrencyCents(incremental, { signed: true }),
      method: a.supplierCode
        ? "Shifted this supplier's credible open PO receipts together and re-ran the projected balance in memory."
        : "Shifted all credible open PO receipts for the SKU together and re-ran the projected balance in memory.",
      rows: page.map((row) => ({
        sku: row.facts.sku,
        name: row.facts.name,
        baselineDeficitDay: row.sim.baselineFirstDeficitDay,
        delayedDeficitDay: row.sim.delayedFirstDeficitDay,
        newlyExposed: row.sim.newlyExposed,
        extraUnmetUnits: row.sim.deltaUnmetUnits,
        incrementalExposure: formatCurrencyCents(row.sim.deltaExposureCents, { signed: true }),
        affectedPos: row.sim.affectedPoNumbers,
      })),
    },
    summary: `+${a.extraDelayDays}d on ${subject}: ${plural(newly, "SKU")} newly exposed · ${formatCurrencyCents(incremental, { signed: true })}`,
    rowCount: sims.length,
    evidence: {
      columns: [
        { key: "sku", label: "SKU", align: "left", kind: "text" },
        { key: "name", label: "Product", align: "left", kind: "text" },
        { key: "baselineDeficitDay", label: "Baseline Deficit Day", align: "right", kind: "number" },
        { key: "delayedDeficitDay", label: "Delayed Deficit Day", align: "right", kind: "number" },
        { key: "newlyExposed", label: "Newly Exposed", align: "left", kind: "text" },
        { key: "extraUnmetUnits", label: "Extra Unmet", align: "right", kind: "number" },
        { key: "incrementalExposureCents", label: "Incremental Exposure", align: "right", kind: "currency" },
        { key: "affectedPos", label: "Affected POs", align: "left", kind: "text" },
      ],
      rows: page.map((row) => ({
        rowId: `delay:${row.facts.sku}:${a.supplierCode ?? "all"}`,
        href: `/skus/${row.facts.sku}`,
        sourceRef: sourceRef("planning.simulateSupplierDelay", row.facts.sku, ctx.snapshot.asOfDate),
        cells: {
          sku: row.facts.sku,
          name: row.facts.name,
          baselineDeficitDay: row.sim.baselineFirstDeficitDay,
          delayedDeficitDay: row.sim.delayedFirstDeficitDay,
          newlyExposed: row.sim.newlyExposed ? "Newly exposed" : "Not new",
          extraUnmetUnits: row.sim.deltaUnmetUnits,
          incrementalExposureCents: row.sim.deltaExposureCents,
          affectedPos: row.sim.affectedPoNumbers.length > 0 ? row.sim.affectedPoNumbers.join(", ") : "None",
        },
      })),
      totalMatchCount: ranked.length,
      appliedFilters: [
        ...(a.supplierCode ? [`supplier: ${a.supplierCode}`] : []),
        ...(a.sku ? [`sku: ${a.sku}`] : []),
        `extraDelayDays: ${a.extraDelayDays}`,
        `horizon: ${a.horizonDays} days`,
        "read-only simulation",
      ],
      summaryMetrics: [
        { label: "Affected SKUs", value: String(affected) },
        { label: `Newly Exposed in ${a.horizonDays}d`, value: String(newly) },
        { label: "Extra Unmet Units", value: formatUnits(extraUnmet) },
        { label: "Incremental Exposure", value: formatCurrencyCents(incremental, { signed: true }) },
      ],
    },
  };
}

// ─────────────────────────────── 9. allocate_reorder_budget ───────────────────────────────

export const AllocateBudgetArgs = z.object({
  budgetDollars: z.number().min(1).max(10_000_000),
  objective: z.enum(["exposure_per_dollar", "highest_exposure", "earliest_deficit", "priority_score"]).default("exposure_per_dollar"),
  category: CategorySchema.optional(),
  channel: ChannelFilterSchema.optional(),
});
export type AllocateBudgetInput = z.input<typeof AllocateBudgetArgs>;

export interface AllocationPick {
  readonly rank: number;
  readonly item: InventoryListItemDto;
}

export interface AllocationResult {
  readonly budgetCents: number;
  readonly objective: z.infer<typeof AllocateBudgetArgs>["objective"];
  readonly candidates: number;
  readonly selected: AllocationPick[];
  readonly skipped: AllocationPick[];
  readonly totalSpentCents: number;
  readonly remainingCents: number;
  readonly exposureCoveredCents: number;
}

/**
 * Deterministic cash-constrained reorder allocator. Ranks actionable `reorder` SKUs with a positive
 * recommended order cash by the objective, then greedily takes each order that still fits the
 * remaining budget (skipping, not stopping, on orders that do not fit). Integer cents throughout.
 */
export function allocateReorderBudget(items: readonly InventoryListItemDto[], input: AllocateBudgetInput): AllocationResult {
  const args = AllocateBudgetArgs.parse(input);
  const budgetCents = Math.round(args.budgetDollars * 100);
  const candidates = items.filter((item) =>
    item.recommendedAction === "reorder" && item.recommendedOrderCashCents > 0 && item.priorityScore > 0
    && matchesFilters(item, { category: args.category, channel: args.channel }));
  const key = (item: InventoryListItemDto): number => {
    switch (args.objective) {
      case "exposure_per_dollar": return -(item.exposure30dCents / item.recommendedOrderCashCents);
      case "highest_exposure": return -item.exposure30dCents;
      case "earliest_deficit": return item.firstDeficitDay ?? Number.MAX_SAFE_INTEGER;
      case "priority_score": return -item.priorityScore;
    }
  };
  const ranked = [...candidates].sort((a, b) => key(a) - key(b) || b.priorityScore - a.priorityScore || a.sku.localeCompare(b.sku));
  const selected: AllocationPick[] = [];
  const skipped: AllocationPick[] = [];
  let remaining = budgetCents;
  ranked.forEach((item, index) => {
    const pick = { rank: index + 1, item };
    if (item.recommendedOrderCashCents <= remaining) {
      selected.push(pick);
      remaining -= item.recommendedOrderCashCents;
    } else {
      skipped.push(pick);
    }
  });
  return {
    budgetCents,
    objective: args.objective,
    candidates: ranked.length,
    selected,
    skipped,
    totalSpentCents: budgetCents - remaining,
    remainingCents: remaining,
    exposureCoveredCents: selected.reduce((sum, pick) => sum + pick.item.exposure30dCents, 0),
  };
}

async function allocateBudgetTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = AllocateBudgetArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const result = allocateReorderBudget(await ctx.items(), parsed.data);
  const pickView = (pick: AllocationPick) => ({
    rank: pick.rank,
    sku: pick.item.sku,
    name: pick.item.name,
    orderCash: usd(pick.item.recommendedOrderCashCents),
    orderCashCents: pick.item.recommendedOrderCashCents,
    qtyUnits: pick.item.recommendedQtyUnits,
    supplierCode: pick.item.recommendedSupplierCode,
    mode: pick.item.recommendedMode,
    exposure30d: usd(pick.item.exposure30dCents),
    firstDeficitDate: date(pick.item.firstDeficitDate),
    priorityScore: pick.item.priorityScoreRounded,
  });
  return {
    output: {
      budget: usd(result.budgetCents),
      objective: result.objective,
      candidatesConsidered: result.candidates,
      selectedCount: result.selected.length,
      totalCashSpent: usd(result.totalSpentCents),
      totalCashSpentCents: result.totalSpentCents,
      remainingBudget: usd(result.remainingCents),
      exposureAddressed30d: usd(result.exposureCoveredCents),
      caveat: "Exposure addressed = 30d exposure on funded SKUs; orders arriving after the first deficit still leave pre-arrival exposure.",
      selected: result.selected.map(pickView),
      topSkippedDidNotFit: result.skipped.slice(0, 5).map(pickView),
    },
    summary: `Funded ${plural(result.selected.length, "SKU")} for ${usd(result.totalSpentCents)} of ${usd(result.budgetCents)}`,
    rowCount: result.selected.length,
    evidence: {
      columns: [
        { key: "rank", label: "Rank", align: "right", kind: "number" },
        { key: "sku", label: "SKU", align: "left", kind: "text" },
        { key: "name", label: "Product", align: "left", kind: "text" },
        { key: "supplierCode", label: "Supplier", align: "left", kind: "text" },
        { key: "qtyUnits", label: "Qty", align: "right", kind: "number" },
        { key: "orderCashCents", label: "Order Cash", align: "right", kind: "currency" },
        { key: "exposure30dCents", label: "30d Exposure", align: "right", kind: "currency" },
        { key: "firstDeficitDate", label: "First Deficit", align: "left", kind: "date" },
      ],
      rows: result.selected.map((pick) => ({
        rowId: `alloc:${pick.item.sku}`,
        href: `/skus/${pick.item.sku}`,
        sourceRef: sourceRef("sku_metrics", pick.item.sku, ctx.snapshot.asOfDate),
        cells: {
          rank: pick.rank,
          sku: pick.item.sku,
          name: pick.item.name,
          supplierCode: pick.item.recommendedSupplierCode,
          qtyUnits: pick.item.recommendedQtyUnits,
          orderCashCents: pick.item.recommendedOrderCashCents,
          exposure30dCents: pick.item.exposure30dCents,
          firstDeficitDate: pick.item.firstDeficitDate,
        },
      })),
      totalMatchCount: result.selected.length,
      appliedFilters: [
        `budget: ${usd(result.budgetCents)}`,
        `objective: ${result.objective}`,
        ...filterLabels({ category: parsed.data.category, channel: parsed.data.channel }),
      ],
      summaryMetrics: [
        { label: "Budget", value: usd(result.budgetCents) },
        { label: "Cash Allocated", value: usd(result.totalSpentCents), note: `${plural(result.selected.length, "order")}` },
        { label: "Remaining", value: usd(result.remainingCents) },
        { label: "30d Exposure Addressed", value: usd(result.exposureCoveredCents) },
      ],
    },
  };
}

// ─────────────────────────────── 10. explain_policy ───────────────────────────────

const POLICY_TOPICS = {
  overview: `Policy ${POLICY_VERSION} is a lean pull policy evaluated identically for all 200 SKUs on the current morning snapshot (day 1 = snapshot as_of_date). Forecast per channel → projected balance B(t) → first deficit day, 30-day contribution exposure, excess cash, late POs → priority score 0–100 → recommended action (reorder, confirm_or_expedite_po, hold, stop_buying) with supplier/mode trade-offs.`,
  exposure_vs_excess: "30-day contribution exposure = expected unmet units over days 1–30 × channel unit contribution margin: a potential EBITDA sensitivity, not a guaranteed loss. Excess cash = units above max(90, ceil(primary lead)+7) days of demand plus safety stock, valued at standard cost: working capital tied up. They measure different things (margin at risk vs. cash parked in stock) on different SKUs, so they are never added together. Cancellable open inbound is reported separately at PO cost.",
  forecasting: "Per SKU × channel. DTC: weekday seasonality from 26 weeks (shrunk toward the mean, clamped 0.35–2.5) and weighted velocity 0.50/0.30/0.20 over days 1–7, 8–28, 29–56. Retail: no weekday seasonality (lumpy POs); weighted 0.15/0.45/0.40 when ≥8 active PO days in 56, else a flat 56-day mean. A support-gated trend (both 28-day windows ≥10 units and ≥4 active days) is clipped to ±0.5%/day and capped at 28 days.",
  safety_stock_rop: "Lead time L and σL come from completed PO lines (SKU×supplier if ≥8 lines, else supplier-pooled, else quoted with σL = 15% of L). Safety stock SS(h) = ceil(1.645 × sqrt(h·σd² + avg_d²·σL²)) for 95% cycle service. ROP = ceil(D(ceil(L_primary)) + SS). Inventory position = available + firm inbound; a pull triggers when position ≤ ROP (and ROP > 0). DOS = available ÷ (D(28)/28).",
  priority_score: "score = 100 × max(s, x, l, r). Stockout s = 0.7·(31−d)/30 + 0.3·min(1, exposure/$25k) when the first deficit day d ≤ 30. Excess x = min(1, excess cash/$200k). Late supplier l = 0.7·min(1, oldest days late/28) + 0.3·min(1, late units/D(30)). ROP r = 0.25 when position ≤ ROP. The winning component is the primary reason; other non-zero components are secondary flags.",
  supplier_selection: "For every approved supplier and mode (standard, plus expedite when offered) the planner simulates arrival, sizes the smallest order keeping B(t) ≥ safety stock through the comparison horizon K = max standard lead + 7, rounds to MOQ and pack, and also tests the next price-break tier (≤2.5× base qty). Options are ranked by total decision cost (unmet contribution + freight + 18%/yr carrying + tier vs. standard cost variance). OTD is only a tie-breaker when costs are within 2%.",
  otd: "Supplier on-time-in-full (OTD) = PO lines delivered in full on or before the original promise date ÷ all lines due in the trailing 180 days; open overdue lines count as misses. Always quoted with the sample size as n/d.",
  balance_projection: "B(t) = available + credible inbound through day t − cumulative forecast D(t). Receipts post before demand. Credible inbound uses the confirmed ETA, or the original promise date if still in the future; overdue lines with no confirmed ETA are 'uncertain overdue' and excluded. The first deficit day is the first t with B(t) < 0 — a zero balance is not a deficit.",
} as const;

const ExplainPolicyArgs = z.object({
  topic: z.enum(Object.keys(POLICY_TOPICS) as [keyof typeof POLICY_TOPICS, ...Array<keyof typeof POLICY_TOPICS>]).default("overview"),
});

async function explainPolicyTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = ExplainPolicyArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  const topic = parsed.data.topic;
  const definition =
    topic === "overview"
      ? `Policy ${POLICY_VERSION} is a lean pull policy evaluated identically for all 200 SKUs on the current morning snapshot (${formatShortDate(ctx.snapshot.asOfDate)} = day 1). Forecast per channel → projected balance B(t) → first deficit day, 30-day contribution exposure, excess cash, late POs → priority score 0–100 → recommended action (reorder, confirm_or_expedite_po, hold, stop_buying) with supplier/mode trade-offs.`
      : POLICY_TOPICS[topic];
  return {
    output: { policyVersion: POLICY_VERSION, asOfDate: ctx.snapshot.asOfDate, topic, definition },
    summary: `Policy ${POLICY_VERSION}: ${topic.replace(/_/g, " ")}`,
    rowCount: null,
  };
}

// ─────────────────────────────── 11. run_readonly_sql ───────────────────────────────

export const READONLY_SQL_SCHEMA_DOC = [
  "Read-only PostgreSQL (tenant-scoped by RLS automatically — never filter or select tenant_id). Money columns end in _cents (integer cents; divide by 100 for USD). Dates are DATE.",
  "products(id, sku, name, description, category, standard_cost_cents, default_retail_net_price_cents, default_dtc_net_price_cents, reserved_units, is_pinned_scenario, is_active)",
  "suppliers(id, supplier_code, name, country, payment_terms, reliability_tier)",
  "product_suppliers(product_id, supplier_id, is_primary, quoted_standard_lead_days, standard_freight_cents, expedite_available, quoted_expedite_lead_days, expedite_freight_cents, moq_units, pack_size_units, price_tiers jsonb)",
  "daily_sales_channel(product_id, sale_date, channel 'retail'|'dtc', requested_units, shipped_units, net_revenue_cents, standard_cogs_cents, variable_cost_cents) — trailing 365 days ending at as_of_date - 1; unmet = requested_units - shipped_units",
  "daily_inventory(product_id, inv_date, opening_units, receipt_units, shipment_units, adjustment_units, closing_units)",
  "purchase_orders(id, po_number, supplier_id, order_date, status)",
  "purchase_order_lines(id, purchase_order_id, line_number, product_id, ordered_units, received_units, unit_cost_cents, original_promise_date, confirmed_eta_date, completed_date, is_cancellable, status 'open'|'partial'|'received'|...)",
  "po_receipts(po_line_id, receipt_date, received_units)",
  "planning_snapshots(id, as_of_date, policy_version, is_current)",
  "sku_metrics(snapshot_id, product_id, sku, category, primary_supplier_code, primary_channel, priority_score, primary_reason, recommended_action, recommended_qty_units, recommended_supplier_code, first_deficit_day, days_of_supply, available_units, exposure_30d_cents, excess_units, excess_value_cents, oldest_days_late, late_units) — ALWAYS join planning_snapshots ps ON ps.id = sku_metrics.snapshot_id AND ps.is_current = true",
  "v_open_po_lines(po_line_id, sku, po_number, order_date, supplier_code, supplier_name, ordered_units, received_units, remaining_units, unit_cost_cents, original_promise_date, confirmed_eta_date, is_cancellable, status)",
  "Rules: one non-recursive SELECT/WITH statement over the 11 relations above, no comments/semicolons/DDL/DML, standard scalar/aggregate/date/window functions only (no string_agg/array_agg/json_agg/unnest/generate_series), ≤1500 chars, max 50 rows, 8 KB/row cap, 3s timeout. Aggregate in SQL and select ≤12 columns. Never select summary_json/detail_json.",
].join("\n");

const ReadonlySqlArgs = z.object({
  sql: z.string().trim().min(8).max(2_000),
  purpose: z.string().trim().min(3).max(200),
});

function humanize(key: string): string {
  return key.replace(/_cents$/, "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Builds a verifiable evidence table straight from sandboxed SQL rows. */
export function sqlEvidence(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, string | number | null>>,
  asOfDate: string,
): Pick<EvidenceTable, "columns" | "rows"> {
  const askColumns: AskColumn[] = columns.map((name) => {
    const values = rows.map((row) => row[name]).filter((value) => value !== null && value !== undefined);
    const numeric = values.length > 0 && values.every((value) => typeof value === "number");
    const integers = numeric && values.every((value) => Number.isInteger(value));
    let kind: AskColumn["kind"] = "text";
    if (numeric && /_cents$/.test(name) && integers) kind = "currency";
    else if (numeric && /(_pct|_percent|pct)$/.test(name)) kind = "percent";
    else if (integers) kind = "number";
    else if (values.length > 0 && values.every((value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))) kind = "date";
    return { key: name, label: humanize(name), align: numeric ? "right" : "left", kind };
  });
  const skuKey = columns.find((name) => name === "sku");
  const supplierKey = columns.find((name) => name === "supplier_code");
  const askRows: AskRow[] = rows.map((row, index) => {
    const sku = skuKey ? row[skuKey] : undefined;
    const supplier = supplierKey ? row[supplierKey] : undefined;
    const href = typeof sku === "string" && /^SKU-[A-Z0-9-]+$/.test(sku)
      ? `/skus/${sku}`
      : typeof supplier === "string" && /^SUP-\d{2}$/.test(supplier) ? supplierHref(supplier) : undefined;
    return {
      rowId: `sql:${index + 1}`,
      ...(href ? { href } : {}),
      sourceRef: sourceRef("meridian_ai_reader", `row-${index + 1}`, asOfDate),
      cells: { ...row },
    };
  });
  return { columns: askColumns, rows: askRows };
}

async function runReadonlySqlTool(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = ReadonlySqlArgs.safeParse(dropNulls(args));
  if (!parsed.success) return invalidArgs(parsed.error);
  if (!ctx.dataPort.runReadonlySql) {
    return { output: { error: "run_readonly_sql is not configured" }, summary: "Read-only SQL unavailable", rowCount: null };
  }
  const result = await ctx.dataPort.runReadonlySql(ctx.tenantId, parsed.data.sql);
  if (!result.ok) {
    return {
      output: { ok: false, error: result.error, hint: result.hint },
      summary: `Query rejected${result.hint ? ` · ${result.hint}` : ""}`,
      rowCount: null,
      sql: result.sql ?? parsed.data.sql,
    };
  }
  const evidence = sqlEvidence(result.columns, result.rows, ctx.snapshot.asOfDate);
  return {
    output: { ok: true, columns: result.columns, rowCount: result.rowCount, truncatedAt50: result.truncated, rows: result.rows },
    summary: `${parsed.data.purpose.slice(0, 90)} · ${plural(result.rowCount, "row")}${result.truncated ? " (first 50)" : ""}`,
    rowCount: result.rowCount,
    sql: result.sql,
    evidence: {
      ...evidence,
      totalMatchCount: result.rowCount,
      ...(result.truncated ? { totalIsTruncated: true } : {}),
      appliedFilters: ["read-only SQL", "tenant RLS"],
      summaryMetrics: [],
    },
  };
}

// ─────────────────────────────── Registry ───────────────────────────────

const CATEGORY_ENUM = [...CATEGORY_CODES];
const REASON_ENUM = [...PRIORITY_REASONS];
const ACTION_ENUM = [...RECOMMENDED_ACTIONS];
const SUPPLIER_CODE = { type: "string", description: "Supplier code like SUP-04" };

const TYPED_TOOLS: readonly ToolSpec[] = [
  {
    name: "get_snapshot_overview",
    status: "Reading snapshot KPIs…",
    label: "Snapshot overview",
    description: "Portfolio KPIs for the snapshot: SKU counts by risk, 30d contribution exposure, excess cash, inventory value/turns/days on hand, overdue PO counts, annual net sales and GM by channel, policy version.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: getSnapshotOverview,
  },
  {
    name: "query_inventory",
    status: "Checking inventory across 200 SKUs…",
    label: "Inventory query",
    description: "Filter, search, and sort all 200 SKUs. Returns exact pre-pagination totals (totalMatching, filtered exposure, filtered excess) plus up to `limit` rows. reason matches the primary reason or a secondary flag.",
    parameters: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search SKU code, product name, or supplier" },
        reason: { type: "string", enum: REASON_ENUM },
        action: { type: "string", enum: ACTION_ENUM },
        category: { type: "string", enum: CATEGORY_ENUM },
        supplierCode: SUPPLIER_CODE,
        channel: { type: "string", enum: ["all", "retail", "dtc"], description: "Primary channel of the SKU" },
        onlyActionable: { type: "boolean" },
        sortBy: { type: "string", enum: [...InventorySortKeySchema.options] },
        sortDir: { type: "string", enum: ["asc", "desc"] },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
      additionalProperties: false,
    },
    execute: queryInventory,
  },
  {
    name: "aggregate_inventory",
    status: "Rolling up all 200 SKUs…",
    label: "Inventory rollup",
    description: "Exact rollups across ALL SKUs grouped by category, supplier (primary), channel (primary), primary_reason, or recommended_action, with optional filters. Returns SKU count, 30d exposure, excess cash and units, late units, available units, recommended order cash.",
    parameters: {
      type: "object",
      properties: {
        groupBy: { type: "string", enum: ["category", "supplier", "channel", "primary_reason", "recommended_action"] },
        reason: { type: "string", enum: REASON_ENUM },
        action: { type: "string", enum: ACTION_ENUM },
        category: { type: "string", enum: CATEGORY_ENUM },
        channel: { type: "string", enum: ["all", "retail", "dtc"] },
        supplierCode: SUPPLIER_CODE,
      },
      required: ["groupBy"],
      additionalProperties: false,
    },
    execute: aggregateInventoryTool,
  },
  {
    name: "get_sku_detail",
    status: "Opening the SKU dossier…",
    label: "SKU dossier",
    description: "Full dossier for one SKU (exact code like SKU-DTC-HERO, or a product name to search): stock position, risk, recommendation headline + rationale, score breakdown, channel forecasts, supplier/mode options with order cash and OTD, open PO lines incl. partial receipts, cancellable inbound at PO cost, and key B(t) milestones.",
    parameters: {
      type: "object",
      properties: { sku: { type: "string", description: "SKU code or product name" } },
      required: ["sku"],
      additionalProperties: false,
    },
    execute: getSkuDetailTool,
  },
  {
    name: "get_suppliers",
    status: "Reviewing 15 suppliers…",
    label: "Supplier scorecard",
    description: "All 15 suppliers with OTD (n/d), actual lead time and std dev, average delay when late, open/overdue PO lines, overdue units, overdue 30d exposure, open order value at PO cost, and the deduplicated portfolio overdue exposure.",
    parameters: {
      type: "object",
      properties: {
        onlyLate: { type: "boolean", description: "Only suppliers with overdue PO lines" },
        sortBy: { type: "string", enum: ["overdue_exposure", "otd_asc", "late_lines"] },
        supplierCode: SUPPLIER_CODE,
      },
      additionalProperties: false,
    },
    execute: getSuppliersTool,
  },
  {
    name: "get_channel_performance",
    status: "Comparing Retail vs DTC…",
    label: "Channel economics",
    description: "Retail vs DTC net sales, standard COGS, variable cost, gross margin %, contribution margin %, requested/shipped/unmet units over the trailing 28, 90, or 365 days, optionally for one category.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "integer", enum: [28, 90, 365] },
        category: { type: "string", enum: CATEGORY_ENUM },
      },
      additionalProperties: false,
    },
    execute: getChannelPerformanceTool,
  },
  {
    name: "simulate_sku",
    status: "Simulating the what-if…",
    label: "SKU what-if",
    description: "Read-only in-memory what-if for one SKU: choose supplier and mode (standard/expedite), add extra delay days (to existing POs, the proposed receipt, or both), or override the order quantity. Returns baseline vs simulated first deficit day and 30d exposure, the selected option, and any scenario warning.",
    parameters: {
      type: "object",
      properties: {
        sku: { type: "string", description: "Exact SKU code" },
        mode: { type: "string", enum: ["standard", "expedite"] },
        extraDelayDays: { type: "integer", minimum: 0, maximum: 60 },
        delayScope: { type: "string", enum: ["both", "existing_pos", "proposed_receipt"] },
        supplierCode: SUPPLIER_CODE,
        overrideOrderQtyUnits: { type: "integer", minimum: 0 },
        includeConditionalReplacement: { type: "boolean" },
      },
      required: ["sku"],
      additionalProperties: false,
    },
    execute: simulateSkuTool,
  },
  {
    name: "simulate_delay",
    status: "Simulating the supplier delay…",
    label: "Delay simulation",
    description: "Joint open-PO delay impact: shifts all matching credible receipts (one supplier's, or every PO for one SKU) by extraDelayDays and recomputes deficits in memory. Returns newly exposed SKUs, extra unmet units, incremental exposure within horizonDays.",
    parameters: {
      type: "object",
      properties: {
        supplierCode: SUPPLIER_CODE,
        sku: { type: "string", description: "SKU code or product name" },
        extraDelayDays: { type: "integer", minimum: 1, maximum: 60 },
        horizonDays: { type: "integer", minimum: 7, maximum: 90 },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
    execute: simulateDelayTool,
  },
  {
    name: "allocate_reorder_budget",
    status: "Allocating the reorder budget…",
    label: "Budget allocation",
    description: "Deterministic cash-constrained reorder plan: ranks actionable reorder SKUs by objective and funds each recommended order that still fits the budget. Returns exact cash spent, remaining budget, 30d exposure addressed, selected SKUs, and top skipped SKUs that did not fit.",
    parameters: {
      type: "object",
      properties: {
        budgetDollars: { type: "number", minimum: 1, maximum: 10_000_000 },
        objective: { type: "string", enum: ["exposure_per_dollar", "highest_exposure", "earliest_deficit", "priority_score"] },
        category: { type: "string", enum: CATEGORY_ENUM },
        channel: { type: "string", enum: ["all", "retail", "dtc"] },
      },
      required: ["budgetDollars"],
      additionalProperties: false,
    },
    execute: allocateBudgetTool,
  },
  {
    name: "explain_policy",
    status: `Looking up policy ${POLICY_VERSION}…`,
    label: "Policy definition",
    description: `Authoritative definitions for planning policy ${POLICY_VERSION}.`,
    parameters: {
      type: "object",
      properties: { topic: { type: "string", enum: Object.keys(POLICY_TOPICS) } },
      required: ["topic"],
      additionalProperties: false,
    },
    execute: explainPolicyTool,
  },
];

const SQL_TOOL: ToolSpec = {
  name: "run_readonly_sql",
  status: "Running read-only SQL…",
  label: "Read-only SQL",
  description: `Ad-hoc analytical SELECT for questions the typed tools cannot answer (monthly/weekday sales trends, unmet demand by period, PO history by supplier country, receipt timing). Prefer typed tools for stockouts, exposure, excess, scores, recommendations, OTD, budgets, and simulations.\n${READONLY_SQL_SCHEMA_DOC}`,
  parameters: {
    type: "object",
    properties: {
      sql: { type: "string", description: "One PostgreSQL SELECT or WITH query" },
      purpose: { type: "string", description: "One short sentence: what this query answers" },
    },
    required: ["sql", "purpose"],
    additionalProperties: false,
  },
  execute: runReadonlySqlTool,
};

/** The 10 typed tools, plus `run_readonly_sql` only when the port can execute sandboxed SQL. */
export function buildToolRegistry(dataPort: AskDataPort): readonly ToolSpec[] {
  return dataPort.runReadonlySql ? [...TYPED_TOOLS, SQL_TOOL] : TYPED_TOOLS;
}

export function toResponsesTools(registry: readonly ToolSpec[]): ResponsesFunctionTool[] {
  return registry.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
}

/** Parses model JSON arguments and runs the tool; never throws (errors become tool output). */
export async function executeTool(registry: readonly ToolSpec[], name: string, rawArguments: string, ctx: ToolContext): Promise<ToolOutcome & { label: string }> {
  const tool = registry.find((entry) => entry.name === name);
  if (!tool) {
    return { label: name || "unknown tool", output: { error: `Unknown tool ${name}` }, summary: "Unknown tool requested", rowCount: null };
  }
  let args: unknown = {};
  if (rawArguments.trim().length > 0) {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return { label: tool.label, output: { error: "Arguments must be a JSON object" }, summary: "Malformed tool arguments", rowCount: null };
    }
  }
  try {
    return { label: tool.label, ...(await tool.execute(args, ctx)) };
  } catch {
    return { label: tool.label, output: { error: "Tool failed. Try different arguments or another tool." }, summary: "Tool execution failed", rowCount: null };
  }
}

export function toolStatus(registry: readonly ToolSpec[], name: string): string {
  return registry.find((entry) => entry.name === name)?.status ?? "Working…";
}
