import type { CategoryCode } from "@/contracts/constants";
import type {
  ChannelEconomicsDto,
  InventoryListItemDto,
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
}
