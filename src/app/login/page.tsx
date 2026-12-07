import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { getServerSession, sanitizeNextPath } from "@/access";
import { MeridianMark } from "@/components/AppShell";
import { LoginForm } from "@/components/LoginForm";
import { DEFAULT_AS_OF_DATE, POLICY_VERSION } from "@/contracts";
import { formatShortDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sign in · Meridian Inventory Intelligence" };

interface LoginPageProps {
  searchParams: Promise<{ next?: string | string[] }>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const rawNext = (await searchParams).next;
  const nextPath = sanitizeNextPath(Array.isArray(rawNext) ? rawNext[0] : rawNext);
  const user = await getServerSession();
  if (user) redirect(nextPath);

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="grid w-full max-w-[920px] overflow-hidden rounded-2xl border border-hairline bg-card md:grid-cols-[1.1fr_1fr]">
        <section className="flex flex-col justify-between gap-10 border-b border-hairline bg-subtle/70 px-7 py-8 md:border-b-0 md:border-r md:px-10 md:py-12">
          <div>
            <MeridianMark className="h-8 w-8" />
            <h1 className="font-display mt-8 text-[34px] font-semibold leading-[1.05] text-ink md:text-[40px]">Meridian Home Goods</h1>
            <p className="font-display mt-3 text-[17px] italic text-ink-2">Inventory intelligence for Retail and DTC</p>
            <div className="rule-double mt-6 w-24" />
          </div>
          <dl className="tabular-nums flex gap-8 text-[12px]">
            <div>
              <dt className="text-ink-3">Snapshot</dt>
              <dd className="font-medium text-ink">{formatShortDate(DEFAULT_AS_OF_DATE)}</dd>
            </div>
            <div>
              <dt className="text-ink-3">Policy</dt>
              <dd className="font-mono text-[11.5px] font-medium text-ink">{POLICY_VERSION}</dd>
            </div>
          </dl>
        </section>

        <section className="px-7 py-8 md:px-10 md:py-12" aria-labelledby="signin-heading">
          <h2 id="signin-heading" className="font-display text-[22px] font-semibold text-ink">Sign in</h2>
          <p className="mt-1 text-[13px] text-ink-3">Use the demo credentials you were given.</p>
          <div className="mt-6">
            <LoginForm nextPath={nextPath} />
          </div>
          <p className="mt-8 flex items-center gap-2 text-[12px] text-ink-3" title="HttpOnly signed cookie">
            <ShieldCheck size={14} aria-hidden className="shrink-0 text-healthy" />
            Secure session · 8h · read-only demo
          </p>
        </section>
      </div>
    </main>
  );
}
