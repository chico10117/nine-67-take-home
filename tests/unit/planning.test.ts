import { describe, expect, it } from "vitest";
import { DEFAULT_AS_OF_DATE, DEFAULT_POLICY } from "@/contracts/constants";
import {
  DailyBalancePointDtoSchema,
  InventoryListItemDtoSchema,
  type OpenPoLineDto,
  type ProductPlanningFacts,
  type SalesDayFact,
  SupplierOptionDtoSchema,
  type SupplierSourceFact,
} from "@/contracts/inventory";
import { addDaysIso, weekdayUtc } from "@/planning/dates";
import { planProduct } from "@/planning/evaluate";
import { evaluateProduct } from "@/planning/index";
import { chooseWinner } from "@/planning/options";

export const AS_OF = DEFAULT_AS_OF_DATE;
/** Flat history long enough that every 56-day residual has a full prior window. */
export const STABLE_DAYS = 112;

export function expectFiniteTree(value: unknown): void {
  const walk = (node: unknown, depth: number): void => {
    if (depth > 12) return;
    if (typeof node === "number") {
      expect(Number.isFinite(node)).toBe(true);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const child of Object.values(node)) walk(child, depth + 1);
    }
  };
  walk(value, 0);
}

export function sourceFact(
  overrides: Partial<SupplierSourceFact> & Pick<SupplierSourceFact, "supplierCode" | "supplierName">,
): SupplierSourceFact {
  return {
    isPrimary: false,
    quotedStandardLeadDays: 14,
    standardFreightCents: 2_500,
    expediteAvailable: false,
    quotedExpediteLeadDays: null,
    expediteFreightCents: null,
    expediteUnitSurchargeCents: 0,
    moqUnits: 1,
    packSizeUnits: 1,
    priceTiers: [{ minQtyUnits: 1, unitCostCents: 2_000 }],
    skuCompletedLeadDays: [],
    supplierCompletedLeadDays: [],
    supplierOtdNumerator: 90,
    supplierOtdDenominator: 100,
    supplierAvgDelayWhenLateDays: 0,
    ...overrides,
  };
}

export function poLine(
  overrides: Partial<OpenPoLineDto> & Pick<OpenPoLineDto, "poNumber" | "supplierCode" | "originalPromiseDate">,
): OpenPoLineDto {
  const orderedUnits = overrides.orderedUnits ?? 100;
  const receivedUnits = overrides.receivedUnits ?? 0;
  return {
    lineNumber: 1,
    supplierName: overrides.supplierCode,
    sku: "SKU-TEST",
    orderDate: "2026-11-01",
    confirmedEtaDate: null,
    effectiveEtaDate: overrides.confirmedEtaDate === undefined ? overrides.originalPromiseDate : overrides.confirmedEtaDate,
    orderedUnits,
    receivedUnits,
    remainingUnits: Math.max(0, orderedUnits - receivedUnits),
    unitCostCents: 1_000,
    isLate: overrides.originalPromiseDate < AS_OF,
    daysLate: 0,
    isUncertainOverdue: overrides.originalPromiseDate < AS_OF && (overrides.confirmedEtaDate ?? null) === null,
    isCancellable: false,
    receipts: [],
    ...overrides,
  };
}

export function historyByBack(
  days: number,
  valueAt: (daysBack: number) => { retail: number; dtc: number },
): SalesDayFact[] {
  const rows: SalesDayFact[] = [];
  for (let back = days; back >= 1; back -= 1) {
    const date = addDaysIso(AS_OF, -back);
    const demand = valueAt(back);
    rows.push({
      date,
      weekday: weekdayUtc(date),
      retailRequested: demand.retail,
      retailShipped: 0,
      retailNetRevenueCents: 0,
      retailVariableCostCents: 0,
      dtcRequested: demand.dtc,
      dtcShipped: 0,
      dtcNetRevenueCents: 0,
      dtcVariableCostCents: 0,
    });
  }
  return rows;
}

export function steadyHistory(days: number, retailPerDay: number, dtcPerDay = 0): SalesDayFact[] {
  return historyByBack(days, () => ({ retail: retailPerDay, dtc: dtcPerDay }));
}

export function productFacts(
  overrides: Partial<ProductPlanningFacts> & Pick<ProductPlanningFacts, "sku">,
): ProductPlanningFacts {
  return {
    name: overrides.sku,
    description: `${overrides.sku} planning fixture`,
    category: "kitchen_cookware",
    standardCostCents: 1_000,
    onHandUnits: 0,
    reservedUnits: 0,
    isPinnedScenario: false,
    defaultRetailNetPriceCents: 1_000,
    defaultRetailVariableCostCents: 0,
    defaultDtcNetPriceCents: 1_000,
    defaultDtcVariableCostCents: 0,
    salesHistory: [],
    openPoLines: [],
    sources: [
      sourceFact({
        supplierCode: "SUP-PRIMARY",
        supplierName: "Primary Mill",
        isPrimary: true,
      }),
    ],
    ...overrides,
  };
}

