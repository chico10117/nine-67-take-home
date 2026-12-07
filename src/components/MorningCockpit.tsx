"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import type { CategoryCode, InventoryListResponseDto, SnapshotSummaryDto } from "@/contracts";
import type { SupplierOption } from "@/lib/data-source";
import { formatCurrencyCents, formatDecimal, formatPercent } from "@/lib/format";
import { AskPanel } from "./AskPanel";
import { InventoryTable } from "./InventoryTable";
import { MorningVisuals, type CategoryRiskRow, type StockoutRunwayPoint } from "./MorningVisuals";
import { SkuDetailDrawer } from "./SkuDetailDrawer";
import { cx } from "./ui";

export function MorningCockpit({
  userId,
  snapshot,
  initialList,
  suppliers,
  stockoutPoints,
  categoryRisk,
}: {
  userId: string;
  snapshot: SnapshotSummaryDto;
  initialList: InventoryListResponseDto;
  suppliers: readonly SupplierOption[];
  stockoutPoints: readonly StockoutRunwayPoint[];
  categoryRisk: readonly CategoryRiskRow[];
}) {
  const [openSku, setOpenSku] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<CategoryCode | "">("");
  const closeDrawer = useCallback(() => setOpenSku(null), []);
  const retail = snapshot.channels.find((c) => c.channel === "retail");
  const dtc = snapshot.channels.find((c) => c.channel === "dtc");

  return (
    <div className="space-y-5">
      <header>
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <h1 className="font-display text-[30px] font-semibold leading-[1.1] text-ink md:text-[34px]">
            Morning Priority Briefing
          </h1>
          <p className="tabular-nums text-[12.5px] leading-relaxed text-ink-2">
            <strong className="text-ink">{formatCurrencyCents(snapshot.annualNetSalesCents, { compact: true })}</strong> annual sales
            {retail ? <> · Retail {formatCurrencyCents(retail.netSalesCents, { compact: true })} ({formatPercent(retail.grossMarginPct)} GM)</> : null}
            {dtc ? <> · DTC {formatCurrencyCents(dtc.netSalesCents, { compact: true })} ({formatPercent(dtc.grossMarginPct)} GM)</> : null}
            {" "}· {formatDecimal(snapshot.annualInventoryTurns)}× turns
          </p>
        </div>
        <div className="rule-double mt-3" />
      </header>

      <dl className="grid grid-cols-1 overflow-hidden rounded-[3px] border border-hairline bg-card sm:grid-cols-2 lg:grid-cols-5 [&>div]:border-hairline max-sm:[&>div+div]:border-t sm:max-lg:[&>div:nth-child(even)]:border-l sm:max-lg:[&>div:nth-child(n+3)]:border-t lg:[&>div+div]:border-l">
        <Kpi
          label="Needs action today"
          value={
            <>
              {snapshot.actionableSkusCount}
              <span className="ml-1 text-[13px] font-normal text-ink-3">of {snapshot.totalSkus}</span>
            </>
          }
          sub={
            <span className="flex flex-wrap gap-x-2">
              <span className="text-critical">{snapshot.stockout30dCount} stockout</span>·
              <span className="text-warning">{snapshot.lateSupplierSkusCount} late</span>·
              <span className="text-excess">{snapshot.excessSkusCount} excess</span>
            </span>
          }
        />
        <Kpi
          label="30d exposure"
          value={<span className="text-critical">{formatCurrencyCents(snapshot.exposure30dCents, { compact: true })}</span>}
          sub="Margin at risk"
        />
        <Kpi
          label="Excess cash"
          value={<span className="text-excess">{formatCurrencyCents(snapshot.excessCashCents, { compact: true })}</span>}
          sub="Above 90d policy"
        />
        <Kpi
          label="Overdue PO lines"
          value={
            <>
              {snapshot.openOverduePoLinesCount}
              <span className="ml-1 text-[13px] font-normal text-ink-3">lines</span>
            </>
          }
          sub={
            <Link href="/suppliers" className="inline-flex items-center gap-1 text-brand hover:underline hover:underline-offset-2">
              across {snapshot.overdueSupplierCount} suppliers <ArrowRight size={12} aria-hidden />
            </Link>
          }
        />
        <Kpi
          label="Current inventory"
          value={formatCurrencyCents(snapshot.currentInventoryValueCents, { compact: true })}
          sub={`Avg ${formatDecimal(snapshot.inventoryDaysOnHand)} DOH`}
        />
      </dl>

      <MorningVisuals
        asOfDate={snapshot.asOfDate}
        totalExposure30dCents={snapshot.exposure30dCents}
        stockoutPoints={stockoutPoints}
        categoryRisk={categoryRisk}
        selectedCategory={selectedCategory}
        onSelectCategory={setSelectedCategory}
        onOpenSku={setOpenSku}
      />

      <AskPanel userId={userId} onOpenSku={setOpenSku} />

      <InventoryTable
        initial={initialList}
        snapshot={snapshot}
        suppliers={suppliers}
        onOpenSku={setOpenSku}
        activeSku={openSku}
        selectedCategory={selectedCategory}
        onCategoryChange={setSelectedCategory}
      />

      {openSku ? <SkuDetailDrawer sku={openSku} onClose={closeDrawer} /> : null}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: ReactNode; sub: ReactNode }) {
  return (
    <div className={cx("px-4 py-3.5 lg:px-5")}>
      <dt className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink-3">{label}</dt>
      <dd className="tabular-nums font-display mt-1 text-[28px] font-semibold leading-none text-ink">{value}</dd>
      <dd className="tabular-nums mt-1.5 text-[11.5px] leading-snug text-ink-3">{sub}</dd>
    </div>
  );
}
