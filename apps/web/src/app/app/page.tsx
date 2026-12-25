"use client";
import Link from "next/link";
import { useEffect, useMemo, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { useAudit, useBenches, useFirmware, useProjects, useRuns, useUsage } from "@/lib/queries";
import { runState } from "@/lib/types";
import { ago, duration, fmtDate, shortId } from "@/lib/format";
import { AnimatedNumber, Chip, Empty, ErrorBox, Loading, PageHead, PanelHead, Table, rowVariants } from "@/components/ui";
import { useAmbient } from "@/lib/ambient-store";

const TERMINAL = ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"];
const ROLLED_BACK = ["QUARANTINED", "ROLLBACK_FAILED", "FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"];
const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];

const DOT: Record<string, string> = {
  online: "bg-ok", busy: "bg-warn", quarantined: "bg-bad", offline: "bg-muted",
};
const linkCls = "text-xs text-dim underline decoration-line underline-offset-4 hover:text-ink hover:decoration-ink active:text-muted";

function Kpi({ k, v, hint, i }: { k: string; v: ReactNode; hint: string; i: number }) {
  return (
    <motion.div initial="hidden" animate="show" variants={rowVariants} custom={i}
      className="flex items-baseline justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-xs text-dim">{k}</div>
        <div className="mt-0.5 truncate text-xs text-muted">{hint}</div>
      </div>
      <div className="tnum shrink-0 text-xl leading-none font-medium text-ink">{v}</div>
    </motion.div>
  );
}

