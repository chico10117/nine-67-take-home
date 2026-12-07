import type { Metadata } from "next";
import { AppShell } from "@/components/AppShell";
import { SuppliersView } from "@/components/SuppliersView";
import { getSuppliers } from "@/lib/data-source";

export const metadata: Metadata = { title: "Suppliers · Meridian Inventory Intelligence" };

export default async function SuppliersPage() {
  const data = await getSuppliers();
  return (
    <AppShell>
      <SuppliersView data={data} />
    </AppShell>
  );
}
