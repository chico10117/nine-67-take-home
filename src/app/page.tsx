import { redirect } from "next/navigation";
import { getServerSession } from "@/access";
import { AppShell } from "@/components/AppShell";
import { MorningCockpit } from "@/components/MorningCockpit";
import type { CategoryRiskRow, StockoutRunwayPoint } from "@/components/MorningVisuals";
import { toShellUser } from "@/components/shell-user";
import { CATEGORY_CODES, CATEGORY_META, InventoryListQuerySchema, type CategoryCode } from "@/contracts";
import { getSnapshotSummary, getSuppliersSummary, listAllSnapshotItems, listInventory } from "@/inventory";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const user = await getServerSession();
  if (!user) redirect("/login");

  const snapshot = await getSnapshotSummary(user.tenantId);
  if (!snapshot) {
    return (
      <AppShell user={toShellUser(user)}>
        <p role="alert" className="rounded-xl border border-hairline bg-card px-4 py-6 text-[14px] text-ink-2">
          No current planning snapshot is available yet. Run the snapshot materializer and reload.
        </p>
      </AppShell>
    );
  }

  const [initialList, allSnapshot, suppliers] = await Promise.all([
    listInventory(user.tenantId, InventoryListQuerySchema.parse({ page: 1, pageSize: 25 })),
    listAllSnapshotItems(user.tenantId),
    getSuppliersSummary(user.tenantId),
  ]);
  const supplierOptions = suppliers.suppliers
    .map((s) => ({ code: s.supplierCode, name: s.name }))
    .sort((a, b) => a.code.localeCompare(b.code));

  const allItems = allSnapshot?.items ?? [];
  const stockoutPoints: StockoutRunwayPoint[] = allItems
    .filter((item) => item.firstDeficitDay !== null && item.firstDeficitDay <= 30)
    .map((item) => ({
      sku: item.sku,
      name: item.name,
      category: item.category,
      day: item.firstDeficitDay!,
      date: item.firstDeficitDate,
      exposure30dCents: item.exposure30dCents,
      availableUnits: item.availableUnits,
    }));

  const byCat = new Map<
    CategoryCode,
    { stockoutCount: number; excessCount: number; exposure30dCents: number; excessCashCents: number }
  >(
    CATEGORY_CODES.map((code) => [
      code,
      { stockoutCount: 0, excessCount: 0, exposure30dCents: 0, excessCashCents: 0 },
    ]),
  );
  for (const item of allItems) {
    const bucket = byCat.get(item.category);
    if (!bucket) continue;
    if (item.firstDeficitDay !== null && item.firstDeficitDay <= 30) bucket.stockoutCount += 1;
    if (item.excessValueCents > 0) bucket.excessCount += 1;
    bucket.exposure30dCents += item.exposure30dCents;
    bucket.excessCashCents += item.excessValueCents;
  }
  const categoryRisk: CategoryRiskRow[] = CATEGORY_CODES.map((code) => ({
    code,
    label: CATEGORY_META[code].label,
    ...byCat.get(code)!,
  })).sort(
    (a, b) => b.exposure30dCents - a.exposure30dCents || b.excessCashCents - a.excessCashCents || a.code.localeCompare(b.code),
  );

  return (
    <AppShell user={toShellUser(user)} asOfDate={snapshot.asOfDate} policyVersion={snapshot.policyVersion}>
      <MorningCockpit
        userId={user.id}
        snapshot={snapshot}
        initialList={initialList}
        suppliers={supplierOptions}
        stockoutPoints={stockoutPoints}
        categoryRisk={categoryRisk}
      />
    </AppShell>
  );
}
