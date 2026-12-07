import { CATEGORY_CODES, CATEGORY_META, type CategoryCode } from "@/contracts/constants";
import { SUPPLIER_CATALOG } from "@/seed/catalog";
import type { SupplierMeta } from "@/questions/types";

/** Static 15-supplier allowlist. Codes and names only — lead times and tiers stay out of prompts. */
export const STATIC_SUPPLIERS: readonly SupplierMeta[] = SUPPLIER_CATALOG.map((supplier) => ({
  supplierCode: supplier.code,
  name: supplier.name,
}));

export function categoryPromptLines(): string {
  return CATEGORY_CODES.map((code) => `${code} (${CATEGORY_META[code].label})`).join("; ");
}

/**
 * Exactly the static allowlist, with a live name override when the tenant renamed a code.
 * Extra tenant rows are ignored so the prompt cannot grow with operational data.
 */
export function suppliersForPrompt(live: readonly SupplierMeta[]): readonly SupplierMeta[] {
  const liveNames = new Map<string, string>();
  for (const supplier of live) {
    const code = supplier.supplierCode.trim().toUpperCase();
    const name = supplier.name.trim();
    if (code.length > 0 && name.length > 0 && !liveNames.has(code)) {
      liveNames.set(code, name);
    }
  }
  return STATIC_SUPPLIERS.map((supplier) => {
    const override = liveNames.get(supplier.supplierCode);
    return override ? { supplierCode: supplier.supplierCode, name: override } : supplier;
  });
}

export function categoryLabel(code: CategoryCode): string {
  return CATEGORY_META[code].label;
}
