import { DEFAULT_AS_OF_DATE, DEFAULT_POLICY, type PlanningPolicy, type ShippingMode } from "@/contracts/constants";
import type {
  OpenPoLineDto,
  ProductPlanningFacts,
  SimulateRequest,
  SimulateResponseDto,
  SupplierOptionDto,
} from "@/contracts/inventory";
import { addDaysIso, diffDaysIso, isIsoDate } from "./dates";
import { planProduct } from "./evaluate";
import { assertNoInvalidNumbers, clampHorizon, nonNegInt } from "./math";
import { withOrderQty } from "./options";
import { credibleEta, projectBalance, simulatePhysical } from "./supply";

export interface SupplierDelaySimulation {
  supplierCode: string;
  extraDelayDays: number;
  horizonDays: number;
  baselineFirstDeficitDay: number | null;
  delayedFirstDeficitDay: number | null;
  baselineUnmetUnitsInHorizon: number;
  unmetUnitsInHorizon: number;
  baselineExposureCentsInHorizon: number;
  exposureCentsInHorizon: number;
  newlyExposed: boolean;
  deltaUnmetUnits: number;
  deltaExposureCents: number;
  affectedPoNumbers: string[];
}

function remainingUnits(line: OpenPoLineDto): number {
  return nonNegInt(line.orderedUnits - line.receivedUnits);
}

export function shiftCredibleLines(
  lines: readonly OpenPoLineDto[],
  asOfDate: string,
  extraDelayDays: number,
  supplierCode?: string,
): { lines: OpenPoLineDto[]; affectedPoNumbers: string[] } {
  const delay = Math.max(0, Math.trunc(extraDelayDays));
  const affected: string[] = [];
  const next = lines.map((line) => {
    if (delay <= 0) return line;
    if (supplierCode !== undefined && line.supplierCode !== supplierCode) return line;
    if (remainingUnits(line) <= 0) return line;
    const eta = credibleEta(line, asOfDate);
    if (eta === null) return line;
    const copy: OpenPoLineDto = { ...line, remainingUnits: remainingUnits(line) };
    if (isIsoDate(line.confirmedEtaDate) && line.confirmedEtaDate >= asOfDate) {
      copy.confirmedEtaDate = addDaysIso(line.confirmedEtaDate, delay);
    } else if (line.confirmedEtaDate === null && isIsoDate(line.originalPromiseDate) && line.originalPromiseDate >= asOfDate) {
      copy.originalPromiseDate = addDaysIso(line.originalPromiseDate, delay);
    }
    copy.effectiveEtaDate = addDaysIso(eta, delay);
    copy.isLate = isIsoDate(copy.originalPromiseDate) && copy.originalPromiseDate < asOfDate;
    copy.daysLate = copy.isLate ? Math.max(0, diffDaysIso(copy.originalPromiseDate, asOfDate)) : 0;
    copy.isUncertainOverdue = false;
    if (line.poNumber) affected.push(line.poNumber);
    return copy;
  });
  return { lines: next, affectedPoNumbers: [...new Set(affected)].sort() };
}

function pickOption(
  options: readonly SupplierOptionDto[],
  supplierCode: string,
  mode: ShippingMode,
): SupplierOptionDto | null {
  const forSupplier = options.filter((option) => option.supplierCode === supplierCode);
  if (forSupplier.length === 0) return null;
  let pool = forSupplier.filter((option) => option.mode === mode);
  if (pool.length === 0) pool = forSupplier.filter((option) => option.mode === "standard");
  if (pool.length === 0) pool = [...forSupplier];
  const recommended = pool.find((option) => option.isRecommended && option.orderQtyUnits > 0);
  if (recommended) return recommended;
  const orders = pool
    .filter((option) => option.orderQtyUnits > 0)
    .sort((a, b) => a.totalDecisionCostCents - b.totalDecisionCostCents || a.orderQtyUnits - b.orderQtyUnits);
  return orders[0] ?? pool[0] ?? null;
}

function normalizeRequest(input: SimulateRequest): SimulateRequest {
  const mode: ShippingMode = input.mode === "expedite" ? "expedite" : "standard";
  const extraDelayDays = Math.min(60, Math.max(0, Math.trunc(input.extraDelayDays ?? 0)));
  const applied: SimulateRequest = { mode, extraDelayDays };
  if (input.supplierCode !== undefined) applied.supplierCode = input.supplierCode;
  if (input.overrideOrderQtyUnits !== undefined) {
    applied.overrideOrderQtyUnits = Math.min(1_000_000, Math.max(0, Math.trunc(input.overrideOrderQtyUnits)));
  }
  return applied;
}

