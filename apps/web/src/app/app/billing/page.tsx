"use client";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { ApiError, get, post } from "@/lib/api";
import { useUsage } from "@/lib/queries";
import type { Subscription } from "@/lib/types";
import { fmtDate } from "@/lib/format";
import { Chip, ErrorBox, Loading, PageHead, PanelHead, btn, btnAccent, rowVariants } from "@/components/ui";

const PLANS = [
  { id: "starter", name: "Starter", price: "$0", blurb: "1 bench · 100 runs/mo · community support" },
  { id: "pro", name: "Pro", price: "$49", blurb: "10 benches · 2,000 runs/mo · fault injection · signed bundles" },
  { id: "enterprise", name: "Enterprise", price: "Custom", blurb: "Unlimited benches · SSO · audit export · SLA" },
];
const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];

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
        right={<button className={`${btn} active:bg-panel2`} disabled={go.isPending}
          onClick={() => go.mutate({ kind: "portal" })}>
          Manage in Stripe portal</button>} />
      {notice && (
        <p role="alert" className="mb-4 border border-warn/60 bg-panel px-4 py-2 text-sm text-ink">{notice}</p>
      )}

      <div className="grid gap-px border border-line bg-line">
        <section className="min-w-0 bg-panel">
          <PanelHead title="Current subscription" />
          {sub.isLoading ? <Loading what="subscription" />
            : sub.error ? <ErrorBox error={sub.error} retry={() => void sub.refetch()} />
            : <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm">
                <span className="font-mono text-lg font-semibold text-ink">{currentPlan}</span>
                <Chip value={String(sub.data?.status ?? "active")} />
                {sub.data?.current_period_end && (
                  <span className="tnum text-dim">renews {fmtDate(sub.data.current_period_end)}</span>
                )}
              </div>}
        </section>

        <section className="min-w-0 bg-panel">
          <PanelHead title="Plans" />
          <ul className="divide-y divide-line/60">
            {PLANS.map((p, i) => {
              const current = p.id === currentPlan;
              return (
                <motion.li key={p.id} initial="hidden" animate="show" variants={rowVariants} custom={i}
                  className={`grid items-center gap-x-6 gap-y-2 px-4 py-3.5 sm:grid-cols-[minmax(0,1fr)_auto_auto] ${
                    current ? "bg-panel2" : "hover:bg-panel2"}`}>
                  <div className="min-w-0">
                    <h3 className="flex flex-wrap items-baseline gap-x-2 font-medium text-ink">
                      {p.name}
                      {current && (
                        <span className="border border-line bg-panel px-1.5 py-px font-mono text-[11px] text-dim">
                          current plan
                        </span>
                      )}
                    </h3>
                    <p className="mt-0.5 text-sm text-dim">{p.blurb}</p>
                  </div>
                  <div className="tnum text-2xl leading-none text-ink">
                    {p.price}
                    {p.price.startsWith("$") && <span className="text-sm text-muted">/mo</span>}
                  </div>
                  <button className={`${current ? btn : btnAccent} justify-center active:opacity-80 sm:min-w-36`}
                    disabled={current || go.isPending}
                    onClick={() => go.mutate({ kind: "checkout", plan: p.id })}>
                    {current ? "Active plan" : `Upgrade to ${p.name}`}
                  </button>
                </motion.li>
              );
            })}
          </ul>
        </section>

        <section className="min-w-0 bg-panel">
          <PanelHead title="Usage this period" />
          {usage.isLoading ? <Loading what="usage" />
            : usage.error ? <ErrorBox error={usage.error} retry={() => void usage.refetch()} />
            : bars.length === 0 ? (
              <pre className="overflow-auto px-4 py-3 font-mono text-xs text-dim">{JSON.stringify(usage.data, null, 2)}</pre>
            ) : (
              <ul className="divide-y divide-line/60">
                {bars.map((b, i) => {
                  const pct = b.limit && b.limit > 0 ? Math.min(100, (b.used / b.limit) * 100) : 0;
                  return (
                    <motion.li key={b.label} initial="hidden" animate="show" variants={rowVariants} custom={i}
                      className="px-4 py-3">
                      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2 text-sm">
                        <span className="capitalize text-ink">{b.label}</span>
                        <span className="tnum text-xs text-dim">
                          {b.used.toLocaleString()}
                          {b.limit != null
                            ? ` / ${b.limit.toLocaleString()} · ${Math.round(pct)}%`
                            : " (unlimited)"}
                        </span>
                      </div>
                      <div className="h-1 bg-panel2" role="progressbar"
                        aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={b.label}>
                        <motion.div
                          className={`h-full origin-left ${b.limit == null ? "bg-muted"
                            : pct > 90 ? "bg-bad" : pct > 70 ? "bg-warn" : "bg-ok"}`}
                          initial={{ scaleX: 0 }}
                          animate={{ scaleX: (b.limit ? pct : 100) / 100 }}
                          transition={{ duration: 0.6, ease: EASE }} />
                      </div>
                    </motion.li>
                  );
                })}
              </ul>
            )}
        </section>
      </div>
    </>
  );
}
