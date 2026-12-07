import { redirect } from "next/navigation";
import { getServerSession } from "@/access";
import { AppShell } from "@/components/AppShell";
import { toShellUser } from "@/components/shell-user";
import { MorningCockpit } from "@/components/MorningCockpit";
import { InventoryListQuerySchema } from "@/contracts";
import { getSnapshotSummary, getSuppliersSummary, listInventory } from "@/inventory";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const user = await getServerSession();
  if (!user) redirect("/login");

  const snapshot = await getSnapshotSummary(user.tenantId);
  if (!snapshot) {
    return (
      <AppShell user={toShellUser(user)}>
        <p role="alert" className="rounded-[3px] border border-hairline bg-card px-4 py-6 text-[14px] text-ink-2">
          No current planning snapshot is available yet. Run the snapshot materializer and reload.
        </p>
      </AppShell>
    );
  }

  const [initialList, suppliers] = await Promise.all([
    listInventory(user.tenantId, InventoryListQuerySchema.parse({ page: 1, pageSize: 25 })),
    getSuppliersSummary(user.tenantId),
  ]);
  const supplierOptions = suppliers.suppliers
    .map((s) => ({ code: s.supplierCode, name: s.name }))
    .sort((a, b) => a.code.localeCompare(b.code));

  return (
    <AppShell user={toShellUser(user)}>
      <MorningCockpit snapshot={snapshot} initialList={initialList} suppliers={supplierOptions} />
    </AppShell>
  );
}