function optionFor(result: ReturnType<typeof evaluateProduct>, supplierCode: string, variant?: string) {
  const found = result.supplierOptions.find(
    (option) => option.supplierCode === supplierCode && (variant === undefined || option.variant === variant),
  );
  expect(found).toBeDefined();
  return found!;
}

describe("zero demand", () => {
  it.each([
    { onHandUnits: 12, excessUnits: 10, action: "stop_buying", deadline: AS_OF },
    { onHandUnits: 2, excessUnits: 0, action: "hold", deadline: null },
  ])("counts $excessUnits idle units as excess with null DOS ($action)", ({ onHandUnits, excessUnits, action, deadline }) => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-ZERO",
        name: "Idle SKU",
        onHandUnits,
        reservedUnits: 2,
      }),
    );

    expect(result.summary.availableUnits).toBe(excessUnits);
    expect(result.summary.excessUnits).toBe(excessUnits);
    expect(result.summary.daysOfSupply).toBeNull();
    expect(result.summary.safetyStockUnits).toBe(0);
    expect(result.summary.reorderPointUnits).toBe(0);
    expect(result.summary.priorityScore).toBe(result.summary.excessValueCents / DEFAULT_POLICY.scoreExcessCashCapCents * 100);
    expect(result.summary.recommendedAction).toBe(action);
    expect(result.summary.actionDeadlineDate).toBe(deadline);
    expect(result.summary.recommendedQtyUnits).toBe(0);
    expect(result.summary.forecast30dUnits).toBe(0);
    expect(result.summary.firstDeficitDay).toBeNull();
    expect(result.pooledResidualStdUnits).toBe(0);
    expect(result.channelForecasts.every((channel) => channel.weightedBaseVelocity === 0)).toBe(true);
    expectFiniteTree(result);
    expect(() => InventoryListItemDtoSchema.parse(result.summary)).not.toThrow();
  });
});

describe("retail seasonality bypass", () => {
  it("keeps a flat factor of 1 when weekends are zero", () => {
    // Mon–Fri = 10, Sat–Sun = 0 for 8 exact weeks (as-of is Monday).
    // Each 7/21/28-day window is whole weeks, so every raw mean is 50/7.
    const retailByWeekday = [0, 10, 10, 10, 10, 10, 0];
    const facts = productFacts({
      sku: "SKU-WEEKEND",
      salesHistory: historyByBack(56, (back) => ({
        retail: retailByWeekday[weekdayUtc(addDaysIso(AS_OF, -back))] ?? 0,
        dtc: 0,
      })),
    });
    const bundle = planProduct(facts);
    const retail = bundle.result.channelForecasts[0];
    expect(retail?.channel).toBe("retail");
    expect(retail?.seasonalityApplied).toBe(false);
    expect(retail?.velocityMethod).toBe("retail_15_45_40");
    expect(retail?.weightedBaseVelocity).toBeCloseTo(50 / 7, 10);
    expect(retail?.dailyTrendRate).toBe(0);
    expect(bundle.model.retail.seasonality.every((factor) => factor === 1)).toBe(true);

    const weekend = bundle.model.retailDaily[1] ?? 0;
    const weekday = bundle.model.retailDaily[3] ?? 0;
    expect(weekend).toBeCloseTo(50 / 7, 10);
    expect(weekday).toBeCloseTo(50 / 7, 10);
    expect(Number.isFinite(weekend)).toBe(true);
    for (let day = 1; day <= 14; day += 1) {
      expect(bundle.model.retailDaily[day]).toBeCloseTo(50 / 7, 10);
    }
  });
});

describe("retail velocity", () => {
  it("uses a 56-day flat mean when fewer than 8 PO days are active", () => {
    // One 560-unit wholesale receipt on day-back 3. sum/56 = 10.
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-LUMP",
        salesHistory: historyByBack(56, (back) => ({ retail: back === 3 ? 560 : 0, dtc: 0 })),
      }),
    );
    const retail = result.channelForecasts[0];
    expect(retail?.velocityMethod).toBe("retail_flat_56d");
    expect(retail?.weightedBaseVelocity).toBe(10);
    expect(retail?.seasonalityApplied).toBe(false);
    expect(retail?.trendApplied).toBe(false);
    expect(retail?.dailyTrendRate).toBe(0);
    expect(result.summary.forecast30dUnits).toBe(300);
  });

  it("uses 15/45/40 weights once 8 or more PO days are active", () => {
    // Days 1–7 at 20 (mean 20). Days 8–28 at 0. Days 29–36 at 10 (8 days, mean 80/28).
    // Active days = 15. v = 0.15*20 + 0.45*0 + 0.40*(80/28) = 29/7.
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-WEIGHTED",
        salesHistory: historyByBack(56, (back) => {
          if (back >= 1 && back <= 7) return { retail: 20, dtc: 0 };
          if (back >= 29 && back <= 36) return { retail: 10, dtc: 0 };
          return { retail: 0, dtc: 0 };
        }),
      }),
    );
    const retail = result.channelForecasts[0];
    expect(retail?.velocityMethod).toBe("retail_15_45_40");
    expect(retail?.weightedBaseVelocity).toBeCloseTo(29 / 7, 10);
    expect(retail?.seasonalityApplied).toBe(false);
  });
});

