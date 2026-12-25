"use client";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { ApiError, get, post } from "@/lib/api";
import { useUsage } from "@/lib/queries";
import type { Subscription } from "@/lib/types";
import { fmtDate } from "@/lib/format";
import { Chip, ErrorBox, Loading, PageHead, Panel, PanelHead, btn, btnAccent } from "@/components/ui";

const PLANS = [
  { id: "starter", name: "Starter", price: "$0", blurb: "1 bench · 100 runs/mo · community support" },
  { id: "pro", name: "Pro", price: "$49", blurb: "10 benches · 2,000 runs/mo · fault injection · signed bundles" },
  { id: "enterprise", name: "Enterprise", price: "Custom", blurb: "Unlimited benches · SSO · audit export · SLA" },
];

interface UsageBar { label: string; used: number; limit: number | null }
function usageBars(u: Record<string, unknown> | undefined): UsageBar[] {
  if (!u) return [];
  const bars: UsageBar[] = [];
  const pairs: [string, string, string][] = [
    ["Runs", "runs_used", "runs_limit"], ["Benches", "benches_used", "benches_limit"],
    ["Telemetry frames", "telemetry_frames_used", "telemetry_frames_limit"],
    ["Bundle downloads", "bundles_used", "bundles_limit"],
    ["API calls", "api_calls_used", "api_calls_limit"],
  ];
  for (const [label, usedK, limitK] of pairs) {
    if (typeof u[usedK] === "number")
      bars.push({ label, used: u[usedK] as number, limit: typeof u[limitK] === "number" ? (u[limitK] as number) : null });
  }
  if (bars.length === 0) {
    // Generic fallback: any numeric *_used with optional *_limit sibling
    for (const [k, v] of Object.entries(u)) {
      if (k.endsWith("_used") && typeof v === "number") {
        const base = k.slice(0, -5);
        const limit = u[`${base}_limit`];
        bars.push({ label: base.replaceAll("_", " "), used: v, limit: typeof limit === "number" ? limit : null });
      }
    }
  }
  return bars;
}

export default function BillingPage() {
  const sub = useQuery({ queryKey: ["subscription"], queryFn: () => get<Subscription>("/billing/subscription") });
  const usage = useUsage();
  const [notice, setNotice] = useState<string | null>(null);

  const go = useMutation({
    mutationFn: async (action: { kind: "checkout"; plan: string } | { kind: "portal" }) => {
      const res = action.kind === "checkout"
        ? await post<{ url: string }>("/billing/checkout", { plan: action.plan })
        : await post<{ url: string }>("/billing/portal");
      if (res?.url) window.location.href = res.url;
      else setNotice("Billing provider did not return a redirect URL.");
    },
    onError: (e) => setNotice(
      e instanceof ApiError && e.status === 503
        ? "Billing is not configured on this deployment (Stripe keys unset). Plans shown for reference; usage limits still apply."
        : e.message),
  });
  const currentPlan = String(sub.data?.plan ?? "starter").toLowerCase();
  const bars = usageBars(usage.data);

  return (
    <>
      <PageHead title="Billing" sub="Plan, usage and payment management (owner role)"
        right={<button className={btn} disabled={go.isPending} onClick={() => go.mutate({ kind: "portal" })}>
          Manage in Stripe portal</button>} />
      {notice && <p className="mb-4 border border-warn/60 bg-panel px-4 py-2 text-sm">{notice}</p>}

      <Panel className="mb-5">
        <PanelHead title="Current subscription" />
        {sub.isLoading ? <Loading what="subscription" />
          : sub.error ? <ErrorBox error={sub.error} retry={() => void sub.refetch()} />
          : <div className="flex flex-wrap items-center gap-4 px-4 py-3 text-sm">
              <span className="font-mono text-lg font-semibold">{currentPlan}</span>
              <Chip value={String(sub.data?.status ?? "active")} />
              {sub.data?.current_period_end && (
                <span className="tnum text-dim">renews {fmtDate(sub.data.current_period_end)}</span>
              )}
            </div>}
      </Panel>

      <div className="mb-5 grid gap-px border border-line bg-line md:grid-cols-3">
        {PLANS.map((p) => {
          const current = p.id === currentPlan;
          return (
            <div key={p.id} className={`bg-panel px-5 py-4 ${current ? "shadow-[inset_0_0_0_1px_var(--accent)]" : ""}`}>
              <div className="flex items-baseline justify-between">
                <h3 className="font-semibold">{p.name}</h3>
                {current && <span className="tnum text-xs font-semibold text-accent">Current</span>}
              </div>
              <div className="tnum mt-2 text-3xl">{p.price}<span className="text-sm text-dim">/mo</span></div>
              <p className="mt-2 min-h-10 text-sm text-dim">{p.blurb}</p>
              <button className={`${current ? btn : btnAccent} mt-3 w-full justify-center`}
                disabled={current || go.isPending}
                onClick={() => go.mutate({ kind: "checkout", plan: p.id })}>
                {current ? "Active plan" : `Upgrade to ${p.name}`}
              </button>
            </div>
          );
        })}
      </div>

      <Panel>
        <PanelHead title="Usage this period" />
        {usage.isLoading ? <Loading what="usage" />
          : usage.error ? <ErrorBox error={usage.error} retry={() => void usage.refetch()} />
          : bars.length === 0 ? (
            <pre className="overflow-auto px-4 py-3 font-mono text-xs">{JSON.stringify(usage.data, null, 2)}</pre>
          ) : (
            <div className="space-y-4 px-4 py-4">
              {bars.map((b) => {
                const pct = b.limit && b.limit > 0 ? Math.min(100, (b.used / b.limit) * 100) : 0;
                return (
                  <div key={b.label}>
                    <div className="mb-1 flex justify-between text-sm">
                      <span className="capitalize">{b.label}</span>
                      <span className="tnum text-dim">
                        {b.used.toLocaleString()}{b.limit != null ? ` / ${b.limit.toLocaleString()}` : " (unlimited)"}
                      </span>
                    </div>
                    <div className="h-2 border border-line bg-bg" role="progressbar"
                      aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={b.label}>
                      <motion.div className={`h-full origin-left ${pct > 90 ? "bg-bad" : pct > 70 ? "bg-warn" : "bg-accent"}`}
                        initial={{ scaleX: 0 }} animate={{ scaleX: (b.limit ? pct : 100) / 100 }}
                        transition={{ type: "spring", stiffness: 90, damping: 20 }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
      </Panel>
    </>
  );
}
