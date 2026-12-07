import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { SkuDetailContent } from "@/components/SkuDetailContent";
import { SkuCodeSchema } from "@/contracts";
import { getSkuDetailSync } from "@/lib/data-source";

interface PageProps {
  params: Promise<{ sku: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { sku } = await params;
  const parsed = SkuCodeSchema.safeParse(decodeURIComponent(sku));
  return { title: parsed.success ? `${parsed.data.toUpperCase()} · Meridian Inventory Intelligence` : "SKU · Meridian Inventory Intelligence" };
}

export default async function SkuPage({ params }: PageProps) {
  const { sku } = await params;
  const parsed = SkuCodeSchema.safeParse(decodeURIComponent(sku));
  if (!parsed.success) notFound();
  const detail = getSkuDetailSync(parsed.data);
  if (!detail) notFound();

  return (
    <AppShell>
      <nav aria-label="Breadcrumb" className="mb-4 text-[12.5px]">
        <Link href="/" className="inline-flex items-center gap-1 text-ink-2 hover:text-brand">
          <ArrowLeft size={14} aria-hidden /> Morning Cockpit
        </Link>
      </nav>
      <div className="rounded-[3px] border border-hairline bg-card px-4 py-5 md:px-8 md:py-7">
        <SkuDetailContent detail={detail} headingLevel="h1" />
      </div>
    </AppShell>
  );
}
