"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import { get, post } from "@/lib/api";
import { useFirmware, useRuns } from "@/lib/queries";
import { useBenchTelemetry, useTelemetryStore } from "@/lib/useBenchTelemetry";
import { runState, type Bench, type Fault } from "@/lib/types";
import { ago, fmtDate, shortId } from "@/lib/format";
import { Chip, Empty, ErrorBox, I, Icon, Loading, Modal, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label } from "@/components/ui";
import { TraceCanvas } from "@/components/TraceCanvas";
import { StateStepper } from "@/components/Stepper";
import { useAmbient } from "@/lib/ambient-store";

const FAULTS: { id: Fault; label: string; hint: string }[] = [
  { id: "brownout", label: "Brownout", hint: "rail sag" },
  { id: "bus_off", label: "Bus off", hint: "CAN disconnect" },
  { id: "latency_spike", label: "Latency spike", hint: "loop stall" },
  { id: "sensor_stuck", label: "Sensor stuck", hint: "frozen reading" },
  { id: "none", label: "Clear fault", hint: "nominal" },
];

export default function BenchConsole({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const bench = useQuery({
    queryKey: ["bench", id], queryFn: () => get<Bench>(`/benches/${id}`), refetchInterval: 10_000,
  });
  const firmware = useFirmware();
  const runs = useRuns(`?bench_id=${encodeURIComponent(id)}`, 10_000);
  const { status: wsStatus, attempt } = useBenchTelemetry(id);
  const latest = useTelemetryStore((s) => s.latest);
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["bench", id] });
    void qc.invalidateQueries({ queryKey: ["benches"] });
  };
  const inject = useMutation({
    mutationFn: (fault: Fault) => post(`/benches/${id}/fault-injection`, { fault }),
    onSuccess: (_d, fault) => setNotice(fault === "none" ? "Fault cleared." : `Injected ${fault} — watch the trace.`),
    onError: (e) => setNotice(e.message),
  });
  const release = useMutation({
    mutationFn: () => post(`/benches/${id}/quarantine-release`, { reason }),
    onSuccess: () => { setReleaseOpen(false); setReason(""); setNotice("Quarantine released."); invalidate(); },
  });

  if (bench.isLoading) return <Loading what="bench" />;
  if (bench.error || !bench.data) return <ErrorBox error={bench.error ?? "Bench not found"} retry={() => void bench.refetch()} />;
  const b = bench.data;
  const fwById = (fid?: string | null) => firmware.data?.find((f) => f.id === fid);
  const activeFw = fwById(b.active_firmware_id);
  const goodFw = fwById(b.last_known_good_firmware_id);
  const slotFw = (slot: "A" | "B") =>
    (firmware.data ?? []).filter((f) => f.slot === slot)
      .sort((x, y) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")))[0];
  const currentRun = (runs.data ?? []).find((r) =>
    !["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"].includes(runState(r)));
  const setHealth = useAmbient((s) => s.setHealth);
  const runStateNow = currentRun ? runState(currentRun) : null;
  useEffect(() => {
    setHealth(
      runStateNow && ["ROLLBACK_INITIATED", "FAULT_DETECTED", "VERIFYING_KNOWN_GOOD"].includes(runStateNow)
        ? "rollback" : b.status === "quarantined" ? "warning" : "nominal");
    return () => setHealth("nominal");
  }, [runStateNow, b.status, setHealth]);

  return (
    <>
      <PageHead title={b.name}
        sub={`${b.adapter_type ?? "adapter —"} · ${b.location ?? "no location"} · heartbeat ${ago(b.last_heartbeat_at)}`}
        right={
          <div className="flex items-center gap-2">
            <span className={`tnum inline-flex items-center gap-1.5 border px-2 py-1 text-xs ${wsStatus === "live" ? "border-ok/50 text-ok" : "border-warn/50 text-warn"}`}>
              <span className="relative flex h-1.5 w-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {wsStatus === "live" && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-60" />}
              </span>
              {wsStatus === "live" ? "Stream live" : wsStatus === "reconnecting" ? `Reconnecting (#${attempt})` : `Stream ${wsStatus}`}
            </span>
            <Chip value={b.status} />
          </div>
        } />

      <AnimatePresence>
        {b.status === "quarantined" && (
          <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
            className="mb-5 flex flex-wrap items-center gap-3 border border-bad/60 bg-panel px-4 py-3">
            <span className="text-bad"><Icon d={I.warn} size={18} /></span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-bad">Bench quarantined</div>
              <div className="truncate text-sm text-dim">{b.quarantine_reason ?? "Rollback verification failed or fault persisted."}</div>
            </div>
            <button className={btnAccent} onClick={() => setReleaseOpen(true)}>Release quarantine</button>
          </motion.div>
        )}
      </AnimatePresence>
      {notice && <p className="mb-4 border border-line bg-panel px-4 py-2 text-sm">{notice}</p>}

      <Panel className="mb-5">
        <PanelHead title="Live telemetry"
          right={<span className="tnum text-xs text-dim">
            {latest ? `frame ${new Date(latest.ts * 1000).toLocaleTimeString(undefined, { hour12: false })}` : "no frames yet"}
          </span>} />
        <TraceCanvas />
      </Panel>

      <div className="mb-5 grid gap-5 lg:grid-cols-2">
        <Panel>
          <PanelHead title="Fault injection" />
          <div className="grid grid-cols-2 gap-px bg-line sm:grid-cols-3">
            {FAULTS.map((f) => (
              <button key={f.id} disabled={inject.isPending} onClick={() => inject.mutate(f.id)}
                className="bg-panel px-3 py-3 text-left hover:bg-panel2 disabled:opacity-40">
                <span className={`flex items-center gap-1.5 text-sm font-medium ${f.id === "none" ? "text-ok" : "text-bad"}`}>
                  <Icon d={I.bolt} size={13} />{f.label}
                </span>
                <span className="mt-0.5 block text-xs text-dim">{f.hint}</span>
              </button>
            ))}
          </div>
          <p className="px-4 py-2 text-xs text-dim">Published to the agent over the bench command channel; effect appears on the trace within a frame or two.</p>
        </Panel>

        <Panel>
          <PanelHead title="Firmware slots (A/B)" />
          <div className="grid grid-cols-2 gap-px bg-line">
            {(["A", "B"] as const).map((slot) => {
              const fw = slotFw(slot);
              const isActive = fw && b.active_firmware_id === fw.id;
              const isGood = fw && b.last_known_good_firmware_id === fw.id;
              return (
                <div key={slot} className="relative bg-panel px-4 py-3">
                  {isActive && <motion.span layoutId="slot-active" aria-hidden
                    className="pointer-events-none absolute inset-0 border border-accent"
                    transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-lg font-semibold">Slot {slot}</span>
                    {isActive && <span className="tnum text-xs font-semibold text-accent">Active</span>}
                    {!isActive && isGood && <span className="tnum text-xs font-semibold text-ok">Known-good</span>}
                  </div>
                  {fw ? <>
                    <div className="tnum mt-1 text-sm">v{fw.version}</div>
                    <div className="tnum truncate text-xs text-dim" title={fw.sha256 ?? ""}>sha {fw.sha256?.slice(0, 16) ?? "—"}…</div>
                  </> : <div className="mt-1 text-sm text-dim">empty</div>}
                </div>
              );
            })}
          </div>
          <div className="tnum px-4 py-2 text-xs text-dim">
            active: {activeFw ? `v${activeFw.version} (slot ${activeFw.slot})` : shortId(b.active_firmware_id)}
            {" · "}last known-good: {goodFw ? `v${goodFw.version} (slot ${goodFw.slot})` : shortId(b.last_known_good_firmware_id)}
          </div>
        </Panel>
      </div>

      <Panel className="mb-5">
        <PanelHead title="Current run state"
          right={currentRun && <Link className="text-xs text-accent hover:underline" href={`/app/runs/${currentRun.id}`}>Open inspector →</Link>} />
        <div className="px-4 py-4">
          {currentRun
            ? <StateStepper current={runState(currentRun)} />
            : <p className="text-sm text-dim">No run in flight. Start one from <Link className="text-accent" href="/app/runs">Runs</Link>.</p>}
        </div>
      </Panel>

      <Panel>
        <PanelHead title="Recent runs on this bench" />
        {runs.isLoading ? <Empty>Loading…</Empty>
          : (runs.data ?? []).length === 0 ? <Empty>No runs yet.</Empty>
          : <Table head={["Run", "State", "Trigger", "Started"]}>
              {(runs.data ?? []).slice(0, 10).map((r) => (
                <tr key={r.id} className="hover:bg-panel2">
                  <td><Link className="tnum text-accent hover:underline" href={`/app/runs/${r.id}`}>{shortId(r.id)}</Link></td>
                  <td><Chip value={runState(r)} /></td>
                  <td className="text-dim">{r.trigger ?? "manual"}</td>
                  <td className="tnum text-dim">{fmtDate(r.created_at)}</td>
                </tr>
              ))}
            </Table>}
      </Panel>

      <AnimatePresence>
      {releaseOpen && (
        <Modal title="Release quarantine" onClose={() => setReleaseOpen(false)}>
          <p className="mb-3 text-sm text-dim">
            Maintainer role or above required. The reason is written to the audit log.
          </p>
          <label className={label} htmlFor="reason">Reason (required)</label>
          <textarea id="reason" className={input} rows={3} value={reason} autoFocus
            placeholder="e.g. Replaced CAN transceiver, bench passes loopback"
            onChange={(e) => setReason(e.target.value)} />
          {release.error && <p className="mt-2 text-sm text-bad">{release.error.message}</p>}
          <div className="mt-4 flex justify-end gap-2">
            <button className={btn} onClick={() => setReleaseOpen(false)}>Cancel</button>
            <button className={btnAccent} disabled={reason.trim().length < 3 || release.isPending}
              onClick={() => release.mutate()}>
              {release.isPending ? "Releasing…" : "Release bench"}
            </button>
          </div>
        </Modal>
      )}
      </AnimatePresence>
    </>
  );
}