describe("DTC weekday seasonality", () => {
  it("shrinks with alpha 0.25, clamps, and renormalizes seven factors to mean 1", () => {
    // 182 days = 26 of each weekday. Means Sun..Sat = [2, 4, 4, 4, 4, 4, 40].
    const means = [2, 4, 4, 4, 4, 4, 40];
    const overall = means.reduce((sum, value) => sum + value, 0) / 7;
    const alpha = 0.25;
    const unclamped = means.map((mean) => (mean + alpha * overall) / (overall * 1.25));
    const clamped = unclamped.map((factor) => Math.min(2.5, Math.max(0.35, factor)));
    const scale = 7 / clamped.reduce((sum, factor) => sum + factor, 0);
    const expected = clamped.map((factor) => factor * scale);

    expect(unclamped[6]).toBeGreaterThan(2.5);
    expect(expected.reduce((sum, factor) => sum + factor, 0) / 7).toBeCloseTo(1, 12);

    const bundle = planProduct(
      productFacts({
        sku: "SKU-DTC-SEAS",
        salesHistory: historyByBack(182, (back) => ({
          retail: 0,
          dtc: means[weekdayUtc(addDaysIso(AS_OF, -back))] ?? 0,
        })),
      }),
    );
    const dtc = bundle.result.channelForecasts[1];
    expect(dtc?.seasonalityApplied).toBe(true);
    expect(dtc?.velocityMethod).toBe("dtc_50_30_20");
    expect(bundle.result.channelForecasts[0]?.seasonalityApplied).toBe(false);
    expect(bundle.model.dtc.seasonality).toHaveLength(7);
    bundle.model.dtc.seasonality.forEach((factor, index) => {
      expect(factor).toBeCloseTo(expected[index] ?? Number.NaN, 10);
    });
    const factorMean = bundle.model.dtc.seasonality.reduce((sum, factor) => sum + factor, 0) / 7;
    expect(factorMean).toBeCloseTo(1, 12);

    // Every complete week has the same deseasonalized mean, so all three velocity windows match.
    let deseasoned = 0;
    for (let weekday = 0; weekday < 7; weekday += 1) {
      deseasoned += (means[weekday] ?? 0) / (expected[weekday] ?? 1);
    }
    expect(dtc?.weightedBaseVelocity).toBeCloseTo(deseasoned / 7, 8);
    expect(dtc?.trendApplied).toBe(true);
    expect(dtc?.dailyTrendRate).toBeCloseTo(0, 10);
  });
});

describe("support-gated trend", () => {
  it("stays off below 4 active days or below 10 units, and clips to ±0.005", () => {
    const sparseDays = evaluateProduct(
      productFacts({
        sku: "SKU-TREND-DAYS",
        salesHistory: historyByBack(56, (back) => {
          if (back <= 3) return { retail: 50, dtc: 0 };
          if (back >= 29 && back <= 40) return { retail: 10, dtc: 0 };
          return { retail: 0, dtc: 0 };
        }),
      }),
    );
    expect(sparseDays.channelForecasts[0]?.trendApplied).toBe(false);
    expect(sparseDays.channelForecasts[0]?.dailyTrendRate).toBe(0);
    expect(sparseDays.channelForecasts[0]?.trendSkipReason).toMatch(/active days/i);

    const sparseUnits = evaluateProduct(
      productFacts({
        sku: "SKU-TREND-UNITS",
        salesHistory: historyByBack(56, (back) => {
          if (back <= 4) return { retail: 2, dtc: 0 };
          if (back >= 29 && back <= 32) return { retail: 10, dtc: 0 };
          return { retail: 0, dtc: 0 };
        }),
      }),
    );
    expect(sparseUnits.channelForecasts[0]?.trendApplied).toBe(false);
    expect(sparseUnits.channelForecasts[0]?.dailyTrendRate).toBe(0);
    expect(sparseUnits.channelForecasts[0]?.trendSkipReason).toMatch(/10/);

    const rising = evaluateProduct(
      productFacts({
        sku: "SKU-TREND-UP",
        salesHistory: historyByBack(STABLE_DAYS, (back) => ({ retail: back <= 28 ? 100 : back <= 56 ? 1 : 1, dtc: 0 })),
      }),
    );
    expect(rising.channelForecasts[0]?.trendApplied).toBe(true);
    expect(rising.channelForecasts[0]?.dailyTrendRate).toBe(0.005);
    expect(rising.channelForecasts[0]?.trendSkipReason).toBeNull();

    const falling = evaluateProduct(
      productFacts({
        sku: "SKU-TREND-DOWN",
        salesHistory: historyByBack(STABLE_DAYS, (back) => ({ retail: back <= 28 ? 1 : back <= 56 ? 100 : 1, dtc: 0 })),
      }),
    );
    expect(falling.channelForecasts[0]?.trendApplied).toBe(true);
    expect(falling.channelForecasts[0]?.dailyTrendRate).toBe(-0.005);
  });
});

