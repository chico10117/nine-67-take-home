"use client";

import { useState, type FormEvent } from "react";
import { Loader2, Lock } from "lucide-react";
import { login } from "@/lib/data-source";
import { cx } from "./ui";

type FieldErrors = Partial<Record<"email" | "password", string>>;

/** Client-side mirror of `sanitizeNextPath`: single-slash relative paths only, never `//`, `/\\` or external URLs. */
function isSafeRelativePath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\") && !path.startsWith("/login") && !/[\r\n\0]/.test(path);
}

function safeNext(raw: string | undefined): string {
  if (!raw || !isSafeRelativePath(raw)) return "/";
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return "/";
    // Re-validate the *serialized* destination: dot-segment normalisation (e.g. `/a/..//evil.com`)
    // can turn a safe-looking input into a protocol-relative URL.
    const dest = `${url.pathname}${url.search}`;
    return isSafeRelativePath(dest) ? dest : "/";
  } catch {
    return "/";
  }
}

export function LoginForm({ nextPath = "/" }: { nextPath?: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setFormError(null);
    const local: FieldErrors = {};
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) local.email = "Enter a valid email address";
    if (password.length === 0) local.password = "Enter your password";
    setFieldErrors(local);
    if (local.email || local.password) return;

    setSubmitting(true);
    try {
      const result = await login({ email: email.trim(), password });
      if (result.ok) {
        // Hard navigation so every Server Component re-reads the fresh session cookie.
        window.location.assign(safeNext(nextPath));
        return;
      }
      setFieldErrors(result.fieldErrors ?? {});
      setFormError(result.message);
    } catch {
      setFormError("Sign-in is temporarily unavailable. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  const field = "mt-1 block h-10 w-full rounded-[3px] border bg-card px-3 text-[14px] text-ink placeholder:text-ink-3 focus:border-brand focus:outline-none focus-visible:outline-2 focus-visible:outline-brand";

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4" aria-describedby={formError ? "login-error" : undefined}>
      <div role="alert" id="login-error" aria-live="assertive" className={cx(formError ? "rounded-[3px] border border-critical/30 bg-critical-soft px-3 py-2 text-[13px] text-critical" : "sr-only")}>
        {formError ?? ""}
      </div>

      <div>
        <label htmlFor="email" className="text-[12.5px] font-medium text-ink-2">Work email</label>
        <input
          id="email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={160}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={fieldErrors.email ? true : undefined}
          aria-describedby={fieldErrors.email ? "email-error" : undefined}
          className={cx(field, fieldErrors.email ? "border-critical" : "border-hairline")}
        />
        {fieldErrors.email ? <p id="email-error" className="mt-1 text-[12px] text-critical">{fieldErrors.email}</p> : null}
      </div>

      <div>
        <label htmlFor="password" className="text-[12.5px] font-medium text-ink-2">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          maxLength={200}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={fieldErrors.password ? true : undefined}
          aria-describedby={fieldErrors.password ? "password-error" : undefined}
          className={cx(field, fieldErrors.password ? "border-critical" : "border-hairline")}
        />
        {fieldErrors.password ? <p id="password-error" className="mt-1 text-[12px] text-critical">{fieldErrors.password}</p> : null}
      </div>

      <button type="submit" disabled={submitting} className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-[3px] bg-brand text-[14px] font-medium text-white hover:bg-[#122b4a] disabled:cursor-wait disabled:opacity-75">
        {submitting ? <Loader2 size={16} aria-hidden className="animate-spin" /> : <Lock size={14} aria-hidden />}
        {submitting ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
