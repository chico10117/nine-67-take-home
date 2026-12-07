import { getAiReadonlySql } from "@db/client";
import { DEFAULT_AS_OF_DATE } from "@/contracts";
import {
  executeSandboxedReadonlySql,
  getChannelPerformance,
  getSkuDetail,
  getSnapshotSummary,
  getSuppliersSummary,
  listAllSnapshotItems,
  listInventory,
  loadProductFactsBySku,
  loadProductFactsForSupplier,
  searchSkuCandidates,
  searchSupplierCandidates,
  simulateSkuByCode,
  SnapshotNotFoundError,
} from "@/inventory";
import type { AskDataPort } from "@/questions";

const baseInventoryAskDataPort: AskDataPort = {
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
  async listInventory(tenantId, query) {
    const result = await listInventory(tenantId, query);
    if (!result) {
      throw new SnapshotNotFoundError("No active planning snapshot found for tenant.");
    }
    return result;
  },
  async getSkuDetail(tenantId, sku) {
    return getSkuDetail(tenantId, sku);
  },
  async simulateSkuByCode(tenantId, sku, input) {
    return simulateSkuByCode(tenantId, sku, input);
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

/**
 * Shared AskDataPort for `/api/ask` and `/api/ask/stream`.
 * Evaluates `getAiReadonlySql()` lazily so `run_readonly_sql` is registered only when
 * `AI_READONLY_DATABASE_URL` (`meridian_ai_reader`) is configured in the active environment.
 */
export function getInventoryAskDataPort(): AskDataPort {
  const aiSql = getAiReadonlySql();
  if (!aiSql) return baseInventoryAskDataPort;
  return {
    ...baseInventoryAskDataPort,
    runReadonlySql(tenantId, sql) {
      return executeSandboxedReadonlySql(tenantId, sql, aiSql);
    },
  };
}