describe("lead-time fallback", () => {
  it("prefers sku history, then the supplier pool, then the quoted fallback", () => {
    const skuLeads = [10, 12, 14, 16, 18, 20, 22, 24];
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-LEAD",
        onHandUnits: 20,
        sources: [
          sourceFact({
            supplierCode: "SUP-HIST",
            supplierName: "History Mill",
            isPrimary: true,
            skuCompletedLeadDays: skuLeads,
            supplierCompletedLeadDays: [1, 1],
          }),
          sourceFact({
            supplierCode: "SUP-POOL",
            supplierName: "Pooled Mill",
            skuCompletedLeadDays: [100, 100, 100, 100, 100, 100, 100],
            supplierCompletedLeadDays: [10, 20],
          }),
          sourceFact({
            supplierCode: "SUP-QUOTE",
            supplierName: "Quoted Mill",
            quotedStandardLeadDays: 14,
            supplierCompletedLeadDays: [9],
          }),
          sourceFact({
            supplierCode: "SUP-SHORT",
            supplierName: "Short Quote Mill",
            quotedStandardLeadDays: 3,
          }),
        ],
      }),
    );

    const history = optionFor(result, "SUP-HIST");
    expect(history.leadTimeSource).toBe("sku_supplier_history");
    expect(history.leadTimeMeanDays).toBe(17);
    expect(history.leadTimeStdDays).toBeCloseTo(Math.sqrt(24), 12);

    const pooled = optionFor(result, "SUP-POOL");
    expect(pooled.leadTimeSource).toBe("supplier_pooled");
    expect(pooled.leadTimeMeanDays).toBe(15);
    expect(pooled.leadTimeStdDays).toBeCloseTo(Math.sqrt(50), 12);

    const quoted = optionFor(result, "SUP-QUOTE");
    expect(quoted.leadTimeSource).toBe("quoted_fallback");
    expect(quoted.leadTimeMeanDays).toBe(14);
    expect(quoted.leadTimeStdDays).toBe(2);

    const shortQuote = optionFor(result, "SUP-SHORT");
    expect(shortQuote.leadTimeSource).toBe("quoted_fallback");
    expect(shortQuote.leadTimeMeanDays).toBe(3);
    expect(shortQuote.leadTimeStdDays).toBe(1);
  });
});

describe("projected balance boundaries", () => {
  const flat = steadyHistory(STABLE_DAYS, 1);

  it("counts day 30 as a stockout and day 31 as outside the 30-day score", () => {
    // v = 1, g = 0, sigma_d = 0, sigma_L = 2, SS = ceil(1.645 * 2) = 4, ROP = 18.
    // Contribution is 0, so s = 0.7 * (31 - d) / 30.
    const inside = evaluateProduct(productFacts({ sku: "SKU-DAY-30", onHandUnits: 29, salesHistory: flat }));
    expect(inside.pooledResidualStdUnits).toBe(0);
    expect(inside.summary.safetyStockUnits).toBe(4);
    expect(inside.summary.reorderPointUnits).toBe(18);
    const day29 = inside.dailyBalance.find((point) => point.dayIndex === 29);
    const day30 = inside.dailyBalance.find((point) => point.dayIndex === 30);
    expect(day29?.closingUnits).toBe(0);
    expect(day29?.isDeficit).toBe(false);
    expect(day30?.closingUnits).toBe(-1);
    expect(day30?.isDeficit).toBe(true);
    expect(inside.summary.firstDeficitDay).toBe(30);
    expect(inside.scoreBreakdown.stockoutComponent).toBeCloseTo(100 * (0.7 / 30), 8);
    expect(inside.summary.priorityScore).toBeCloseTo(100 * (0.7 / 30), 8);
    expect(inside.scoreBreakdown.winningReason).toBe("stockout_risk");

    const outside = evaluateProduct(productFacts({ sku: "SKU-DAY-31", onHandUnits: 30, salesHistory: flat }));
    const boundary = outside.dailyBalance.find((point) => point.dayIndex === 30);
    const next = outside.dailyBalance.find((point) => point.dayIndex === 31);
    expect(boundary?.closingUnits).toBe(0);
    expect(boundary?.isDeficit).toBe(false);
    expect(next?.closingUnits).toBe(-1);
    expect(next?.isDeficit).toBe(true);
    expect(outside.summary.firstDeficitDay).toBe(31);
    expect(outside.scoreBreakdown.stockoutComponent).toBe(0);
    expect(outside.summary.priorityScore).toBe(0);
  });

  it("does not treat an exact zero close or binary dust as a deficit", () => {
    const exact = evaluateProduct(productFacts({ sku: "SKU-ZERO-CLOSE", onHandUnits: 30, salesHistory: flat }));
    const exactDay = exact.dailyBalance.find((point) => point.dayIndex === 30);
    expect(exactDay?.closingUnits).toBe(0);
    expect(exactDay?.isDeficit).toBe(false);

    // 112 days at 0.1 → v = 0.1 exactly, g = 0. Thirty subtractions from 3 leave ~1e-15.
    const dusty = evaluateProduct(
      productFacts({
        sku: "SKU-DUST",
        onHandUnits: 3,
        salesHistory: steadyHistory(STABLE_DAYS, 0.1),
      }),
    );
    const dustyDay = dusty.dailyBalance.find((point) => point.dayIndex === 30);
    expect(dustyDay?.closingUnits).toBeGreaterThan(-1e-9);
    expect(dustyDay?.closingUnits).toBeLessThan(1e-9);
    expect(dustyDay?.closingUnits).not.toBe(0);
    expect(dustyDay?.isDeficit).toBe(false);
    expect(dusty.summary.firstDeficitDay).toBe(31);
  });
});

