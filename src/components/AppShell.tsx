"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LogOut, Menu, X } from "lucide-react";
import { DEFAULT_AS_OF_DATE, POLICY_VERSION } from "@/contracts";
import { clearAllAskThreads } from "@/lib/ask-storage";
import { logout } from "@/lib/data-source";
import { formatShortDate } from "@/lib/format";
import { GlossaryFooter } from "./GlossaryFooter";
import type { ShellUser } from "./shell-user";
import { cx } from "./ui";

const NAV = [
  { href: "/", label: "Morning Cockpit" },
  { href: "/suppliers", label: "Suppliers" },
] as const;

export function MeridianMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 28" aria-hidden className={className}>
      <rect x="0.5" y="0.5" width="27" height="27" rx="6" fill="#17365d" />
      <path d="M14 4 V24" stroke="#f8f7f4" strokeWidth="1.2" />
      <path d="M5 18 Q14 6 23 18" fill="none" stroke="#f8f7f4" strokeWidth="1.6" />
      <circle cx="14" cy="12" r="1.8" fill="#f8f7f4" />
    </svg>
  );
}

export function AppShell({
  children,
  user,
  asOfDate = DEFAULT_AS_OF_DATE,
  policyVersion = POLICY_VERSION,
}: {
  children: ReactNode;
  user: ShellUser;
  asOfDate?: string;
  policyVersion?: string;
}) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const roleLabel = user.readOnly ? "Read-only" : user.role === "admin" ? "Admin" : "Operator";
  const snapshotLabel = `As of ${formatShortDate(asOfDate)} · ${policyVersion}`;

  useEffect(() => setMenuOpen(false), [pathname]);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    const result = await logout();
    if (result.ok) {
      // Drop every tab-stored Ask thread and perform a hard navigation so client state resets cleanly.
      clearAllAskThreads();
      window.location.assign("/login");
      return;
    }
    // Session may still be live — stay put and let the user retry.
    setSignOutError(result.message);
    setSigningOut(false);
  }

  const isActive = (href: string) => (href === "/" ? pathname === "/" || pathname.startsWith("/skus") : pathname.startsWith(href));

  return (
    <div className="flex min-h-screen flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:bg-card focus:px-3 focus:py-2">
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-hairline bg-canvas/95 backdrop-blur-[2px]">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center gap-4 px-4 lg:px-8">
          <Link href="/" className="flex min-w-0 items-center gap-2.5" aria-label="Meridian Home Goods — Morning Cockpit">
            <MeridianMark className="h-7 w-7 shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="font-display block truncate text-[15px] font-semibold text-ink">Meridian Home Goods</span>
              <span className="block truncate text-[11px] text-ink-3">Inventory Intelligence</span>
            </span>
          </Link>
          <span className="tabular-nums hidden whitespace-nowrap rounded-full border border-hairline bg-card px-2.5 py-0.5 text-[11px] text-ink-2 xl:inline-block">
            {snapshotLabel}
          </span>

          <nav aria-label="Primary" className="ml-auto hidden items-center gap-1 md:flex">
            {NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive(item.href) ? "page" : undefined}
                className={cx(
                  "relative px-3 py-4 text-[13px] font-medium transition-colors",
                  isActive(item.href) ? "text-brand after:absolute after:inset-x-3 after:bottom-0 after:h-[2px] after:bg-brand" : "text-ink-2 hover:text-ink",
                )}
              >
                {item.label}
              </Link>
            ))}
          </nav>

          <div className="hidden items-center gap-3 border-l border-hairline pl-4 md:flex">
            <div className="text-right leading-tight">
              <div className="text-[12.5px] font-medium text-ink" title={user.email}>{user.displayName}</div>
              <div className="text-[10.5px] text-ink-3">{roleLabel}</div>
            </div>
            <button type="button" onClick={handleSignOut} disabled={signingOut} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline bg-card px-2.5 text-[12.5px] font-medium text-ink-2 hover:bg-subtle hover:text-ink disabled:opacity-60">
              <LogOut size={14} aria-hidden />
              {signingOut ? "Signing out…" : "Sign out"}
            </button>
          </div>

          <button
            type="button"
            className="ml-auto inline-flex h-9 w-9 items-center justify-center rounded-lg border border-hairline bg-card md:hidden"
            aria-expanded={menuOpen}
            aria-controls="mobile-nav"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            onClick={() => setMenuOpen((v) => !v)}
          >
            {menuOpen ? <X size={16} aria-hidden /> : <Menu size={16} aria-hidden />}
          </button>
        </div>

        {menuOpen ? (
          <div id="mobile-nav" className="border-t border-hairline bg-card px-4 pb-4 pt-2 md:hidden">
            <p className="tabular-nums py-2 text-[11px] text-ink-3">{snapshotLabel}</p>
            <nav aria-label="Primary mobile" className="flex flex-col">
              {NAV.map((item) => (
                <Link key={item.href} href={item.href} aria-current={isActive(item.href) ? "page" : undefined} className={cx("border-b border-hairline py-2.5 text-[14px] font-medium", isActive(item.href) ? "text-brand" : "text-ink")}>
                  {item.label}
                </Link>
              ))}
            </nav>
            <div className="mt-3 flex items-center justify-between">
              <div className="leading-tight">
                <div className="text-[13px] font-medium">{user.displayName}</div>
                <div className="text-[11px] text-ink-3">{user.email} · {roleLabel}</div>
              </div>
              <button type="button" onClick={handleSignOut} disabled={signingOut} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline px-2.5 text-[13px] font-medium">
                <LogOut size={14} aria-hidden /> {signingOut ? "Signing out…" : "Sign out"}
              </button>
            </div>
          </div>
        ) : null}
        {signOutError ? (
          <div role="alert" data-testid="signout-error" className="border-t border-critical/30 bg-critical-soft">
            <div className="mx-auto flex max-w-[1440px] items-center gap-3 px-4 py-2 text-[12.5px] text-critical lg:px-8">
              <span className="min-w-0 flex-1">{signOutError}</span>
              <button type="button" onClick={handleSignOut} disabled={signingOut} className="font-medium underline underline-offset-2 disabled:opacity-60">
                Retry
              </button>
              <button type="button" onClick={() => setSignOutError(null)} aria-label="Dismiss sign-out error" className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-critical/10">
                <X size={14} aria-hidden />
              </button>
            </div>
          </div>
        ) : null}
      </header>
      <main id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-4 pb-12 pt-6 lg:px-8">
        {children}
      </main>
      <GlossaryFooter />
    </div>
  );
}
