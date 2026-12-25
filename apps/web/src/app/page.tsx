"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-store";

export default function Home() {
  const router = useRouter();
  const { hydrated, accessToken } = useAuth();
  useEffect(() => {
    if (hydrated) router.replace(accessToken ? "/app" : "/login");
  }, [hydrated, accessToken, router]);
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <div className="frost pop rounded-2xl border border-line bg-panel px-5 py-4 text-center">
        <div className="font-mono text-sm font-semibold tracking-tight text-ink">
          <span className="bf-accent-cycle-text">BenchForge</span> <span className="font-normal text-muted">HIL</span>
        </div>
        <p className="mt-1 text-xs text-dim">Redirecting…</p>
      </div>
    </main>
  );
}
