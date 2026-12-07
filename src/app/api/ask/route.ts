import { DEFAULT_AS_OF_DATE } from "@/contracts";
import {
  getChannelPerformance,
  getSkuDetail,
  getSnapshotSummary,
  getSuppliersSummary,
  listAllSnapshotItems,
  loadProductFactsBySku,
  loadProductFactsForSupplier,
  searchSkuCandidates,
  searchSupplierCandidates,
  SnapshotNotFoundError,
} from "@/inventory";
import { createAskPostHandler, type AskDataPort } from "@/questions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const inventoryAskDataPort: AskDataPort = {
  async getSnapshotSummary(tenantId) {
    const summary = await getSnapshotSummary(tenantId);
    if (!summary) {
      throw new SnapshotNotFoundError("No active planning snapshot found for tenant.");
    }
    return summary;
  },
  async listAllSnapshotItems(tenantId) {
    const result = await listAllSnapshotItems(tenantId);
    if (!result) {
      throw new SnapshotNotFoundError("No active planning snapshot found for tenant.");
    }
    return result.items;
  },
  async getSkuDetail(tenantId, sku) {
    return getSkuDetail(tenantId, sku);
  },
  async getSuppliersSummary(tenantId) {
    return getSuppliersSummary(tenantId);
  },
  async getChannelPerformance(tenantId, days, category, asOfDate) {
    const resolvedAsOf =
      asOfDate ?? (await getSnapshotSummary(tenantId))?.asOfDate ?? DEFAULT_AS_OF_DATE;
    const channels = await getChannelPerformance(tenantId, days, category, resolvedAsOf);
    return {
      days,
      asOfDate: resolvedAsOf,
      category: category ?? null,
      channels,
    };
  },
  async loadProductFactsBySku(tenantId, sku, asOfDate) {
    const loaded = await loadProductFactsBySku(tenantId, sku, asOfDate);
    return loaded?.facts ?? null;
  },
  async loadProductFactsForSupplier(tenantId, supplierCode, asOfDate) {
    return loadProductFactsForSupplier(tenantId, supplierCode, asOfDate);
  },
  async searchSkuCandidates(tenantId, query, limit) {
    const needle = query.trim().toUpperCase();
    const hits = await searchSkuCandidates(tenantId, query, limit);
    return hits.map((hit) => ({
      ...hit,
      exactSku: hit.sku.toUpperCase() === needle,
    }));
  },
  async searchSupplierCandidates(tenantId, query, limit) {
    const needle = query.trim().toUpperCase();
    const hits = await searchSupplierCandidates(tenantId, query, limit);
    return hits.map((hit) => ({
      ...hit,
      exactCode: hit.supplierCode.toUpperCase() === needle,
    }));
  },
};

export const POST = createAskPostHandler({ dataPort: inventoryAskDataPort });
