import { type TransactionSql } from "postgres";
import { z } from "zod";
import { DEFAULT_AS_OF_DATE, DEFAULT_POLICY as policy, PINNED_SKUS } from "../src/contracts/constants";
import { IsoDateSchema, PriceTierSchema } from "../src/contracts/inventory";
import { addDaysIso } from "../src/lib/format";
import { type Report, usd } from "./verify-facts";

const dtcHistoryDays = policy.dtcSeasonalityWeeks * 7;
const residualDays = 56;
const auditHistoryDays = dtcHistoryDays + residualDays;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const mean = (values: number[]) => sum(values) / values.length;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const activeDays = (values: number[]) => values.filter((units) => units > 0).length;

interface ForecastHistory {
  retail: number[];
  dtc: number[];
}

// Independent policy calculation for auditing scenarios before T5 materializes the snapshot.
function forecast(history: ForecastHistory, end: number, horizon: number, weekdayAtEnd: number): number[] {
  const weekday = (index: number) => (weekdayAtEnd + index - history.retail.length + 1 + 7 * auditHistoryDays) % 7;
  const dtcSample = history.dtc.slice(end - dtcHistoryDays, end);
  const overall = mean(dtcSample);
  let dtcFactors = Array<number>(7).fill(1);
  if (overall > 0 && activeDays(dtcSample) >= policy.dtcSeasonalityMinActiveDays) {
    const byWeekday = Array<number>(7).fill(0);
    for (const [index, units] of dtcSample.entries()) {
      const current = weekday(end - dtcHistoryDays + index);
      byWeekday[current] = byWeekday[current]! + units;
    }
    const alpha = policy.dtcSeasonalityShrinkageAlpha;
    dtcFactors = byWeekday.map((units) => clamp(
      (units / policy.dtcSeasonalityWeeks + alpha * overall) / (overall * (1 + alpha)),
      policy.dtcSeasonalityMinFactor, policy.dtcSeasonalityMaxFactor,
    ));
    const factorMean = mean(dtcFactors);
    dtcFactors = dtcFactors.map((factor) => factor / factorMean);
  }

  const trailingRetail = history.retail.slice(end - residualDays, end);
  const trailingDtc = history.dtc.slice(end - residualDays, end);
  const deseasonalizedDtc = trailingDtc.map((units, index) =>
    units / dtcFactors[weekday(end - residualDays + index)]!);
  const weighted = (units: number[], weights: readonly [number, number, number]) =>
    mean(units.slice(-7)) * weights[0] + mean(units.slice(-28, -7)) * weights[1] + mean(units.slice(0, -28)) * weights[2];
  const trend = (raw: number[], adjusted: number[]) => {
    const supported = (values: number[]) => sum(values) >= policy.trendMinUnitsPerWindow
      && activeDays(values) >= policy.trendMinActiveDaysPerWindow;
    if (!supported(raw.slice(0, 28)) || !supported(raw.slice(28))) return 0;
    const rate = (sum(adjusted.slice(28)) / sum(adjusted.slice(0, 28))) ** (1 / 28) - 1;
    return clamp(rate, -policy.trendDailyClipAbs, policy.trendDailyClipAbs);
  };
  const retailBase = activeDays(trailingRetail) >= policy.retailMinActivePoDaysForWeighted
    ? weighted(trailingRetail, policy.retailVelocityWeights) : mean(trailingRetail);
  const dtcBase = weighted(deseasonalizedDtc, policy.dtcVelocityWeights);
  const retailTrend = trend(trailingRetail, trailingRetail);
  const dtcTrend = trend(trailingDtc, deseasonalizedDtc);
  return Array.from({ length: horizon }, (_, index) => {
    const days = Math.min(index + 1, policy.trendProjectionCapDays);
    return retailBase * (1 + retailTrend) ** days
      + dtcBase * dtcFactors[weekday(end + index)]! * (1 + dtcTrend) ** days;
  });
}

