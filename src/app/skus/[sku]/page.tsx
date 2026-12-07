import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";
import { getServerSession } from "@/access";
import { AppShell } from "@/components/AppShell";
import { toShellUser } from "@/components/shell-user";
import { SkuDetailContent } from "@/components/SkuDetailContent";
import { SkuCodeSchema } from "@/contracts";
import { getSkuDetail } from "@/inventory";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ sku: string }>;
}

function parseSku(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const parsed = SkuCodeSchema.safeParse(decoded);
  return parsed.success ? parsed.data.toUpperCase() : null;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const sku = parseSku((await params).sku);
  return { title: sku ? `${sku} · Meridian Inventory Intelligence` : "SKU · Meridian Inventory Intelligence" };
}

export default async function SkuPage({ params }: PageProps) {
  const user = await getServerSession();
  if (!user) redirect("/login");

  const sku = parseSku((await params).sku);
  if (!sku) notFound();
  const detail = await getSkuDetail(user.tenantId, sku);
  if (!detail) notFound();

  return (
    <AppShell user={toShellUser(user)} asOfDate={detail.asOfDate}>
      <nav aria-label="Breadcrumb" className="mb-4 text-[12.5px]">
        <Link href="/" className="inline-flex items-center gap-1 text-ink-2 hover:text-brand">
          <ArrowLeft size={14} aria-hidden /> Morning Cockpit
        </Link>
      </nav>
      <div className="rounded-xl border border-hairline bg-card px-4 py-5 md:px-8 md:py-7">
        <SkuDetailContent detail={detail} headingLevel="h1" />
      </div>
    </AppShell>
  );
}
