import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getServerSession } from "@/access";
import { AppShell } from "@/components/AppShell";
import { toShellUser } from "@/components/shell-user";
import { SuppliersView } from "@/components/SuppliersView";
import { getSuppliersSummary } from "@/inventory";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Suppliers · Meridian Inventory Intelligence" };

export default async function SuppliersPage() {
  const user = await getServerSession();
  if (!user) redirect("/login");
  const data = await getSuppliersSummary(user.tenantId);
  return (
    <AppShell user={toShellUser(user)}>
      <SuppliersView data={data} />
    </AppShell>
  );
}
