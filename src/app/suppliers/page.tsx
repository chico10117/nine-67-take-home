import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getServerSession } from "@/access";
import { SupplierCodeSchema } from "@/contracts";
import { AppShell } from "@/components/AppShell";
import { toShellUser } from "@/components/shell-user";
import { SuppliersView } from "@/components/SuppliersView";
import { getSuppliersSummary } from "@/inventory";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Suppliers · Meridian Inventory Intelligence" };

function parseSupplierParam(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  const parsed = SupplierCodeSchema.safeParse(value);
  return parsed.success ? parsed.data.toUpperCase() : undefined;
}

export default async function SuppliersPage({ searchParams }: { searchParams: Promise<{ supplier?: string | string[] }> }) {
  const user = await getServerSession();
  if (!user) redirect("/login");
  const [data, params] = await Promise.all([getSuppliersSummary(user.tenantId), searchParams]);
  const requested = parseSupplierParam(params.supplier);
  const initialSupplierCode = requested && data.suppliers.some((s) => s.supplierCode === requested) ? requested : undefined;
  return (
    <AppShell user={toShellUser(user)} asOfDate={data.asOfDate}>
      <SuppliersView data={data} {...(initialSupplierCode ? { initialSupplierCode } : {})} />
    </AppShell>
  );
}