const sourceSchema = z.object({
  primary: z.boolean(), reliability: z.enum(["high", "medium", "watch"]),
  lead: z.number().positive(), leadStd: z.number().nonnegative(), quote: z.number().int().positive(),
  moq: z.number().int().positive(), expedite: z.boolean(), tiers: z.array(PriceTierSchema),
});
const inboundSchema = z.object({
  supplier: z.string(), promise: IsoDateSchema, eta: IsoDateSchema.nullable(),
  ordered: z.number().int(), received: z.number().int(), cancellable: z.boolean(),
  status: z.enum(["open", "partial"]), hasReceipt: z.boolean(),
});
const scenarioSchema = z.object({
  sku: z.string(), pinned: z.boolean(), available: z.number().int().nonnegative(),
  standard_cost: z.number().int().positive(), retail_sales: z.coerce.number().nonnegative(),
  dtc_sales: z.coerce.number().nonnegative(), retail_contribution: z.coerce.number(),
  dtc_contribution: z.coerce.number(), retail: z.array(z.number().int()).length(auditHistoryDays),
  dtc: z.array(z.number().int()).length(auditHistoryDays), sources: z.array(sourceSchema).min(1),
  inbound: z.array(inboundSchema),
});
type Scenario = z.infer<typeof scenarioSchema>;

function evaluateScenario(sku: Scenario, asOfDate: string, weekdayAtEnd: number) {
  const primary = sku.sources.find((source) => source.primary) ?? sku.sources[0]!;
  const leadDays = Math.ceil(primary.lead);
  const horizon = Math.max(policy.excessMinHorizonDays, leadDays + policy.reviewPeriodDays);
  const pooled = forecast(sku, auditHistoryDays, horizon, weekdayAtEnd);
  const residuals = Array.from({ length: residualDays }, (_, day) => {
    const index = auditHistoryDays - residualDays + day;
    const priorForecast = forecast(sku, index, 1, weekdayAtEnd)[0]!;
    return sku.retail[index]! + sku.dtc[index]! - priorForecast;
  });
  const residualMean = mean(residuals);
  const residualVariance = sum(residuals.map((error) => (error - residualMean) ** 2)) / (residuals.length - 1);
  const leadDemand = sum(pooled.slice(0, leadDays));
  const leadVelocity = leadDemand / leadDays;
  const safety = Math.ceil(policy.serviceLevelZ *
    Math.sqrt(leadDays * residualVariance + leadVelocity ** 2 * primary.leadStd ** 2));
  const rop = Math.ceil(leadDemand + safety);
  const expectedDemand = sum(pooled);
  const excessValue = Math.max(0, Math.floor(sku.available - expectedDemand - safety)) * sku.standard_cost;
  const dos = sku.available / mean(pooled.slice(0, 28));
  const late = sku.inbound.filter((line) => line.promise < asOfDate);
  const uncertainUnits = sum(late.filter((line) => line.eta === null).map((line) => line.ordered - line.received));
  const firm = sku.inbound.flatMap((line) => {
    const date = line.eta ?? line.promise;
    if (date < asOfDate) return [];
    return [{ day: (Date.parse(date) - Date.parse(asOfDate)) / 86_400_000 + 1, units: line.ordered - line.received }];
  });
  const position = sku.available + sum(firm.map((line) => line.units));
  let balance = sku.available;
  let deficit: number | null = null;
  for (const [index, units] of pooled.entries()) {
    balance += sum(firm.filter((line) => line.day === index + 1).map((line) => line.units)) - units;
    if (balance < 0) {
      deficit = index + 1;
      break;
    }
  }
  return {
    ...sku, primary, rop, position, excessValue, deficit, dos, late,
    risk: deficit !== null && deficit <= policy.stockoutHorizonDays,
    healthy: (deficit === null || deficit > policy.stockoutHorizonDays) && excessValue === 0 && late.length === 0 && position > rop,
    uncertainCover: uncertainUnits > 0 && position <= rop &&
      position + uncertainUnits >= Math.max(rop, sum(pooled.slice(0, policy.stockoutHorizonDays))),
  };
}

