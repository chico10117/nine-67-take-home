import type { CategoryCode } from "@/contracts/constants";
import type {
  ChannelEconomicsDto,
  InventoryListItemDto,
  InventoryListQuery,
  InventoryListResponseDto,
  SimulateRequest,
  SimulateResponseDto,
  ProductPlanningFacts,
  SkuDetailDto,
  SnapshotSummaryDto,
  SuppliersResponseDto,
} from "@/contracts/inventory";

/**
 * Narrow supplier identity used for intent parsing.
 * Names and codes only — never balances, OTD rates, or PO lines.
 */
export interface SupplierMeta {
  readonly supplierCode: string;
  readonly name: string;
}

export interface SkuCandidateHit {
  readonly sku: string;
  readonly name: string;
  readonly category: CategoryCode;
  /** True when the query equals this SKU code (case-insensitive). */
  readonly exactSku: boolean;
}

export interface SupplierCandidateHit {
  readonly supplierCode: string;
  readonly name: string;
  /** True when the query equals this supplier code (case-insensitive). */
  readonly exactCode: boolean;
}

/**
 * Channel window economics. `grossMarginPct` and `contributionMarginPct` are percent
 * points (35.03 means 35.03%), matching `ChannelEconomicsDto` and `AskPanel` percent cells.
 * Money fields are integer cents.
 */
export interface ChannelPerformanceResult {
  readonly days: 28 | 90 | 365;
  readonly asOfDate: string;
  readonly category: CategoryCode | null;
  readonly channels: readonly ChannelEconomicsDto[];
}

/**
 * Injectable read port. Implementations live in `src/inventory` and must scope every
 * query by the authenticated `tenantId`. Unit tests pass a deterministic fake.
 * `/api/ask` receives the real port from the route module — this package never imports it.
 */
export interface AskDataPort {
  getSnapshotSummary(tenantId: string): Promise<SnapshotSummaryDto>;
  listAllSnapshotItems(tenantId: string): Promise<readonly InventoryListItemDto[]>;
  getSkuDetail(tenantId: string, sku: string): Promise<SkuDetailDto | null>;
  getSuppliersSummary(tenantId: string): Promise<SuppliersResponseDto>;
  getChannelPerformance(
    tenantId: string,
    days: 28 | 90 | 365,
    category?: CategoryCode,
    asOfDate?: string,
  ): Promise<ChannelPerformanceResult>;
  loadProductFactsBySku(
    tenantId: string,
    sku: string,
    asOfDate?: string,
  ): Promise<ProductPlanningFacts | null>;
  loadProductFactsForSupplier(
    tenantId: string,
    supplierCode: string,
    asOfDate?: string,
  ): Promise<readonly ProductPlanningFacts[]>;
  searchSkuCandidates(
    tenantId: string,
    query: string,
    limit?: number,
  ): Promise<readonly SkuCandidateHit[]>;
  searchSupplierCandidates(
    tenantId: string,
    query: string,
    limit?: number,
  ): Promise<readonly SupplierCandidateHit[]>;
  /** Optional exact filtered/sorted page with pre-pagination totals (grounded assistant `query_inventory`). */
  listInventory?(tenantId: string, query: InventoryListQuery): Promise<InventoryListResponseDto>;
  /** Optional read-only in-memory what-if (grounded assistant `simulate_sku`). */
  simulateSkuByCode?(tenantId: string, sku: string, input: SimulateRequest): Promise<SimulateResponseDto | null>;
  /**
   * Optional sandboxed SQL as `meridian_ai_reader` (SELECT-only + per-tenant RLS).
   * When absent, the `run_readonly_sql` tool is not registered.
   */
  runReadonlySql?(tenantId: string, sql: string): Promise<ReadonlySqlToolResult>;
}

/** Structural mirror of `SandboxedSqlResult` (this package never imports `src/inventory`). */
export type ReadonlySqlToolResult =
  | {
      ok: true;
      sql: string;
      columns: string[];
      rows: Array<Record<string, string | number | null>>;
      rowCount: number;
      truncated: boolean;
      durationMs: number;
    }
  | { ok: false; sql: string | null; error: string; hint: string | null; durationMs: number };
