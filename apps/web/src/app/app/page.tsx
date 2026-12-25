"use client";
import Link from "next/link";
import { useEffect, useMemo } from "react";
import { motion } from "framer-motion";
import { useAudit, useBenches, useProjects, useRuns, useUsage } from "@/lib/queries";
import { runState } from "@/lib/types";
import { ago, duration, fmtDate, shortId } from "@/lib/format";
import { AnimatedNumber, Chip, Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, Stat, Table, rowVariants } from "@/components/ui";
import { SignalRibbon } from "@/components/SignalRibbon";
import { useAmbient } from "@/lib/ambient-store";

const TERMINAL = ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"];
const ROLLED_BACK = ["QUARANTINED", "ROLLBACK_FAILED", "FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"];

export default function Overview() {
  const benches = useBenches(10_000);
  const runs = useRuns("", 10_000);
  const usage = useUsage();
  const audit = useAudit("");
  const projects = useProjects();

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
  const benchName = (id: string) => bs.find((b) => b.id === id)?.name ?? shortId(id);

  return (
    <>
      <PageHead title="Fleet overview"
        sub={`${projects.data?.length ?? 0} project(s) · live status refreshes every 10s`} />
      <div className="relative mb-5">
        <div className="absolute inset-0 overflow-hidden opacity-50"><SignalRibbon /></div>
        <motion.div className="relative grid grid-cols-2 gap-3 lg:grid-cols-5"
          initial="hidden" whileInView="show" viewport={{ once: true }}
          variants={{ hidden: {}, show: { transition: { staggerChildren: 0.03 } } }}>
          {[
            <Stat key="b" k="Benches online" v={<><AnimatedNumber value={online} />/{bs.length}</>} hint={quarantined ? `${quarantined} quarantined` : "none quarantined"} />,
            <Stat key="p" k="Pass rate" v={stats.passRate == null ? "—" : <AnimatedNumber value={stats.passRate} format={(n) => `${Math.round(n)}%`} />} hint="of terminal runs" />,
            <Stat key="m" k="MTTR (rollback)" v={stats.mttr == null ? "—" : <AnimatedNumber value={stats.mttr} format={(n) => duration(n)} />} hint="fault → known-good/quarantine" />,
            <Stat key="r" k="Rollbacks" v={<AnimatedNumber value={stats.rollbacks.length} />} hint="runs that faulted" />,
            <Stat key="u" k="Runs (usage)" v={<AnimatedNumber value={usageRuns ?? runs.data?.length ?? 0} />} hint={usage.error ? "usage unavailable" : "this period"} />,
          ].map((card, i) => (
            <motion.div key={i} variants={{ hidden: { opacity: 0, y: 8 }, show: { opacity: 1, y: 0, transition: { duration: 0.25, ease: [0.22, 1, 0.36, 1] } } }}>
              {card}
            </motion.div>
          ))}
        </motion.div>
      </div>

      <Panel className="mb-5">
        <PanelHead title="Benches" right={<Link href="/app/benches" className="text-xs text-accent hover:underline">Manage →</Link>} />
        {bs.length === 0
          ? <Empty>No benches yet. Register an agent from <Link className="text-accent" href="/app/integrations">Integrations</Link> or add one under Benches.</Empty>
          : <motion.div className="grid gap-px bg-line sm:grid-cols-2 lg:grid-cols-3"
              initial="hidden" whileInView="show" viewport={{ once: true }}
              variants={{ hidden: {}, show: { transition: { staggerChildren: 0.03 } } }}>
              {bs.map((b) => (
                <motion.div key={b.id} className="bg-panel"
                  variants={{ hidden: { opacity: 0, y: 6 }, show: { opacity: 1, y: 0, transition: { duration: 0.22 } } }}>
                <Link href={`/app/benches/${b.id}`} className="block px-4 py-3 hover:bg-panel2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{b.name}</span><Chip value={b.status} />
                  </div>
                  <div className="tnum mt-1.5 text-xs text-dim">
                    {b.adapter_type ?? "adapter —"} · {b.location ?? "no location"} · heartbeat {ago(b.last_heartbeat_at)}
                  </div>
                  {b.status === "quarantined" && b.quarantine_reason && (
                    <div className="mt-1 truncate text-xs text-bad">{b.quarantine_reason}</div>
                  )}
                </Link>
                </motion.div>
              ))}
            </motion.div>}
      </Panel>

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHead title="Recent rollbacks" />
          {runs.error ? <ErrorBox error={runs.error} />
            : stats.rollbacks.length === 0 ? <Empty>No faulted runs. Clean fleet.</Empty>
            : <Table head={["Run", "Bench", "State", "When"]}>
                {stats.rollbacks.slice(0, 8).map((r) => (
                  <motion.tr key={r.id} variants={rowVariants}>
                    <td><Link className="tnum text-accent hover:underline" href={`/app/runs/${r.id}`}>{shortId(r.id)}</Link></td>
                    <td>{benchName(r.bench_id)}</td>
                    <td><Chip value={runState(r)} /></td>
                    <td className="tnum text-dim">{fmtDate(r.created_at)}</td>
                  </motion.tr>
                ))}
              </Table>}
        </Panel>
        <Panel>
          <PanelHead title="Recent activity" right={<Link href="/app/audit" className="text-xs text-accent hover:underline">Audit log →</Link>} />
          {audit.isLoading ? <Empty>Loading…</Empty>
            : audit.error ? <ErrorBox error={audit.error} />
            : (audit.data ?? []).length === 0 ? <Empty>No audit events yet.</Empty>
            : <Table head={["Action", "Actor", "When"]}>
                {(audit.data ?? []).slice(0, 8).map((a) => (
                  <motion.tr key={a.id} variants={rowVariants}>
                    <td className="font-mono text-xs">{a.action}</td>
                    <td className="text-dim">{a.actor ?? shortId(a.actor_id)}</td>
                    <td className="tnum text-dim">{ago(a.created_at)}</td>
                  </motion.tr>
                ))}
              </Table>}
        </Panel>
      </div>
    </>
  );
}
