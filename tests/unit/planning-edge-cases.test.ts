import { describe, expect, it } from "vitest";
import { CATEGORY_CODES } from "@/contracts/constants";
import {
  DailyBalancePointDtoSchema,
  InventoryListItemDtoSchema,
  type OpenPoLineDto,
  type ProductPlanningFacts,
  type SalesDayFact,
  SimulateResponseDtoSchema,
  SupplierOptionDtoSchema,
  type SupplierSourceFact,
} from "@/contracts/inventory";
import { addDaysIso, weekdayUtc } from "@/planning/dates";
import {
  assertNoInvalidNumbers,
  computeOtdRate,
  evaluateProduct,
  selectPriceTier,
  simulateProduct,
  simulateSupplierDelay,
} from "@/planning";

const AS_OF = "2026-12-07";
const STABLE_DAYS = 112;

function expectFiniteTree(value: unknown): void {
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

function sourceFact(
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

function poLine(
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

function historyByBack(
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

function steadyHistory(days: number, retailPerDay: number, dtcPerDay = 0): SalesDayFact[] {
  return historyByBack(days, () => ({ retail: retailPerDay, dtc: dtcPerDay }));
}

function productFacts(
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

describe("date and price helpers", () => {
  it("adds calendar days and selects the earned price tier", () => {
    expect(addDaysIso("2026-12-07", 24)).toBe("2026-12-31");
    expect(addDaysIso("2026-12-07", 25)).toBe("2027-01-01");
    const tiers = [
      { minQtyUnits: 10, unitCostCents: 500 },
      { minQtyUnits: 50, unitCostCents: 400 },
      { minQtyUnits: 100, unitCostCents: 300 },
    ];
    expect(selectPriceTier(tiers, 1)).toBe(500);
    expect(selectPriceTier(tiers, 49)).toBe(500);
    expect(selectPriceTier(tiers, 50)).toBe(400);
    expect(selectPriceTier(tiers, 100)).toBe(300);
    expect(selectPriceTier([], 10)).toBe(0);
    expect(computeOtdRate(97, 100)).toBe(0.97);
    expect(computeOtdRate(5, 0)).toBeNull();
    expect(computeOtdRate(3, 2)).toBe(1);
  });
});

describe("read-only simulation", () => {
  it("does not mutate inputs, moves the deficit earlier when a covering PO slips, and validates strictly", () => {
    // 15 units at 1/day. A 100-unit PO on day 10 keeps the baseline positive through day 90.
    // A 30-day slip moves that receipt to day 40, so B(15) = 0 and the first deficit is day 16.
    // Quoted lead is 30, so the simulated replenishment arrives on day 30, after that hole.
    const facts = productFacts({
      sku: "SKU-DELAY",
      onHandUnits: 15,
      salesHistory: steadyHistory(STABLE_DAYS, 1),
      sources: [
        sourceFact({
          supplierCode: "SUP-DELAY",
          supplierName: "Delay Mill",
          isPrimary: true,
          quotedStandardLeadDays: 30,
        }),
      ],
      openPoLines: [
        poLine({
          poNumber: "PO-COVER",
          supplierCode: "SUP-DELAY",
          supplierName: "Delay Mill",
          sku: "SKU-DELAY",
          originalPromiseDate: addDaysIso(AS_OF, 9),
          orderedUnits: 100,
          receivedUnits: 0,
        }),
      ],
    });
    const before = structuredClone(facts);

    const delayed = simulateSupplierDelay(facts, "SUP-DELAY", 30, 30, AS_OF);
    expect(delayed.baselineFirstDeficitDay).toBeNull();
    expect(delayed.delayedFirstDeficitDay).toBe(16);
    expect(delayed.baselineUnmetUnitsInHorizon).toBe(0);
    expect(delayed.unmetUnitsInHorizon).toBe(15);
    expect(delayed.deltaUnmetUnits).toBe(15);
    expect(delayed.newlyExposed).toBe(true);
    expect(delayed.affectedPoNumbers).toEqual(["PO-COVER"]);

    const response = simulateProduct(facts, {
      supplierCode: "SUP-DELAY",
      mode: "standard",
      extraDelayDays: 30,
    });
    expect(response.readOnly).toBe(true);
    expect(response.baselineFirstDeficitDay).toBeNull();
    expect(response.simulatedFirstDeficitDay).toBe(16);
    expect(response.appliedInputs).toEqual({
      supplierCode: "SUP-DELAY",
      mode: "standard",
      extraDelayDays: 30,
    });
    expect(() => SimulateResponseDtoSchema.parse(response)).not.toThrow();
    expect(() => InventoryListItemDtoSchema.parse(evaluateProduct(facts).summary)).not.toThrow();
    if (response.selectedOption) {
      expect(() => SupplierOptionDtoSchema.parse(response.selectedOption)).not.toThrow();
    }
    for (const point of response.simulatedBalance) {
      expect(() => DailyBalancePointDtoSchema.parse(point)).not.toThrow();
    }
    expect(facts).toEqual(before);
    expect(facts.openPoLines[0]?.originalPromiseDate).toBe(addDaysIso(AS_OF, 9));
  });

  it("lowers 30-day unmet exposure when the same buy is expedited", () => {
    // v = 10, contribution = 4000. Standard arrival day 28 leaves 27 unmet days (1,080,000 cents).
    // Expedite arrival day 4 leaves 3 unmet days (120,000 cents).
    const facts = productFacts({
      sku: "SKU-EXPEDITE",
      standardCostCents: 1_000,
      defaultRetailNetPriceCents: 5_000,
      salesHistory: steadyHistory(STABLE_DAYS, 10),
      sources: [
        sourceFact({
          supplierCode: "SUP-FAST",
          supplierName: "Fast Mill",
          isPrimary: true,
          quotedStandardLeadDays: 28,
          expediteAvailable: true,
          quotedExpediteLeadDays: 4,
          expediteFreightCents: 8_000,
          expediteUnitSurchargeCents: 50,
        }),
      ],
    });
    const before = structuredClone(facts);
    const standard = simulateProduct(facts, { supplierCode: "SUP-FAST", mode: "standard", extraDelayDays: 0 });
    const expedite = simulateProduct(facts, { supplierCode: "SUP-FAST", mode: "expedite", extraDelayDays: 0 });

    expect(standard.simulatedExposure30dCents).toBe(1_080_000);
    expect(expedite.simulatedExposure30dCents).toBe(120_000);
    expect(expedite.simulatedExposure30dCents).toBeLessThan(standard.simulatedExposure30dCents);
    expect(expedite.selectedOption?.mode).toBe("expedite");
    expect(expedite.selectedOption?.arrivalDay).toBe(4);
    expect(standard.selectedOption?.arrivalDay).toBe(28);
    expect(() => SimulateResponseDtoSchema.parse(standard)).not.toThrow();
    expect(() => SimulateResponseDtoSchema.parse(expedite)).not.toThrow();
    expect(facts).toEqual(before);
    expectFiniteTree(expedite);
  });
});

describe("randomized 50-SKU stress", () => {
  it("stays finite, non-negative where required, and finishes 50 SKUs in under 250ms", () => {
    let state = 67_012_026;
    const random = () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 4_294_967_296;
    };
    const integer = (maxInclusive: number) => Math.floor(random() * (maxInclusive + 1));

    const catalog: ProductPlanningFacts[] = [];
    for (let index = 0; index < 50; index += 1) {
      const sku = `SKU-RAND-${String(index).padStart(3, "0")}`;
      const historyDays = 30 + integer(90);
      const retailBase = index % 11 === 0 ? 0 : integer(12);
      const dtcBase = index % 13 === 0 ? 0 : integer(8);
      const onHand = integer(800);
      const reserved = integer(onHand + 5);
      const quoted = 2 + integer(40);
      const leadCount = integer(12);
      const leads = Array.from({ length: leadCount }, () => 1 + integer(45));
      const supplierCode = `SUP-R${String(index).padStart(2, "0")}`;
      const openPoLines =
        random() < 0.55
          ? [
              poLine({
                poNumber: `PO-R${index}`,
                supplierCode,
                supplierName: `Random ${index}`,
                sku,
                originalPromiseDate: addDaysIso(AS_OF, integer(40) - 15),
                confirmedEtaDate: random() < 0.4 ? addDaysIso(AS_OF, integer(30) - 10) : null,
                orderedUnits: 1 + integer(500),
                receivedUnits: integer(200),
                unitCostCents: 100 + integer(2_000),
                isCancellable: random() < 0.3,
              }),
            ]
          : [];
      catalog.push(
        productFacts({
          sku,
          name: `Random ${index}`,
          category: CATEGORY_CODES[index % CATEGORY_CODES.length] ?? "kitchen_cookware",
          standardCostCents: 100 + integer(4_000),
          onHandUnits: onHand,
          reservedUnits: reserved,
          defaultRetailNetPriceCents: 200 + integer(8_000),
          defaultDtcNetPriceCents: 200 + integer(9_000),
          defaultRetailVariableCostCents: integer(300),
          defaultDtcVariableCostCents: integer(400),
          salesHistory: historyByBack(historyDays, (back) => ({
            retail: back % (3 + (index % 5)) === 0 ? retailBase + integer(6) : 0,
            dtc: back % 2 === 0 ? dtcBase : Math.max(0, dtcBase - 1),
          })),
          openPoLines,
          sources: [
            sourceFact({
              supplierCode,
              supplierName: `Random ${index}`,
              isPrimary: true,
              quotedStandardLeadDays: quoted,
              expediteAvailable: index % 3 === 0,
              quotedExpediteLeadDays: index % 3 === 0 ? Math.max(1, Math.round(quoted * 0.5)) : null,
              expediteFreightCents: index % 3 === 0 ? 1_000 + integer(5_000) : null,
              moqUnits: 1 + integer(40),
              packSizeUnits: 1 + integer(12),
              priceTiers: [
                { minQtyUnits: 1, unitCostCents: 100 + integer(3_000) },
                { minQtyUnits: 40 + integer(80), unitCostCents: 80 + integer(2_000) },
              ],
              skuCompletedLeadDays: leads,
              supplierCompletedLeadDays: leads.slice(0, Math.min(leads.length, 1 + integer(6))),
              supplierOtdNumerator: integer(20),
              supplierOtdDenominator: 20,
              supplierAvgDelayWhenLateDays: integer(10),
            }),
          ],
        }),
      );
    }

    const started = performance.now();
    const results = catalog.map((facts) => evaluateProduct(facts));
    const elapsed = performance.now() - started;

    expect(results).toHaveLength(50);
    expect(elapsed).toBeLessThan(250);
    expect(elapsed * 4).toBeLessThan(1_000);

    for (const result of results) {
      assertNoInvalidNumbers(result);
      expect(() => InventoryListItemDtoSchema.parse(result.summary)).not.toThrow();
      expect(result.summary.safetyStockUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.reorderPointUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.recommendedQtyUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.forecast30dUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.excessUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.firmInboundUnits).toBeGreaterThanOrEqual(0);
      expect(result.summary.uncertainOverdueUnits).toBeGreaterThanOrEqual(0);
      for (const channel of result.channelForecasts) {
        expect(channel.weightedBaseVelocity).toBeGreaterThanOrEqual(0);
        expect(channel.forecast30dUnits).toBeGreaterThanOrEqual(0);
      }
      for (const option of result.supplierOptions) {
        expect(() => SupplierOptionDtoSchema.parse(option)).not.toThrow();
        expect(option.orderQtyUnits).toBeGreaterThanOrEqual(0);
        expect(option.rawNeedUnits).toBeGreaterThanOrEqual(0);
      }
      for (const point of result.dailyBalance) {
        expect(point.retailForecastUnits).toBeGreaterThanOrEqual(0);
        expect(point.dtcForecastUnits).toBeGreaterThanOrEqual(0);
        expect(point.totalForecastUnits).toBeGreaterThanOrEqual(0);
        expect(point.credibleReceiptUnits).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
