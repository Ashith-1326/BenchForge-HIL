"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { post } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import type { AuthResponse } from "@/lib/types";
import { btnAccent, input, label } from "./ui";
import { ThemeToggle } from "./Providers";

const monoLabel = `${label} font-mono`;
const monoInput = `${input} font-mono`;

export function AuthForm({ mode }: { mode: "login" | "register" }) {
  const router = useRouter();
  const setSession = useAuth((s) => s.setSession);
  const [form, setForm] = useState({ email: "", password: "", name: "", org_name: "", org_slug: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const body = mode === "register"
        ? { email: form.email, password: form.password, name: form.name, org_name: form.org_name }
        : { email: form.email, password: form.password, ...(form.org_slug ? { org_slug: form.org_slug } : {}) };
      const res = await post<AuthResponse>(`/auth/${mode}`, body);
      setSession(res);
      router.replace("/app");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally { setBusy(false); }
  }
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <motion.div className="w-full max-w-sm"
        initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}>
        <div className="mb-5 flex items-start justify-between gap-3">
          <div>
            <div className="font-mono text-lg font-semibold tracking-tight text-ink">
              <span className="bf-accent-cycle-text">BenchForge</span> <span className="text-sm font-normal text-muted">HIL</span>
            </div>
            <p className="mt-1 text-sm text-dim">
              {mode === "login" ? "Sign in to the fleet console." : "Create your org and first bench fleet."}
            </p>
          </div>
          <ThemeToggle />
        </div>
        <div className="frost pop rounded-2xl border border-line bg-panel">
          <div className="flex items-center justify-between border-b border-line px-5 py-2.5">
            <span className="font-mono text-xs text-dim">
              {mode === "login" ? "Sign in" : "Register"}
            </span>
            <span className="tnum text-xs text-muted">benchforge</span>
          </div>
          <form onSubmit={submit} className="space-y-4 px-5 py-5">
            {mode === "register" && (<>
              <div><label className={monoLabel} htmlFor="name">Your name</label>
                <input id="name" className={input} required value={form.name} onChange={set("name")} autoComplete="name" /></div>
              <div><label className={monoLabel} htmlFor="org">Organization</label>
                <input id="org" className={input} required value={form.org_name} onChange={set("org_name")} placeholder="Acme Embedded" /></div>
            </>)}
            <div><label className={monoLabel} htmlFor="email">Email</label>
              <input id="email" type="email" className={monoInput} required value={form.email}
                onChange={set("email")} autoComplete="email" placeholder="you@company.com" /></div>
            <div><label className={monoLabel} htmlFor="pw">Password</label>
              <input id="pw" type="password" className={monoInput} required minLength={8} value={form.password}
                onChange={set("password")} autoComplete={mode === "login" ? "current-password" : "new-password"} /></div>
            {mode === "login" && (
              <div><label className={monoLabel} htmlFor="slug">Org slug <span className="text-muted">(if you belong to several)</span></label>
                <input id="slug" className={monoInput} value={form.org_slug} onChange={set("org_slug")} placeholder="optional" /></div>
            )}
            {error && (
              <p role="alert" className="border border-bad/60 bg-bg px-3 py-2 text-sm text-bad">{error}</p>
            )}
            <button className={`${btnAccent} w-full justify-center py-2 active:opacity-80`} disabled={busy}>
              {busy
                ? mode === "login" ? "Signing in…" : "Creating account…"
                : mode === "login" ? "Sign in" : "Create account"}
            </button>
          </form>
        </div>
        <p className="mt-4 text-center text-sm text-dim">
          {mode === "login"
            ? <>No account? <Link className="font-medium text-ink underline decoration-line underline-offset-4 hover:decoration-ink active:text-dim" href="/register">Register</Link></>
            : <>Already registered? <Link className="font-medium text-ink underline decoration-line underline-offset-4 hover:decoration-ink active:text-dim" href="/login">Sign in</Link></>}
        </p>
      </motion.div>
    </main>
  );
}
