import { describe, expect, it } from "vitest";
import {
  AskResponseDtoSchema,
  CATEGORY_META,
  InventoryListResponseDtoSchema,
  ParsedAskIntentSchema,
  SkuDetailDtoSchema,
  SnapshotSummaryDtoSchema,
  SuppliersResponseDtoSchema,
  TOTAL_SKU_COUNT,
} from "@/contracts";
import {
  FIXTURE_ASK_RESPONSE,
  FIXTURE_INVENTORY_LIST,
  FIXTURE_SKU_DETAIL,
  FIXTURE_SNAPSHOT_SUMMARY,
  FIXTURE_SUPPLIERS,
} from "@/contracts/fixtures";

describe("frozen contracts & fixtures", () => {
  it("reconciles category SKU target counts to 200", () => {
    const sum = Object.values(CATEGORY_META).reduce((acc, m) => acc + m.targetSkuCount, 0);
    expect(sum).toBe(TOTAL_SKU_COUNT);
  });

  it("validates all UI fixtures against strict Zod schemas", () => {
    expect(() => SnapshotSummaryDtoSchema.parse(FIXTURE_SNAPSHOT_SUMMARY)).not.toThrow();
    expect(() => InventoryListResponseDtoSchema.parse(FIXTURE_INVENTORY_LIST)).not.toThrow();
    expect(() => SkuDetailDtoSchema.parse(FIXTURE_SKU_DETAIL)).not.toThrow();
    expect(() => SuppliersResponseDtoSchema.parse(FIXTURE_SUPPLIERS)).not.toThrow();
    expect(() => AskResponseDtoSchema.parse(FIXTURE_ASK_RESPONSE)).not.toThrow();
  });

  it("accepts filtered and grouped Ask intents and delay_sensitivity simulation", () => {
    const stockoutGrouped = ParsedAskIntentSchema.parse({
      intent: "stockouts",
      days: 30,
      category: "kitchen_cookware",
      groupBy: "category",
    });
    expect(stockoutGrouped.intent).toBe("stockouts");

    const sim = ParsedAskIntentSchema.parse({
      intent: "delay_sensitivity",
      supplierCode: "SUP-04",
      extraDelayDays: 10,
    });
    expect(sim.intent).toBe("delay_sensitivity");
  });

  it("rejects unknown fields (e.g. arbitrary SQL injection keys) in Ask intents", () => {
    const bad = ParsedAskIntentSchema.safeParse({
      intent: "stockouts",
      days: 30,
      sql: "SELECT * FROM users",
    });
    expect(bad.success).toBe(false);
  });

  it("rejects delay_sensitivity without supplierCode or skuQuery", () => {
    const bad = ParsedAskIntentSchema.safeParse({
      intent: "delay_sensitivity",
      extraDelayDays: 7,
    });
    expect(bad.success).toBe(false);
  });
});
