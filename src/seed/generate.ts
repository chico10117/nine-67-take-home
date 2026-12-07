import { createHash } from "node:crypto";
import {
  CHANNELS, DETERMINISTIC_SEED, ECONOMICS_TARGETS, HISTORY_DAYS,
  HISTORY_START_DATE, PINNED_SKUS, type Channel,
} from "../contracts/constants";
import type { PriceTier } from "../contracts/inventory";
import { between, buildCatalog, type CatalogProduct, type Random, type Supplier, SUPPLIER_CATALOG } from "./catalog";

const DAY_MS = 86_400_000;
const startMs = Date.parse(HISTORY_START_DATE);
const days = Array.from({ length: HISTORY_DAYS }, (_, day) => new Date(startMs + day * DAY_MS));
const dtcWeekday = [1.13, 1.06, 0.91, 0.88, 0.94, 1.05, 1.03] as const;

export function seedId(key: string): string {
  const hex = createHash("sha256").update(`meridian:${DETERMINISTIC_SEED}:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function dayDate(day: number): string {
  return new Date(startMs + day * DAY_MS).toISOString().slice(0, 10);
}

function mulberry32(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface DemandDraft {
  product: CatalogProduct;
  wholesaleCase: number;
  shortage: { start: number; end: number } | null;
  retail: number[];
  dtc: number[];
  priceVariance: Record<Channel, number>;
  variableCostRatio: Record<Channel, number>;
}

function draftDemand(product: CatalogProduct, index: number, random: Random): DemandDraft {
  const retail: number[] = [];
  const dtc: number[] = [];
  const wholesaleCase = [6, 8, 12, 16, 24][index % 5]!;
  let orderWeekday = 1;
  let supplementalWeekday: number | null = null;
  const phase = random() * Math.PI * 2;
  for (const [day, date] of days.entries()) {
    const weekday = date.getUTCDay();
    if (weekday === 0) {
      orderWeekday = between(random, 1, 5);
      supplementalWeekday = random() < 0.24 ? (orderWeekday + 1) % 5 + 1 : null;
    }
    const seasonal = 1 + 0.11 * Math.sin(day * 2 * Math.PI / HISTORY_DAYS + phase);
    const spike = product.sku === PINNED_SKUS.retailSpike && day === HISTORY_DAYS - 5;
    const wholesaleUnits = weekday === orderWeekday
      ? product.retailDaily * 6.5 * seasonal * (0.87 + random() * 0.23)
      : weekday === supplementalWeekday ? product.retailDaily * 2.4 * seasonal : 0;
    retail.push(wholesaleUnits + (spike ? product.retailDaily * 9 : 0));
    dtc.push(product.dtcDaily * seasonal * dtcWeekday[weekday]! * (0.86 + random() * 0.28));
  }

  let shortage: DemandDraft["shortage"] = null;
  if (!product.isPinnedScenario && index % 11 === 0) {
    const start = between(random, 105, 272);
    shortage = { start, end: start + between(random, 2, 6) };
  }
  return {
    product, wholesaleCase, retail, dtc, shortage,
    priceVariance: {
      retail: (random() - 0.5) * 0.08 + (product.sku === PINNED_SKUS.retailSpike ? -0.035 : 0),
      dtc: (random() - 0.5) * 0.08 + (product.sku === PINNED_SKUS.dtcHero ? 0.035 : 0),
    },
    variableCostRatio: { retail: 0.07 + random() * 0.02, dtc: 0.13 + random() * 0.02 },
  };
}

function isShortageDay(shortage: DemandDraft["shortage"], day: number): boolean {
  return shortage !== null && day >= shortage.start && day < shortage.end;
}

function caseDemand(units: number, scale: number, pack: number): number {
  return units === 0 ? 0 : Math.max(1, Math.round(units * scale / pack)) * pack;
}

const netSalesTargets: Record<Channel, number> = {
  retail: ECONOMICS_TARGETS.retailNetSalesCents, dtc: ECONOMICS_TARGETS.dtcNetSalesCents,
};
const costRatios: Record<Channel, number> = {
  retail: 1 - ECONOMICS_TARGETS.retailGrossMargin, dtc: 1 - ECONOMICS_TARGETS.dtcGrossMargin,
};

function calibrateDemand(drafts: DemandDraft[], channel: Channel): number {
  // Solve the channel's shipped standard cost using integer cases and baskets.
  const targetCogs = netSalesTargets[channel] * costRatios[channel];
  let low = 0;
  let high = 4;
  for (let iteration = 0; iteration < 20; iteration++) {
    const scale = (low + high) / 2;
    let cogs = 0;
    for (const draft of drafts) {
      const pack = channel === "retail" ? draft.wholesaleCase : 1;
      for (let day = 0; day < HISTORY_DAYS; day++) {
        if (!isShortageDay(draft.shortage, day)) {
          cogs += caseDemand(draft[channel][day]!, scale, pack) * draft.product.standardCostCents;
        }
      }
    }
    if (cogs < targetCogs) low = scale;
    else high = scale;
  }
  return (low + high) / 2;
}

interface CalibratedProduct {
  product: CatalogProduct;
  requested: Record<Channel, number[]>;
  prices: Record<Channel, number>;
  variableCosts: Record<Channel, number>;
  shortage: { start: number; end: number } | null;
}

function calibratePrices(drafts: DemandDraft[]): CalibratedProduct[] {
  const products = drafts.map((draft): CalibratedProduct => ({
    product: draft.product, shortage: draft.shortage,
    requested: { retail: [], dtc: [] }, prices: { retail: 0, dtc: 0 }, variableCosts: { retail: 0, dtc: 0 },
  }));

  for (const channel of CHANNELS) {
    const scale = calibrateDemand(drafts, channel);
    const economics = drafts.map((draft, index) => {
      const row = products[index]!;
      const pack = channel === "retail" ? draft.wholesaleCase : 1;
      row.requested[channel] = draft[channel].map((units) => caseDemand(units, scale, pack));
      const shipped = row.requested[channel].reduce((sum, units, day) =>
        sum + (isShortageDay(draft.shortage, day) ? 0 : units), 0);
      return { unroundedPrice: draft.product.standardCostCents / costRatios[channel] * (1 + draft.priceVariance[channel]), shipped };
    });
    const total = economics.reduce((sum, row) => sum + row.unroundedPrice * row.shipped, 0);
    for (const [index, product] of products.entries()) {
      const price = Math.round(economics[index]!.unroundedPrice * netSalesTargets[channel] / total);
      product.prices[channel] = price;
      product.variableCosts[channel] = Math.round(price * drafts[index]!.variableCostRatio[channel]);
    }
  }
  return products;
}

interface Source {
  supplier: Supplier;
  isPrimary: boolean;
  leadDays: number;
  freightCents: number;
  expediteLeadDays: number | null;
  expediteFreightCents: number | null;
  expediteSurchargeCents: number;
  moqUnits: number;
  packSizeUnits: number;
  priceTiers: PriceTier[];
}

function approveSources(product: CatalogProduct, random: Random): Source[] {
  return product.supplierNumbers.map((supplierNumber, index) => {
    const supplier = SUPPLIER_CATALOG[supplierNumber - 1]!;
    const isPrimary = index === 0;
    const tradeoff = product.sku === PINNED_SKUS.moqTradeoff;
    const packSizeUnits = tradeoff ? (isPrimary ? 60 : 12) : [6, 12, 24, 36][between(random, 0, 3)]!;
    const moqUnits = packSizeUnits * (tradeoff ? (isPrimary ? 30 : 12) : between(random, 3, 10));
    const leadDays = supplier.leadDays + (product.isPinnedScenario ? 0 : between(random, -2, 2));
    const expediteLeadDays = tradeoff ? (isPrimary ? null : 6)
      : supplier.tier !== "watch" || random() < 0.42 ? Math.round(leadDays * 0.57) : null;
    const freightCents = between(random, 32, 135) * 1000;
    const baseCost = product.standardCostCents * (tradeoff ? (isPrimary ? 0.91 : 1.08)
      : isPrimary ? 0.96 + random() * 0.08 : 0.98 + random() * 0.13);
    return {
      supplier, isPrimary, leadDays, freightCents,
      expediteLeadDays,
      expediteFreightCents: expediteLeadDays === null ? null : Math.round(freightCents * 2.1),
      expediteSurchargeCents: expediteLeadDays === null ? 0 : Math.round(baseCost * 0.07),
      moqUnits, packSizeUnits,
      priceTiers: [1, 2, ...(random() < 0.57 || tradeoff ? [4] : [])].map((multiple, tier) => ({
        minQtyUnits: moqUnits * multiple, unitCostCents: Math.round(baseCost * (1 - 0.036 * tier)),
      })),
    };
  });
}

interface SeedReceipt {
  date: string;
  units: number;
}

interface SeedOrder {
  source: Source;
  orderDate: string;
  promiseDate: string;
  confirmedDate: string | null;
  completedDate: string | null;
  units: number;
  received: number;
  unitCostCents: number;
  status: "received" | "open" | "partial";
  cancellable: boolean;
  receipts: SeedReceipt[];
}

interface StockDay {
  date: string;
  opening: number;
  receipt: number;
  closing: number;
  shippedRetail: number;
  shippedDtc: number;
}

function pickUnitCost(source: Source, units: number): number {
  return (source.priceTiers.findLast((tier) => tier.minQtyUnits <= units) ?? source.priceTiers[0]!).unitCostCents;
}

function completedOrder(
  source: Source, day: number, units: number, random: Random, missedPromise?: number,
): SeedOrder {
  const onTimeChance = { high: 0.92, medium: 0.80, watch: 0.63 }[source.supplier.tier];
  const delay = random() < onTimeChance ? between(random, -4, 0) : between(random, 1, source.supplier.tier === "watch" ? 11 : 6);
  const promise = missedPromise ?? day - delay;
  return {
    source, orderDate: dayDate(promise - source.leadDays), promiseDate: dayDate(promise),
    confirmedDate: null, completedDate: dayDate(day), units, received: units,
    unitCostCents: pickUnitCost(source, units), status: "received", cancellable: false,
    receipts: [{ date: dayDate(day), units }],
  };
}

function remainingOrders(product: CatalogProduct, sources: Source[], dailyUnits: number, random: Random): SeedOrder[] {
  const primary = sources[0]!;
  const randomUnitQty = (cover: number) => primary.packSizeUnits * Math.ceil(dailyUnits * cover / primary.packSizeUnits);
  const order = (source: Source, promise: number, units: number, options: {
    confirmed?: number; receipt?: { day: number; units: number }; cancellable?: boolean;
  } = {}): SeedOrder => ({
    source, orderDate: dayDate(Math.min(HISTORY_DAYS - 1, promise - source.leadDays)),
    promiseDate: dayDate(promise), confirmedDate: options.confirmed === undefined ? null : dayDate(options.confirmed),
    completedDate: null, units, received: options.receipt?.units ?? 0,
    unitCostCents: pickUnitCost(source, units), status: options.receipt ? "partial" : "open",
    cancellable: options.cancellable ?? false,
    receipts: options.receipt ? [{ date: dayDate(options.receipt.day), units: options.receipt.units }] : [],
  });

  if (product.sku === PINNED_SKUS.latePartialPo) {
    return [order(primary, HISTORY_DAYS - 11, 1500, {
      confirmed: HISTORY_DAYS + 8, receipt: { day: HISTORY_DAYS - 8, units: 600 },
    })];
  }
  if (product.profile === "overdue") {
    const overdueSupplierCodes = new Set(["SUP-02", "SUP-04", "SUP-05", "SUP-06", "SUP-08", "SUP-12"]);
    const source = sources.find((candidate) => overdueSupplierCodes.has(candidate.supplier.code)) ?? primary;
    const promise = HISTORY_DAYS - between(random, 3, 15);
    const units = randomUnitQty(37);
    if (product.profileIndex % 3 !== 0) return [order(source, promise, units)];
    return [order(source, promise, units, {
      confirmed: HISTORY_DAYS + between(random, 4, 12),
      receipt: { day: HISTORY_DAYS - 2, units: Math.floor(units / 3) },
    })];
  }
  if (product.sku === PINNED_SKUS.excessCash || (product.profile === "excess" && product.profileIndex % 3 === 0)) {
    return [order(primary, HISTORY_DAYS + 11, randomUnitQty(21), { cancellable: true })];
  }
  if (!product.isPinnedScenario && product.profile === "baseline" && random() < 0.34) {
    return [order(primary, HISTORY_DAYS + between(random, 6, 20), randomUnitQty(22))];
  }
  return [];
}

function buildHistory(row: CalibratedProduct, sources: Source[], random: Random) {
  const { product, requested, shortage } = row;
  const demand = requested.retail.map((retail, day) => retail + requested.dtc[day]!);
  const cumulative = [0];
  for (const units of demand) cumulative.push(cumulative.at(-1)! + units);
  const averageDaily = cumulative[HISTORY_DAYS]! / HISTORY_DAYS;
  const recentDaily = (cumulative[HISTORY_DAYS]! - cumulative[HISTORY_DAYS - 56]!) / 56;
  const reservedUnits = Math.round(recentDaily * (product.sku === PINNED_SKUS.excessCash ? 0 : 0.8));
  const finalClosing = reservedUnits + (product.sku === PINNED_SKUS.excessCash ? 9100 : Math.round(product.coverDays * recentDaily));
  const historyBuffer = Math.round(averageDaily * between(random, 61, 71));
  const orders = remainingOrders(product, sources, recentDaily, random);
  const scheduledReceipts = new Map<number, number>();
  for (const order of orders) {
    for (const receipt of order.receipts) {
      const day = (Date.parse(receipt.date) - startMs) / DAY_MS;
      scheduledReceipts.set(day, (scheduledReceipts.get(day) ?? 0) + receipt.units);
    }
  }
  // The replenishment cycle targets a stock buffer and lets it run down toward the frozen opening position.
  // Cap the buffer by remaining annual demand so the final drawdown does not need artificial adjustments.
  const inventory: StockDay[] = [];
  let onHand = historyBuffer;
  let nextReceiptDay = 0;
  let cycle = 0;
  for (let day = 0; day < HISTORY_DAYS; day++) {
    const opening = onHand;
    let receipt = scheduledReceipts.get(day) ?? 0;
    if (day === shortage?.start) {
      // A missed replenishment leaves the warehouse without receipts until the revised delivery.
      nextReceiptDay = shortage.end;
    } else if (day === nextReceiptDay) {
      const horizon = shortage && day < shortage.start ? shortage.start : HISTORY_DAYS;
      const endDay = Math.min(horizon, day + between(random, 15, 23));
      let partialThisCycle = 0;
      let partialAfterCycle = 0;
      for (const [receiptDay, quantity] of scheduledReceipts) {
        if (receiptDay < day) continue;
        if (receiptDay < endDay) partialThisCycle += quantity;
        else partialAfterCycle += quantity;
      }
      const closingTarget = endDay === HISTORY_DAYS ? finalClosing
        : Math.min(historyBuffer,
          finalClosing + cumulative[HISTORY_DAYS]! - cumulative[endDay]! - partialAfterCycle,
          horizon === HISTORY_DAYS ? historyBuffer : cumulative[horizon]! - cumulative[endDay]!);
      const cycleDemand = cumulative[endDay]! - cumulative[day]!;
      const units = Math.max(0, cycleDemand + closingTarget - opening - partialThisCycle);
      if (units > 0) {
        const source = cycle % 4 !== 2 ? sources[0]! : sources[1 + (Math.floor(cycle / 4) % (sources.length - 1))]!;
        const missedPromise = day === shortage?.end ? shortage.start : undefined;
        orders.push(completedOrder(source, day, units, random, missedPromise));
        receipt += units;
      }
      nextReceiptDay = endDay;
      cycle++;
    }

    const shippedRetail = Math.min(requested.retail[day]!, opening + receipt);
    const shippedDtc = Math.min(requested.dtc[day]!, opening + receipt - shippedRetail);
    onHand = opening + receipt - shippedRetail - shippedDtc;
    inventory.push({ date: dayDate(day), opening, receipt, shippedRetail, shippedDtc, closing: onHand });
  }

  return { ...row, sources, orders, inventory, reservedUnits };
}

export function generateSeed() {
  const random = mulberry32(DETERMINISTIC_SEED);
  const drafts = buildCatalog(random).map((product, index) => draftDemand(product, index, random));
  const products = calibratePrices(drafts).map((row) => buildHistory(row, approveSources(row.product, random), random));
  return { suppliers: SUPPLIER_CATALOG, products };
}