describe("inbound accounting", () => {
  it("keeps only the unreceived remainder of a partial receipt", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-PARTIAL",
        openPoLines: [
          poLine({
            poNumber: "PO-PART",
            supplierCode: "SUP-PRIMARY",
            sku: "SKU-PARTIAL",
            originalPromiseDate: "2026-12-20",
            confirmedEtaDate: null,
            orderedUnits: 1_000,
            receivedUnits: 600,
            isCancellable: false,
          }),
        ],
      }),
    );
    expect(result.summary.firmInboundUnits).toBe(400);
    expect(result.summary.uncertainOverdueUnits).toBe(0);
    const receipts = result.dailyBalance.reduce((sum, point) => sum + point.credibleReceiptUnits, 0);
    expect(receipts).toBe(400);
    const arrival = result.dailyBalance.find((point) => point.date === "2026-12-20");
    expect(arrival?.dayIndex).toBe(14);
    expect(arrival?.credibleReceiptUnits).toBe(400);
    expect(arrival?.closingUnits).toBe(400);
  });

  it("holds an unconfirmed overdue PO out of the balance and confirms it when it covers the horizon", () => {
    const covered = evaluateProduct(
      productFacts({
        sku: "SKU-LATE-COVER",
        salesHistory: steadyHistory(STABLE_DAYS, 1),
        openPoLines: [
          poLine({
            poNumber: "PO-LATE",
            supplierCode: "SUP-PRIMARY",
            supplierName: "Primary Mill",
            sku: "SKU-LATE-COVER",
            originalPromiseDate: "2026-11-20",
            confirmedEtaDate: null,
            orderedUnits: 400,
            receivedUnits: 0,
          }),
        ],
      }),
    );
    expect(covered.summary.firmInboundUnits).toBe(0);
    expect(covered.summary.uncertainOverdueUnits).toBe(400);
    expect(covered.summary.lateUnits).toBe(400);
    expect(covered.dailyBalance.every((point) => point.credibleReceiptUnits === 0)).toBe(true);
    expect(covered.summary.firstDeficitDay).toBe(1);
    expect(covered.summary.recommendedAction).toBe("confirm_or_expedite_po");
    expect(covered.summary.recommendedQtyUnits).toBe(0);

    const ignored = evaluateProduct(
      productFacts({
        sku: "SKU-LATE-SHORT",
        salesHistory: steadyHistory(STABLE_DAYS, 1),
        openPoLines: [
          poLine({
            poNumber: "PO-SHORT",
            supplierCode: "SUP-PRIMARY",
            sku: "SKU-LATE-SHORT",
            originalPromiseDate: "2026-11-20",
            confirmedEtaDate: null,
            orderedUnits: 2,
            receivedUnits: 0,
          }),
        ],
      }),
    );
    expect(ignored.summary.uncertainOverdueUnits).toBe(2);
    expect(ignored.summary.firmInboundUnits).toBe(0);
    expect(ignored.summary.recommendedAction).toBe("reorder");
    expect(ignored.summary.recommendedQtyUnits).toBeGreaterThan(0);
  });

  it("follows up on a confirmed late receipt from the secondary supplier", () => {
    const result = evaluateProduct(productFacts({
      sku: "SKU-ORG-030",
      onHandUnits: 500,
      salesHistory: steadyHistory(STABLE_DAYS, 10),
      sources: [
        sourceFact({ supplierCode: "SUP-07", supplierName: "Primary Works", isPrimary: true }),
        sourceFact({ supplierCode: "SUP-08", supplierName: "Secondary Works" }),
      ],
      openPoLines: [poLine({
        poNumber: "PO-SECONDARY",
        supplierCode: "SUP-08",
        supplierName: "Secondary Works",
        originalPromiseDate: "2026-11-30",
        confirmedEtaDate: "2026-12-19",
        orderedUnits: 1116,
      })],
    }));
    expect(result.summary).toMatchObject({
      primarySupplierCode: "SUP-07",
      recommendedSupplierCode: "SUP-08",
      recommendedAction: "confirm_or_expedite_po",
      uncertainOverdueUnits: 0,
    });
    expect(result.recommendationHeadline).toContain("PO-SECONDARY with Secondary Works");
  });

  it("follows up on the oldest uncertain overdue line, breaking ties by remaining units and PO number", () => {
    const overdue = (poNumber: string, originalPromiseDate: string, orderedUnits: number, confirmedEtaDate: string | null = null) =>
      poLine({ poNumber, originalPromiseDate, orderedUnits, confirmedEtaDate, supplierCode: "SUP-08" });
    const result = evaluateProduct(productFacts({
      sku: "SKU-FOLLOWUP",
      onHandUnits: 500,
      salesHistory: steadyHistory(STABLE_DAYS, 10),
      openPoLines: [
        overdue("PO-CONFIRMED", "2026-11-21", 100, "2026-12-20"),
        overdue("PO-NEWER", "2026-12-01", 100),
        overdue("PO-B", "2026-11-29", 40),
        overdue("PO-A", "2026-11-29", 40),
        overdue("PO-SMALL", "2026-11-29", 30),
      ],
    }));
    expect(result.recommendationHeadline).toContain("PO-A with SUP-08");
  });

  it("treats a revised ETA already before as-of as uncertain overdue", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-REVISED",
        onHandUnits: 10,
        openPoLines: [
          poLine({
            poNumber: "PO-REVISED",
            supplierCode: "SUP-PRIMARY",
            sku: "SKU-REVISED",
            originalPromiseDate: "2026-12-20",
            confirmedEtaDate: "2026-12-01",
            orderedUnits: 9_999,
            receivedUnits: 0,
          }),
        ],
      }),
    );
    expect(result.summary.firmInboundUnits).toBe(0);
    expect(result.summary.uncertainOverdueUnits).toBe(9_999);
    expect(result.summary.lateUnits).toBe(0);
    expect(result.dailyBalance.every((point) => point.credibleReceiptUnits === 0)).toBe(true);
    expect(result.dailyBalance.every((point) => point.closingUnits === 10)).toBe(true);
  });
});

