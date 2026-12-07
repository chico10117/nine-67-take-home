import { DEFAULT_AS_OF_DATE, DEFAULT_POLICY, type PlanningPolicy, type ShippingMode } from "@/contracts/constants";
import type {
  OpenPoLineDto,
  ProductPlanningFacts,
  SimulateRequest,
  SimulateResponseDto,
} from "@/contracts/inventory";
import { addDaysIso, isIsoDate } from "./dates";
import { planProduct } from "./evaluate";
import { MAX_ORDER_QTY, assertNoInvalidNumbers, clampHorizon, nonNegInt, roundUpToPack } from "./math";
import { chooseWinner, requoteOption } from "./options";
import { credibleEta, projectBalance, simulatePhysical } from "./supply";

export interface SupplierDelaySimulation {
  supplierCode: string | undefined;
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
    const remaining = remainingUnits(line);
    if (remaining <= 0) return line;
    const eta = credibleEta(line, asOfDate);
    if (eta === null) return line;
    const delayedEta = addDaysIso(eta, delay);
    if (line.poNumber) affected.push(line.poNumber);
    return {
      ...line,
      remainingUnits: remaining,
      confirmedEtaDate: delayedEta,
      effectiveEtaDate: delayedEta,
    };
  });
  return { lines: next, affectedPoNumbers: [...new Set(affected)].sort() };
}

function normalizeRequest(input: SimulateRequest): SimulateRequest {
  const mode: ShippingMode = input.mode === "expedite" ? "expedite" : "standard";
  const extraDelayDays = Math.min(60, Math.max(0, Math.trunc(input.extraDelayDays ?? 0)));
  const applied: SimulateRequest = { mode, extraDelayDays };
  if (input.delayScope !== undefined) applied.delayScope = input.delayScope;
  if (input.includeConditionalReplacement !== undefined) {
    applied.includeConditionalReplacement = input.includeConditionalReplacement;
  }
  if (input.supplierCode !== undefined) applied.supplierCode = input.supplierCode;
  if (input.overrideOrderQtyUnits !== undefined) {
    applied.overrideOrderQtyUnits = Math.min(MAX_ORDER_QTY, Math.max(0, Math.trunc(input.overrideOrderQtyUnits)));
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
  const supportsMode = baseline.result.supplierOptions.some((option) =>
    option.mode === applied.mode && (applied.supplierCode === undefined || option.supplierCode === applied.supplierCode),
  );
  let scenarioWarning: string | null = null;
  if (!supportsMode && applied.mode === "expedite") {
    scenarioWarning = applied.supplierCode
      ? `${applied.supplierCode} does not offer expedite shipping.`
      : "No approved supplier offers expedite shipping.";
  }
  const scope = applied.delayScope ?? "both";
  const shifted = supportsMode && scope !== "proposed_receipt" && applied.extraDelayDays > 0
    ? shiftCredibleLines(facts.openPoLines, asOf, applied.extraDelayDays, applied.supplierCode)
    : null;
  const delayed = shifted ? planProduct({ ...facts, openPoLines: shifted.lines }, asOf, policy) : baseline;
  const supplierOptions = [...delayed.result.supplierOptions];
  const pool = supplierOptions.filter((option) =>
    option.mode === applied.mode && (applied.supplierCode === undefined || option.supplierCode === applied.supplierCode),
  );
  const allowReplacement =
    baseline.result.summary.recommendedQtyUnits > 0 ||
    applied.supplierCode !== undefined ||
    applied.overrideOrderQtyUnits !== undefined ||
    applied.mode === "expedite" ||
    applied.includeConditionalReplacement === true;
  const picked = allowReplacement ? chooseWinner(pool, policy).winner ?? pool[0] ?? null : null;
  let selected = picked;
  if (picked) {
    const qty = applied.overrideOrderQtyUnits ?? (
      picked.variant === "hold_reference" && picked.rawNeedUnits > 0
        ? roundUpToPack(Math.max(picked.rawNeedUnits, picked.moqUnits), picked.packSizeUnits)
        : picked.orderQtyUnits
    );
    const modeOptions = pool.filter((option) => option.supplierCode === picked.supplierCode);
    const matching = modeOptions.find((option) => option.orderQtyUnits === qty);
    const reference = matching ?? picked;
    const source = delayed.sources.find((item) => item.fact.supplierCode === picked.supplierCode);
    const arrivalDay = picked.arrivalDay + (scope === "existing_pos" || qty === 0 ? 0 : applied.extraDelayDays);
    if (source && (!matching || arrivalDay !== matching.arrivalDay)) {
      const quote = requoteOption({
        option: reference,
        qty,
        arrivalDay,
        source,
        model: delayed.model,
        supply: delayed.supply,
        horizon: delayed.horizon,
        asOfDate: asOf,
        policy,
        conditional: delayed.result.summary.recommendedAction === "confirm_or_expedite_po" &&
          applied.overrideOrderQtyUnits === undefined,
      });
      selected = { ...quote, optionId: `${quote.optionId}:${matching ? "delay" : "override"}` };
      supplierOptions.push(selected);
    } else {
      selected = reference;
    }
    const violations: string[] = [];
    if (qty > 0 && qty < picked.moqUnits) violations.push(`minimum order quantity (MOQ) of ${picked.moqUnits} units`);
    if (qty > 0 && qty % picked.packSizeUnits !== 0) violations.push(`pack size multiple of ${picked.packSizeUnits} units`);
    if (violations.length > 0) {
      scenarioWarning = `The simulated quantity of ${qty} units does not meet the ${violations.join(" or ")} for ${picked.supplierCode}.`;
    }
  }
  const orderQty = selected?.orderQtyUnits ?? 0;
  const projected = projectBalance({
    asOfDate: asOf,
    horizon: Math.max(delayed.balanceHorizon, selected && orderQty > 0 ? selected.arrivalDay : 0),
    opening: delayed.supply.availableUnits,
    receipts: delayed.supply.receipts,
    poNumbers: delayed.supply.poNumbers,
    retailDaily: delayed.model.retailDaily,
    dtcDaily: delayed.model.dtcDaily,
    safetyStockUnits: delayed.safetyStockUnits,
    extraReceipt:
      selected && orderQty > 0
        ? { day: selected.arrivalDay, units: orderQty, label: "SIMULATED-ORDER" }
        : null,
  });
  const exposure = simulatePhysical({
    startStock: delayed.supply.availableUnits,
    fromDay: 1,
    toDay: policy.stockoutHorizonDays,
    retailDaily: delayed.model.retailDaily,
    dtcDaily: delayed.model.dtcDaily,
    receipts: delayed.supply.receipts,
    orderDay: orderQty > 0 ? selected?.arrivalDay ?? null : null,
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
    selectedOption: selected,
    scenarioWarning,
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
  supplierCode: string | undefined,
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
