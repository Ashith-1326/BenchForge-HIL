"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { post } from "@/lib/api";
import { useAuth } from "@/lib/auth-store";
import type { AuthResponse } from "@/lib/types";
import { btnAccent, input, label } from "./ui";
import { ThemeToggle } from "./Providers";
import { SignalRibbon } from "./SignalRibbon";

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
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden p-4">
      <div className="absolute inset-x-0 top-1/2 h-56 -translate-y-1/2 opacity-60"><SignalRibbon /></div>
      <div className="relative w-full max-w-sm">
        <div className="mb-6 flex items-start justify-between">
          <div>
            <div className="font-mono text-lg font-semibold tracking-tight">
              Bench<span className="text-accent">Forge</span> <span className="text-dim">HIL</span>
            </div>
            <p className="mt-1 text-sm text-dim">
              {mode === "login" ? "Sign in to the fleet console." : "Create your org and first bench fleet."}
            </p>
          </div>
          <ThemeToggle />
        </div>
        <form onSubmit={submit} className="space-y-3 border border-line bg-panel/90 p-5 backdrop-blur-md">
          {mode === "register" && (<>
            <div><label className={label} htmlFor="name">Your name</label>
              <input id="name" className={input} required value={form.name} onChange={set("name")} autoComplete="name" /></div>
            <div><label className={label} htmlFor="org">Organization</label>
              <input id="org" className={input} required value={form.org_name} onChange={set("org_name")} placeholder="Acme Embedded" /></div>
          </>)}
          <div><label className={label} htmlFor="email">Email</label>
            <input id="email" type="email" className={input} required value={form.email} onChange={set("email")} autoComplete="email" /></div>
          <div><label className={label} htmlFor="pw">Password</label>
            <input id="pw" type="password" className={input} required minLength={8} value={form.password}
              onChange={set("password")} autoComplete={mode === "login" ? "current-password" : "new-password"} /></div>
          {mode === "login" && (
            <div><label className={label} htmlFor="slug">Org slug <span className="normal-case">(if you belong to several)</span></label>
              <input id="slug" className={input} value={form.org_slug} onChange={set("org_slug")} placeholder="optional" /></div>
          )}
          {error && <p className="border border-bad/60 px-3 py-2 text-sm text-bad">{error}</p>}
          <button className={`${btnAccent} w-full justify-center py-2`} disabled={busy}>
            {busy ? "Working…" : mode === "login" ? "Sign in" : "Create account"}
          </button>
        </form>
        <p className="mt-4 text-center text-sm text-dim">
          {mode === "login"
            ? <>No account? <Link className="text-accent hover:underline" href="/register">Register</Link></>
            : <>Already registered? <Link className="text-accent hover:underline" href="/login">Sign in</Link></>}
        </p>
      </div>
    </main>
  );
}