export function simulateProduct(
  facts: ProductPlanningFacts,
  input: SimulateRequest,
  asOfDate: string = DEFAULT_AS_OF_DATE,
  policy: PlanningPolicy = DEFAULT_POLICY,
): SimulateResponseDto {
  const applied = normalizeRequest(input);
  const asOf = isIsoDate(asOfDate) ? asOfDate : DEFAULT_AS_OF_DATE;
  const baseline = planProduct(facts, asOf, policy);
  const shifted = shiftCredibleLines(
    Array.isArray(facts.openPoLines) ? facts.openPoLines : [],
    asOf,
    applied.extraDelayDays,
    applied.supplierCode,
  );
  const delayed = planProduct({ ...facts, openPoLines: shifted.lines }, asOf, policy);
  const supplierCode = applied.supplierCode ?? delayed.result.summary.recommendedSupplierCode;
  const picked = pickOption(delayed.result.supplierOptions, supplierCode, applied.mode);
  const source = picked ? delayed.sources.find((item) => item.fact.supplierCode === picked.supplierCode) ?? null : null;
  const selected =
    picked && source && applied.overrideOrderQtyUnits !== undefined
      ? withOrderQty({
          option: picked,
          qty: applied.overrideOrderQtyUnits,
          source,
          model: delayed.model,
          supply: delayed.supply,
          horizon: delayed.horizon,
          asOfDate: asOf,
          policy,
          conditional: delayed.result.summary.recommendedAction === "confirm_or_expedite_po",
        })
      : picked;
  const supplierOptions = delayed.result.supplierOptions.map((option) => {
    if (!selected || !picked || option.optionId !== picked.optionId) {
      return { ...option, isRecommended: false };
    }
    return { ...selected, isRecommended: true };
  });
  const selectedInList = supplierOptions.find((option) => option.isRecommended) ?? selected;
  const orderQty = selectedInList?.orderQtyUnits ?? 0;
  const projected = projectBalance({
    asOfDate: asOf,
    horizon: delayed.balanceHorizon,
    opening: delayed.supply.availableUnits,
    receipts: delayed.supply.receipts,
    poNumbers: delayed.supply.poNumbers,
    retailDaily: delayed.model.retailDaily,
    dtcDaily: delayed.model.dtcDaily,
    safetyStockUnits: delayed.safetyStockUnits,
    extraReceipt:
      selectedInList && orderQty > 0
        ? { day: selectedInList.arrivalDay, units: orderQty, label: "SIMULATED-ORDER" }
        : null,
  });
  const exposure = simulatePhysical({
    startStock: delayed.supply.availableUnits,
    fromDay: 1,
    toDay: policy.stockoutHorizonDays,
    retailDaily: delayed.model.retailDaily,
    dtcDaily: delayed.model.dtcDaily,
    receipts: delayed.supply.receipts,
    orderDay: orderQty > 0 ? selectedInList?.arrivalDay ?? null : null,
    orderQty,
    retailContributionCents: delayed.model.retail.dto.unitContributionCents,
    dtcContributionCents: delayed.model.dtc.dto.unitContributionCents,
  });
  const response: SimulateResponseDto = {
    sku: facts.sku,
    asOfDate: asOf,
    readOnly: true,
    appliedInputs: applied,
    baselineFirstDeficitDay: baseline.result.summary.firstDeficitDay,
    simulatedFirstDeficitDay: projected.firstDeficitDay,
    baselineExposure30dCents: baseline.result.summary.exposure30dCents,
    simulatedExposure30dCents: exposure.exposureCents,
    selectedOption: selectedInList,
    supplierOptions,
    simulatedBalance: projected.points,
  };
  assertNoInvalidNumbers(response);
  return response;
}

function horizonUnmet(bundle: ReturnType<typeof planProduct>, horizonDays: number): { units: number; exposureCents: number } {
  const physical = simulatePhysical({
    startStock: bundle.supply.availableUnits,
    fromDay: 1,
    toDay: horizonDays,
    retailDaily: bundle.model.retailDaily,
    dtcDaily: bundle.model.dtcDaily,
    receipts: bundle.supply.receipts,
    retailContributionCents: bundle.model.retail.dto.unitContributionCents,
    dtcContributionCents: bundle.model.dtc.dto.unitContributionCents,
  });
  return {
    units: nonNegInt(physical.unmetRetail + physical.unmetDtc),
    exposureCents: physical.exposureCents,
  };
}

export function simulateSupplierDelay(
  facts: ProductPlanningFacts,
  supplierCode: string,
  extraDelayDays: number,
  horizonDays = 30,
  asOfDate: string = DEFAULT_AS_OF_DATE,
  policy: PlanningPolicy = DEFAULT_POLICY,
): SupplierDelaySimulation {
  const asOf = isIsoDate(asOfDate) ? asOfDate : DEFAULT_AS_OF_DATE;
  const delay = Math.max(0, Math.trunc(extraDelayDays));
  const horizon = clampHorizon(horizonDays);
  const baseline = planProduct(facts, asOf, policy);
  const shifted = shiftCredibleLines(Array.isArray(facts.openPoLines) ? facts.openPoLines : [], asOf, delay, supplierCode);
  const delayed = planProduct({ ...facts, openPoLines: shifted.lines }, asOf, policy);
  const before = horizonUnmet(baseline, horizon);
  const after = horizonUnmet(delayed, horizon);
  const baselineDeficit = baseline.result.summary.firstDeficitDay;
  const delayedDeficit = delayed.result.summary.firstDeficitDay;
  const wasExposed = baselineDeficit !== null && baselineDeficit <= horizon;
  const nowExposed = delayedDeficit !== null && delayedDeficit <= horizon;
  return {
    supplierCode,
    extraDelayDays: delay,
    horizonDays: horizon,
    baselineFirstDeficitDay: baselineDeficit,
    delayedFirstDeficitDay: delayedDeficit,
    baselineUnmetUnitsInHorizon: before.units,
    unmetUnitsInHorizon: after.units,
    baselineExposureCentsInHorizon: before.exposureCents,
    exposureCentsInHorizon: after.exposureCents,
    newlyExposed: !wasExposed && nowExposed,
    deltaUnmetUnits: Math.max(0, after.units - before.units),
    deltaExposureCents: Math.max(0, after.exposureCents - before.exposureCents),
    affectedPoNumbers: shifted.affectedPoNumbers,
  };
}