describe("order quantity and supplier choice", () => {
  // v = 10, L = 14, sigma_L = 2, sigma_d = 0 → SS = ceil(32.9) = 33.
  // K = 21. Stock is 0 through day 13. Need through day 21 = 33 + 8*10 = 113.
  const demand = steadyHistory(STABLE_DAYS, 10);

  it("charges identical full-horizon carrying cost for zero orders with different lead times", () => {
    const result = evaluateProduct(productFacts({
      sku: "SKU-CARRY",
      onHandUnits: 50,
      standardCostCents: 1000,
      salesHistory: steadyHistory(STABLE_DAYS, 1),
      sources: [
        sourceFact({ supplierCode: "SUP-FAST", supplierName: "Fast", isPrimary: true, quotedStandardLeadDays: 10 }),
        sourceFact({ supplierCode: "SUP-SLOW", supplierName: "Slow", quotedStandardLeadDays: 20 }),
        sourceFact({ supplierCode: "SUP-PAST-K", supplierName: "Past horizon", quotedStandardLeadDays: 20,
          skuCompletedLeadDays: Array.from({ length: 10 }, () => 40) }),
      ],
    }));
    const expected = Math.round((27 * 50 - (27 * 28) / 2) * 1000 * DEFAULT_POLICY.annualCarryingCostRate / 365);
    expect(result.supplierOptions.map(({ arrivalDay }) => arrivalDay)).toEqual([10, 40, 20]);
    for (const option of result.supplierOptions) {
      expect(option.orderQtyUnits).toBe(0);
      expect(option.carryingCostCents).toBe(expected);
    }
  });

  it("selects a faster, leaner buy and allows an order to arrive on the deficit day before demand", () => {
    const fast = sourceFact({ supplierCode: "SUP-FAST", supplierName: "Fast", isPrimary: true, quotedStandardLeadDays: 13 });
    const slow = sourceFact({ supplierCode: "SUP-SLOW", supplierName: "Slow", quotedStandardLeadDays: 20, moqUnits: 350 });
    const facts = productFacts({ sku: "SKU-APP-TEST", onHandUnits: 140, salesHistory: demand, sources: [fast, slow] });
    const result = evaluateProduct(facts);
    const fastOption = optionFor(result, "SUP-FAST");
    const slowOption = optionFor(result, "SUP-SLOW");
    expect(fastOption.orderQtyUnits).toBeLessThan(slowOption.orderQtyUnits);
    expect(fastOption.totalDecisionCostCents).toBeLessThan(slowOption.totalDecisionCostCents);
    expect(result.summary).toMatchObject({
      firstDeficitDay: 15,
      recommendedSupplierCode: "SUP-FAST",
      actionDeadlineDate: "2026-12-09",
    });
    const late = evaluateProduct({ ...facts, sources: [{ ...slow, isPrimary: true }] });
    expect(late.summary.actionDeadlineDate).toBe(AS_OF);
    expect(late.recommendationRationale).toContain("Even an immediate order arrives after the first deficit on day 15.");
  });

  it("caps order quantities at a full pack and explains when full need exceeds the cap", () => {
    const result = evaluateProduct(productFacts({
      sku: "SKU-CAP",
      salesHistory: steadyHistory(STABLE_DAYS, 100_000),
      sources: [sourceFact({ supplierCode: "SUP-CAP", supplierName: "Pack Supplier", packSizeUnits: 36 })],
    }));
    const option = optionFor(result, "SUP-CAP");
    expect(option.rawNeedUnits).toBeGreaterThan(1_000_000);
    expect(option.orderQtyUnits).toBe(999_972);
    expect(option.tradeOffSummary).toContain("order cap");
  });

  it("rounds MOQ up to pack size and keeps a price break at exactly 2.5× q_base", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-MOQ",
        salesHistory: demand,
        sources: [
          sourceFact({
            supplierCode: "SUP-MOQ",
            supplierName: "Pack House",
            isPrimary: true,
            moqUnits: 195,
            packSizeUnits: 10,
            priceTiers: [
              { minQtyUnits: 1, unitCostCents: 2_000 },
              { minQtyUnits: 500, unitCostCents: 1_500 },
            ],
          }),
        ],
      }),
    );
    const base = optionFor(result, "SUP-MOQ", "base");
    const tier = optionFor(result, "SUP-MOQ", "price_break");
    expect(base.rawNeedUnits).toBe(113);
    expect(base.orderQtyUnits).toBe(200);
    expect(base.orderQtyUnits % 10).toBe(0);
    expect(tier.orderQtyUnits).toBe(500);
    expect(tier.tierUnitCostCents).toBe(1_500);
    expect(result.summary.recommendedAction).toBe("reorder");
  });

  it("drops the next price break once pack rounding exceeds 2.5× q_base", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-NOTIER",
        salesHistory: demand,
        sources: [
          sourceFact({
            supplierCode: "SUP-NOTIER",
            supplierName: "No Break House",
            isPrimary: true,
            moqUnits: 1,
            packSizeUnits: 10,
            priceTiers: [
              { minQtyUnits: 1, unitCostCents: 2_000 },
              { minQtyUnits: 301, unitCostCents: 1_000 },
            ],
          }),
        ],
      }),
    );
    const base = optionFor(result, "SUP-NOTIER", "base");
    expect(base.rawNeedUnits).toBe(113);
    expect(base.orderQtyUnits).toBe(120);
    expect(result.supplierOptions.some((option) => option.variant === "price_break")).toBe(false);
    expect(result.supplierOptions.some((option) => option.orderQtyUnits >= 310)).toBe(false);
  });

  it("breaks a cost tie under 2% toward the higher on-time supplier", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-OTD",
        salesHistory: demand,
        sources: [
          sourceFact({
            supplierCode: "SUP-OTD-LO",
            supplierName: "Low OTD Works",
            isPrimary: true,
            supplierOtdNumerator: 41,
            supplierOtdDenominator: 100,
          }),
          sourceFact({
            supplierCode: "SUP-OTD-HI",
            supplierName: "High OTD Works",
            supplierOtdNumerator: 97,
            supplierOtdDenominator: 100,
          }),
        ],
      }),
    );
    const low = optionFor(result, "SUP-OTD-LO");
    const high = optionFor(result, "SUP-OTD-HI");
    expect(low.totalDecisionCostCents).toBe(high.totalDecisionCostCents);
    expect(result.summary.recommendedAction).toBe("reorder");
    expect(result.summary.recommendedSupplierCode).toBe("SUP-OTD-HI");
    expect(high.isRecommended).toBe(true);
    expect(high.tieBreakNote).toMatch(/On-time delivery tie-break/);
    expect(high.tieBreakNote).toContain("High OTD Works");
    expect(low.tieBreakNote).toBeNull();
    expect(result.recommendationRationale.join(" ")).toMatch(
      /via the <2% on-time delivery tie-break with \$[\d,]+\.\d{2} decision cost and \$[\d,]+\.\d{2} cash outlay/,
    );
    expect(high.otdNumerator).toBe(97);
    expect(high.otdDenominator).toBe(100);
  });

  it("applies OTD only strictly below a 2% gap, including exact ties at zero", () => {
    const result = evaluateProduct(productFacts({ sku: "SKU-TIE-EDGE", salesHistory: demand }));
    const base = result.supplierOptions[0];
    if (!base) throw new Error("Missing test option");
    const low = { ...base, totalDecisionCostCents: 10_000, otdRate: 0.41 };
    const high = { ...base, totalDecisionCostCents: 10_200, otdRate: 0.97, optionId: "higher-otd" };
    expect(chooseWinner([low, high], DEFAULT_POLICY).winner).toBe(low);
    const inside = { ...high, totalDecisionCostCents: 10_199 };
    expect(chooseWinner([low, inside], DEFAULT_POLICY).winner).toBe(inside);
    const zero = { ...high, totalDecisionCostCents: 0 };
    expect(chooseWinner([{ ...low, totalDecisionCostCents: 0 }, zero], DEFAULT_POLICY).winner).toBe(zero);
  });

  it("does not let OTD override a cost gap larger than 2%", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-OTD-GAP",
        standardCostCents: 5_000,
        salesHistory: demand,
        sources: [
          sourceFact({
            supplierCode: "SUP-CHEAP",
            supplierName: "Cheap Mill",
            isPrimary: true,
            supplierOtdNumerator: 10,
            supplierOtdDenominator: 100,
            priceTiers: [{ minQtyUnits: 1, unitCostCents: 100 }],
          }),
          sourceFact({
            supplierCode: "SUP-DEAR",
            supplierName: "Dear Reliable",
            supplierOtdNumerator: 99,
            supplierOtdDenominator: 100,
            priceTiers: [{ minQtyUnits: 1, unitCostCents: 5_000 }],
          }),
        ],
      }),
    );
    const cheap = optionFor(result, "SUP-CHEAP");
    const dear = optionFor(result, "SUP-DEAR");
    const gap = Math.abs(cheap.totalDecisionCostCents - dear.totalDecisionCostCents);
    const minCost = Math.min(cheap.totalDecisionCostCents, dear.totalDecisionCostCents);
    expect(gap).toBeGreaterThan(Math.abs(minCost) * 0.02);
    expect(result.summary.recommendedSupplierCode).toBe("SUP-CHEAP");
    expect(cheap.tieBreakNote).toBeNull();
    expect(cheap.otdRate).toBeLessThan(dear.otdRate ?? 1);
  });
});