export async function verifyScenarios(
  tx: TransactionSql,
  tenantId: string,
  report: Report,
  asOfDate: string = DEFAULT_AS_OF_DATE,
) {
  const historyEnd = addDaysIso(asOfDate, -1);
  const weekdayAtEnd = new Date(historyEnd).getUTCDay();
  const scenarios = z.array(scenarioSchema).parse(await tx`
    WITH order_history AS (
      SELECT o.supplier_id, l.product_id, l.completed_date - o.order_date AS days
      FROM purchase_order_lines l JOIN purchase_orders o ON (o.tenant_id, o.id) = (l.tenant_id, l.purchase_order_id)
      WHERE l.tenant_id = ${tenantId} AND l.status = 'received'
    ), pair_history AS (
      SELECT product_id, supplier_id, count(*) AS samples, avg(days) AS mean, stddev_samp(days) AS std
      FROM order_history GROUP BY product_id, supplier_id
    ), supplier_history AS (
      SELECT supplier_id, count(*) AS samples, avg(days) AS mean, stddev_samp(days) AS std
      FROM order_history GROUP BY supplier_id
    ), sources AS (
      SELECT s.product_id, jsonb_agg(jsonb_build_object(
        'primary', s.is_primary, 'reliability', v.reliability_tier,
        'lead', CASE WHEN p.samples >= ${policy.minCompletedLinesForSkuLeadTime} THEN p.mean
          WHEN h.samples >= ${policy.minCompletedLinesForSupplierPool} THEN h.mean ELSE s.quoted_standard_lead_days END,
        'leadStd', CASE WHEN p.samples >= ${policy.minCompletedLinesForSkuLeadTime} THEN p.std
          WHEN h.samples >= ${policy.minCompletedLinesForSupplierPool} THEN h.std
          ELSE greatest(1, round(s.quoted_standard_lead_days * ${policy.quotedLeadTimeCvFallback}::numeric)) END,
        'quote', s.quoted_standard_lead_days, 'moq', s.moq_units,
        'expedite', s.expedite_available, 'tiers', s.price_tiers
      ) ORDER BY s.is_primary DESC, v.supplier_code) AS facts
      FROM product_suppliers s JOIN suppliers v ON (v.tenant_id, v.id) = (s.tenant_id, s.supplier_id)
      LEFT JOIN pair_history p USING (product_id, supplier_id)
      LEFT JOIN supplier_history h ON h.supplier_id = s.supplier_id
      WHERE s.tenant_id = ${tenantId} GROUP BY s.product_id
    ), inbound AS (
      SELECT v.product_id, jsonb_agg(jsonb_build_object(
        'supplier', supplier_code, 'promise', original_promise_date, 'eta', confirmed_eta_date,
        'ordered', ordered_units, 'received', received_units, 'cancellable', is_cancellable, 'status', status,
        'hasReceipt', EXISTS (SELECT 1 FROM po_receipts r WHERE (r.tenant_id, r.po_line_id) = (v.tenant_id, v.po_line_id))
      ) ORDER BY original_promise_date, po_number) AS facts
      FROM v_open_po_lines v WHERE tenant_id = ${tenantId} GROUP BY v.product_id
    ), demand AS (
      SELECT product_id,
        sum(net_revenue_cents) FILTER (WHERE channel = 'retail') AS retail_sales,
        sum(net_revenue_cents) FILTER (WHERE channel = 'dtc') AS dtc_sales,
        sum(net_revenue_cents - standard_cogs_cents - variable_cost_cents) FILTER (WHERE channel = 'retail') AS retail_contribution,
        sum(net_revenue_cents - standard_cogs_cents - variable_cost_cents) FILTER (WHERE channel = 'dtc') AS dtc_contribution,
        array_agg(requested_units ORDER BY sale_date) FILTER (WHERE channel = 'retail'
          AND sale_date > ${historyEnd}::date - ${auditHistoryDays}::int) AS retail,
        array_agg(requested_units ORDER BY sale_date) FILTER (WHERE channel = 'dtc'
          AND sale_date > ${historyEnd}::date - ${auditHistoryDays}::int) AS dtc
      FROM daily_sales_channel WHERE tenant_id = ${tenantId} GROUP BY product_id
    )
    SELECT p.sku, p.is_pinned_scenario AS pinned, greatest(0, i.closing_units - p.reserved_units) AS available,
      p.standard_cost_cents AS standard_cost, d.retail_sales, d.dtc_sales, d.retail_contribution, d.dtc_contribution,
      d.retail, d.dtc, coalesce(s.facts, '[]'::jsonb) AS sources, coalesce(o.facts, '[]'::jsonb) AS inbound
    FROM products p
    JOIN daily_inventory i ON (i.tenant_id, i.product_id) = (p.tenant_id, p.id)
    JOIN demand d ON d.product_id = p.id
    LEFT JOIN sources s ON s.product_id = p.id
    LEFT JOIN inbound o ON o.product_id = p.id
    WHERE p.tenant_id = ${tenantId} AND p.is_active AND i.inv_date = ${historyEnd}
  `).map((sku) => evaluateScenario(sku, asOfDate, weekdayAtEnd));

  const pinned = new Map(scenarios.filter((sku) => sku.pinned).map((sku) => [sku.sku, sku]));
  report("Pinned SKUs", String(pinned.size), pinned.size === Object.keys(PINNED_SKUS).length);
  const hero = pinned.get(PINNED_SKUS.dtcHero);
  const heroShare = hero ? hero.dtc_sales / (hero.dtc_sales + hero.retail_sales) : 0;
  const heroContribution = hero ? hero.dtc_contribution / hero.dtc_sales : 0;
  report(PINNED_SKUS.dtcHero, hero
    ? `${(heroShare * 100).toFixed(1)}% DTC / ${(heroContribution * 100).toFixed(1)}% DTC contribution / day ${hero.deficit ?? "none"}`
    : "missing", !!hero && heroShare > 0.70 && heroContribution > 0.40 &&
      hero.deficit !== null && hero.deficit >= 5 && hero.deficit <= 12);

  const spike = pinned.get(PINNED_SKUS.retailSpike);
  const spikeShare = spike ? spike.retail_sales / (spike.dtc_sales + spike.retail_sales) : 0;
  const spikeOrder = spike ? Math.max(...spike.retail.slice(-7)) : 0;
  const earlierOrders = spike?.retail.slice(0, -7).filter((units) => units > 0) ?? [];
  report(PINNED_SKUS.retailSpike, spike ? `${(spikeShare * 100).toFixed(1)}% retail / ${spikeOrder}-unit recent PO` : "missing",
    !!spike && spikeShare > 0.80 && earlierOrders.length > 0 && spikeOrder >= 1.5 * mean(earlierOrders)
      && spike.retail_contribution / spike.retail_sales < 0.30);

  const excess = pinned.get(PINNED_SKUS.excessCash);
  const cancellable = excess?.inbound.some((line) => line.cancellable) ?? false;
  report(PINNED_SKUS.excessCash, excess ? `${usd(excess.excessValue)} excess / cancellable PO ${cancellable ? "yes" : "no"}` : "missing",
    !!excess && excess.excessValue > 10_000_000 && cancellable);

  const late = pinned.get(PINNED_SKUS.latePartialPo)?.late.find((line) => line.status === "partial" &&
    line.received > 0 && line.received < line.ordered && line.hasReceipt && line.eta !== null && line.eta >= asOfDate);
  report(PINNED_SKUS.latePartialPo, late ? `${late.received}/${late.ordered} received / ETA ${late.eta}` : "missing or invalid", !!late);

  const trade = pinned.get(PINNED_SKUS.moqTradeoff);
  const competitor = trade?.sources.find((source) => !source.primary && source.reliability === "high" &&
    source.expedite && source.tiers.length >= 2 && source.moq < trade.primary.moq && source.lead < trade.primary.lead
    && source.quote < trade.primary.quote && source.tiers[0]!.unitCostCents > trade.primary.tiers[0]!.unitCostCents);
  report(PINNED_SKUS.moqTradeoff, trade && competitor
    ? `MOQ ${trade.primary.moq} vs ${competitor.moq} / stock ${trade.available} vs ROP ${trade.rop}` : "missing or invalid",
    !!trade && !!competitor && trade.position <= trade.rop && trade.risk);

  const control = pinned.get(PINNED_SKUS.healthyControl);
  report(PINNED_SKUS.healthyControl, control
    ? `${control.dos.toFixed(1)} days / stock ${control.available} vs ROP ${control.rop}` : "missing",
    !!control && control.healthy && control.available >= control.rop * 1.25 && control.dos >= 45 && control.dos <= 60);

  const riskCount = scenarios.filter((sku) => sku.risk).length;
  const excessCount = scenarios.filter((sku) => sku.excessValue > 0).length;
  const lateLines = scenarios.flatMap((sku) => sku.late);
  const lateSuppliers = new Set(lateLines.map((line) => line.supplier)).size;
  const healthyCount = scenarios.filter((sku) => sku.healthy).length;
  const confirmCount = scenarios.filter((sku) => sku.uncertainCover).length;
  report("30d risk / excess / healthy", `${riskCount} / ${excessCount} / ${healthyCount}`,
    riskCount >= 15 && riskCount <= 28 && excessCount >= 20 && excessCount <= 32 && healthyCount >= 110 && healthyCount <= 140);
  report("Overdue lines / suppliers / confirmable SKUs", `${lateLines.length} / ${lateSuppliers} / ${confirmCount}`,
    lateLines.length >= 10 && lateLines.length <= 18 && lateSuppliers >= 5 && lateSuppliers <= 7 && confirmCount >= 2);
}