export default function Overview() {
  const router = useRouter();
  const benches = useBenches(10_000);
  const runs = useRuns("", 10_000);
  const usage = useUsage();
  const audit = useAudit("");
  const projects = useProjects();
  const firmware = useFirmware();

  const stats = useMemo(() => {
    const rs = runs.data ?? [];
    const terminal = rs.filter((r) => TERMINAL.includes(runState(r)));
    const passed = rs.filter((r) => runState(r) === "PASSED").length;
    // MTTR proxy: mean wall time of runs that faulted and completed rollback/quarantine
    const rollbackRuns = rs.filter((r) => ["QUARANTINED", "ROLLBACK_FAILED"].includes(runState(r))
      && r.created_at && r.finished_at);
    const mttr = rollbackRuns.length
      ? rollbackRuns.reduce((a, r) => a + (new Date(r.finished_at!).getTime() - new Date(r.created_at!).getTime()), 0) / rollbackRuns.length
      : null;
    return {
      passRate: terminal.length ? Math.round((passed / terminal.length) * 100) : null,
      mttr, rollbacks: rs.filter((r) => ROLLED_BACK.includes(runState(r))),
    };
  }, [runs.data]);

  const setHealth = useAmbient((s) => s.setHealth);
  useEffect(() => {
    const bs0 = benches.data ?? []; const rs0 = runs.data ?? [];
    const rolling = rs0.some((r) => ["ROLLBACK_INITIATED", "FAULT_DETECTED", "VERIFYING_KNOWN_GOOD"].includes(runState(r)));
    const warn = bs0.some((b) => b.status === "quarantined");
    setHealth(rolling ? "rollback" : warn ? "warning" : "nominal");
    return () => setHealth("nominal");
  }, [benches.data, runs.data, setHealth]);

  if (benches.isLoading || runs.isLoading) return <Loading what="fleet" />;
  if (benches.error) return <ErrorBox error={benches.error} retry={() => void benches.refetch()} />;
  const bs = benches.data ?? [];
  const online = bs.filter((b) => b.status === "online" || b.status === "busy").length;
  const quarantined = bs.filter((b) => b.status === "quarantined").length;
  const usageRuns = usage.data && typeof usage.data.runs_used === "number" ? usage.data.runs_used : null;
  const usageLimit = usage.data && typeof usage.data.runs_limit === "number" && usage.data.runs_limit > 0
    ? usage.data.runs_limit : null;
  const burnPct = usageRuns != null && usageLimit != null
    ? Math.min(100, (usageRuns / usageLimit) * 100) : null;
  const benchName = (id: string) => bs.find((b) => b.id === id)?.name ?? shortId(id);
  const fwLabel = (id?: string | null) => {
    if (!id) return "—";
    const hit = firmware.data?.find((f) => f.id === id);
    return hit ? `v${hit.version}` : shortId(id);
  };

  return (
    <>
      <PageHead title="Fleet overview"
        sub={`${projects.data?.length ?? 0} project(s) · live status refreshes every 10s`} />
      <div className="grid items-start gap-px border border-line bg-line lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Left: dominant fleet table, recent activity below */}
        <div className="min-w-0 bg-panel">
          <PanelHead title="Benches"
            right={<Link href="/app/benches" className={linkCls}>Manage →</Link>} />
          {bs.length === 0
            ? <Empty>No benches yet. Register an agent from{" "}
                <Link className="font-medium text-ink underline decoration-line underline-offset-4 hover:decoration-ink" href="/app/integrations">Integrations</Link>{" "}
                or add one under Benches.</Empty>
            : <Table head={["Bench", "Status", "Adapter", "Location", "Heartbeat", "Firmware"]}>
                {bs.map((b, i) => (
                  <motion.tr key={b.id} initial="hidden" animate="show" variants={rowVariants} custom={i}
                    className="cursor-pointer hover:bg-panel2 active:bg-panel2"
                    onClick={() => router.push(`/app/benches/${b.id}`)}>
                    <td>
                      <Link href={`/app/benches/${b.id}`}
                        className="font-medium text-ink hover:underline hover:underline-offset-4 active:text-dim">
                        {b.name}
                      </Link>
                      <span className="tnum ml-2 text-xs text-muted">{shortId(b.id)}</span>
                      {b.status === "quarantined" && b.quarantine_reason && (
                        <div className="mt-0.5 max-w-64 truncate text-xs text-bad" title={b.quarantine_reason}>
                          {b.quarantine_reason}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className="inline-flex items-center gap-2 whitespace-nowrap">
                        <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT[b.status] ?? "bg-muted"}`} />
                        <span className="text-dim">{b.status}</span>
                      </span>
                    </td>
                    <td className="font-mono text-xs text-dim">{b.adapter_type ?? "—"}</td>
                    <td className="text-dim">{b.location ?? "—"}</td>
                    <td className="tnum whitespace-nowrap text-dim">{ago(b.last_heartbeat_at)}</td>
                    <td className="tnum whitespace-nowrap text-dim">{fwLabel(b.active_firmware_id)}</td>
                  </motion.tr>
                ))}
              </Table>}

          <div className="border-t border-line">
            <PanelHead title="Recent activity"
              right={<Link href="/app/audit" className={linkCls}>Audit log →</Link>} />
            {audit.isLoading ? <Empty>Loading…</Empty>
              : audit.error ? <ErrorBox error={audit.error} />
              : (audit.data ?? []).length === 0 ? <Empty>No audit events yet.</Empty>
              : <Table head={["Action", "Actor", "When"]}>
                  {(audit.data ?? []).slice(0, 8).map((a, i) => (
                    <motion.tr key={a.id} initial="hidden" animate="show" variants={rowVariants} custom={i}
                      className="hover:bg-panel2">
                      <td className="font-mono text-xs text-ink">{a.action}</td>
                      <td className="font-mono text-xs text-dim">{a.actor ?? shortId(a.actor_id)}</td>
                      <td className="tnum whitespace-nowrap text-dim">{ago(a.created_at)}</td>
                    </motion.tr>
                  ))}
                </Table>}
          </div>
        </div>

        {/* Right rail: KPI stack, incidents, usage burn */}
        <div className="min-w-0 bg-panel">
          <PanelHead title="Fleet health" />
          <div className="divide-y divide-line">
            <Kpi i={0} k="Benches online"
              v={<><AnimatedNumber value={online} /><span className="text-muted">/{bs.length}</span></>}
              hint={quarantined ? `${quarantined} quarantined` : "none quarantined"} />
            <Kpi i={1} k="Pass rate"
              v={stats.passRate == null ? "—"
                : <AnimatedNumber value={stats.passRate} format={(n) => `${Math.round(n)}%`} />}
              hint="of terminal runs" />
            <Kpi i={2} k="MTTR (rollback)"
              v={stats.mttr == null ? "—"
                : <AnimatedNumber value={stats.mttr} format={(n) => duration(n)} />}
              hint="fault → known-good/quarantine" />
            <Kpi i={3} k="Rollbacks"
              v={<AnimatedNumber value={stats.rollbacks.length} />}
              hint="runs that faulted" />
          </div>

          <div className="border-t border-line">
            <PanelHead title="Recent rollbacks"
              right={<Link href="/app/runs" className={linkCls}>All runs →</Link>} />
            {runs.error ? <ErrorBox error={runs.error} />
              : stats.rollbacks.length === 0 ? <Empty>No faulted runs. Clean fleet.</Empty>
              : <ul className="divide-y divide-line/60">
                  {stats.rollbacks.slice(0, 8).map((r, i) => (
                    <motion.li key={r.id} initial="hidden" animate="show" variants={rowVariants} custom={i}>
                      <Link href={`/app/runs/${r.id}`}
                        className="block px-4 py-2.5 hover:bg-panel2 active:bg-panel2">
                        <span className="flex items-center justify-between gap-2">
                          <span className="tnum text-xs font-medium text-ink">{shortId(r.id)}</span>
                          <Chip value={runState(r)} />
                        </span>
                        <span className="mt-1 flex items-center justify-between gap-2 text-xs text-dim">
                          <span className="truncate">{benchName(r.bench_id)}</span>
                          <span className="tnum shrink-0 text-muted">{fmtDate(r.created_at)}</span>
                        </span>
                      </Link>
                    </motion.li>
                  ))}
                </ul>}
          </div>

          <div className="border-t border-line">
            <PanelHead title="Runs usage"
              right={<Link href="/app/billing" className={linkCls}>Billing →</Link>} />
            <div className="px-4 py-3">
              {usage.error
                ? <p className="text-xs text-muted">Usage unavailable.{" "}
                    <span className="tnum text-dim">{runs.data?.length ?? 0}</span> runs loaded.</p>
                : <>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="tnum text-xl leading-none font-medium text-ink">
                        <AnimatedNumber value={usageRuns ?? runs.data?.length ?? 0} />
                        {usageLimit != null && (
                          <span className="text-sm text-muted"> / {usageLimit.toLocaleString()}</span>
                        )}
                      </span>
                      {burnPct != null && (
                        <span className="tnum text-xs text-dim">{Math.round(burnPct)}% of limit</span>
                      )}
                    </div>
                    {burnPct != null ? (
                      <div className="mt-2.5 h-1 bg-panel2" role="progressbar"
                        aria-valuenow={Math.round(burnPct)} aria-valuemin={0} aria-valuemax={100}
                        aria-label="Runs usage against plan limit">
                        <motion.div
                          className={`h-full origin-left ${burnPct > 90 ? "bg-bad" : burnPct > 70 ? "bg-warn" : "bg-ok"}`}
                          initial={{ scaleX: 0 }} animate={{ scaleX: burnPct / 100 }}
                          transition={{ duration: 0.6, ease: EASE }} />
                      </div>
                    ) : (
                      <p className="mt-1 text-xs text-muted">this period</p>
                    )}
                  </>}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