describe("healthy and excess controls", () => {
  const demand = steadyHistory(STABLE_DAYS, 10);

  it("holds a covered SKU and still shows the future preferred source", () => {
    // ROP = ceil(140 + 33) = 173. D(90) + SS = 933. A = 400 sits between them.
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-HEALTHY",
        onHandUnits: 400,
        salesHistory: demand,
      }),
    );
    expect(result.summary.daysOfSupply).toBe(40);
    expect(result.summary.reorderPointUnits).toBe(173);
    expect(result.summary.safetyStockUnits).toBe(33);
    expect(result.summary.excessUnits).toBe(0);
    expect(result.summary.firstDeficitDay).toBeGreaterThan(30);
    expect(result.summary.recommendedAction).toBe("hold");
    expect(result.summary.recommendedQtyUnits).toBe(0);
    expect(result.summary.priorityScore).toBe(0);
    const preferred = optionFor(result, "SUP-PRIMARY");
    expect(preferred.isPrimary).toBe(true);
    expect(preferred.variant).toBe("hold_reference");
    expect(preferred.orderQtyUnits).toBe(0);
    expect(preferred.arrivalDate > AS_OF).toBe(true);
    expect(preferred.arrivalDay).toBe(14);
    expect(result.summary.recommendedSupplierCode).toBe("SUP-PRIMARY");
  });

  it("stops buying and reports cancellable inbound when stock exceeds the policy band", () => {
    // excess = floor(5000 - 900 - 33) = 4067.
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-EXCESS",
        onHandUnits: 5_000,
        salesHistory: demand,
        openPoLines: [
          poLine({
            poNumber: "PO-CANCEL",
            supplierCode: "SUP-PRIMARY",
            sku: "SKU-EXCESS",
            originalPromiseDate: "2027-01-15",
            orderedUnits: 80,
            receivedUnits: 0,
            unitCostCents: 1_500,
            isCancellable: true,
          }),
        ],
      }),
    );
    expect(result.summary.recommendedAction).toBe("stop_buying");
    expect(result.summary.recommendedQtyUnits).toBe(0);
    expect(result.summary.excessUnits).toBe(4_067);
    expect(result.summary.excessValueCents).toBe(4_067 * 1_000);
    expect(result.excessHorizonDays).toBe(90);
    expect(result.cancellableInboundUnits).toBe(80);
    expect(result.cancellableInboundValueCents).toBe(80 * 1_500);
    expect(result.scoreBreakdown.winningReason).toBe("excess_stock");
    expect(result.summary.firmInboundUnits).toBe(80);
  });
});

describe("schema acceptance of the core fixtures", () => {
  it("parses list rows, supplier options, and daily balance points strictly", () => {
    const result = evaluateProduct(
      productFacts({
        sku: "SKU-SCHEMA",
        onHandUnits: 40,
        salesHistory: steadyHistory(STABLE_DAYS, 2),
      }),
    );
    expect(() => InventoryListItemDtoSchema.parse(result.summary)).not.toThrow();
    for (const option of result.supplierOptions) {
      expect(() => SupplierOptionDtoSchema.parse(option)).not.toThrow();
    }
    for (const point of result.dailyBalance) {
      expect(() => DailyBalancePointDtoSchema.parse(point)).not.toThrow();
    }
  });
});
