"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import { get, post } from "@/lib/api";
import { useFirmware, useRuns } from "@/lib/queries";
import { useBenchTelemetry, useTelemetryStore } from "@/lib/useBenchTelemetry";
import { runState, type Bench, type Fault, type TelemetryFrame } from "@/lib/types";
import { ago, fmtDate, shortId } from "@/lib/format";
import { Chip, CopyBtn, Empty, ErrorBox, I, Icon, PageHead, Panel, PanelHead, Table, btn, btnAccent } from "@/components/ui";
import { OscilloscopeCanvas } from "@/components/OscilloscopeCanvas";
import { QuarantineDrawer } from "@/components/QuarantineDrawer";
import { RollbackPipeline } from "@/components/RollbackPipeline";
import { useAmbient } from "@/lib/ambient-store";

const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];

const FAULTS: { id: Fault; label: string; hint: string }[] = [
  { id: "brownout", label: "Brownout", hint: "Rail sag" },
  { id: "bus_off", label: "Bus off", hint: "CAN disconnect" },
  { id: "latency_spike", label: "Latency spike", hint: "Loop stall" },
  { id: "sensor_stuck", label: "Sensor stuck", hint: "Frozen reading" },
  { id: "none", label: "Clear fault", hint: "Back to nominal" },
];

/** Latest frame at 4 Hz — the page must not re-render on every telemetry frame. */
function useThrottledLatest(): TelemetryFrame | null {
  const [latest, setLatest] = useState<TelemetryFrame | null>(() => useTelemetryStore.getState().latest);
  useEffect(() => {
    const t = setInterval(() => {
      const next = useTelemetryStore.getState().latest;
      setLatest((prev) => (prev?.ts === next?.ts ? prev : next));
    }, 250);
    return () => clearInterval(t);
  }, []);
  return latest;
}

function BenchLoading() {
  return (
    <div aria-busy="true">
      <PageHead title="Bench" sub="Loading bench…" />
      <div className="grid gap-px border border-line bg-line lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="bg-panel">
          <div className="border-b border-line px-4 py-2.5 font-mono text-xs text-dim">Live telemetry</div>
          <div className="flex h-72 items-center px-4 font-mono text-xs text-muted lg:h-80">
            Waiting for bench record…
          </div>
          <div className="border-t border-line px-4 py-3 font-mono text-xs text-muted">Current run —</div>
        </div>
        <div className="bg-panel">
          {["Bench identity", "Latest frame", "Firmware slots (A/B)", "Fault injection"].map((s) => (
            <div key={s} className="border-b border-line px-4 py-3 last:border-b-0">
              <div className="font-mono text-xs text-dim">{s}</div>
              <div className="mt-2 space-y-1.5" aria-hidden>
                <div className="h-px bg-line" />
                <div className="h-px w-2/3 bg-line" />
                <div className="h-px w-1/2 bg-line" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function BenchConsole({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const bench = useQuery({
    queryKey: ["bench", id], queryFn: () => get<Bench>(`/benches/${id}`), refetchInterval: 10_000,
  });
  const firmware = useFirmware();
  const runs = useRuns(`?bench_id=${encodeURIComponent(id)}`, 10_000);
  const { status: wsStatus, attempt } = useBenchTelemetry(id);
  const latest = useThrottledLatest();
  const benchState = useTelemetryStore((s) => s.benchState);
  const setHealth = useAmbient((s) => s.setHealth);
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<"console" | "runs">("console");

  const b = bench.data;
  const currentRun = (runs.data ?? []).find((r) =>
    !["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"].includes(runState(r)));
  const runStateNow = currentRun ? runState(currentRun) : null;

  useEffect(() => {
    setHealth(
      runStateNow && ["ROLLBACK_INITIATED", "FAULT_DETECTED", "VERIFYING_KNOWN_GOOD"].includes(runStateNow)
        ? "rollback" : b?.status === "quarantined" ? "warning" : "nominal");
    return () => setHealth("nominal");
  }, [runStateNow, b?.status, setHealth]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["bench", id] });
    void qc.invalidateQueries({ queryKey: ["benches"] });
  };
  const inject = useMutation({
    mutationFn: (fault: Fault) => post(`/benches/${id}/fault-injection`, { fault }),
    onSuccess: (_d, fault) => setNotice(fault === "none" ? "Fault cleared." : `Injected ${fault} — watch the trace.`),
    onError: (e) => setNotice(e.message),
  });

  if (bench.isLoading) return <BenchLoading />;
  if (bench.error || !b) {
    return <ErrorBox error={bench.error ?? "Bench not found"} retry={() => void bench.refetch()} />;
  }

  const fwById = (fid?: string | null) => firmware.data?.find((f) => f.id === fid);
  const activeFw = fwById(b.active_firmware_id);
  const goodFw = fwById(b.last_known_good_firmware_id);
  const slotFw = (slot: "A" | "B") =>
    (firmware.data ?? []).filter((f) => f.slot === slot)
      .sort((x, y) => String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")))[0];

  const readouts: { label: string; value: string; hint: string; tone: string }[] = [
    {
      label: "Loop latency", hint: "p99 ≤ 30 ms",
      value: latest ? `${latest.loop_latency_ms.toFixed(2)} ms` : "—",
      tone: latest && latest.loop_latency_ms > 30 ? "text-bad" : "text-ink",
    },
    {
      label: "Rail voltage", hint: "> 11 V",
      value: latest ? `${latest.voltage_v.toFixed(2)} V` : "—",
      tone: latest && latest.voltage_v < 11 ? "text-warn" : "text-ink",
    },
    {
      label: "Temperature", hint: "≤ 85 °C",
      value: latest ? `${latest.temp_c.toFixed(1)} °C` : "—",
      tone: latest && latest.temp_c > 85 ? "text-bad" : latest && latest.temp_c > 70 ? "text-warn" : "text-ink",
    },
    {
      label: "Current", hint: "rail draw",
      value: latest ? `${latest.current_a.toFixed(2)} A` : "—", tone: "text-ink",
    },
    {
      label: "Bus error rate", hint: "≤ 0.02",
      value: latest ? latest.bus_error_rate.toFixed(4) : "—",
      tone: latest && latest.bus_error_rate > 0.02 ? "text-bad" : "text-ink",
    },
    {
      label: "Watchdog age", hint: "≤ 500 ms",
      value: latest ? `${Math.round(latest.watchdog_age_ms)} ms` : "—",
      tone: latest && latest.watchdog_age_ms > 500 ? "text-warn" : "text-ink",
    },
  ];

  const identity: { label: string; value: React.ReactNode }[] = [
    { label: "Status", value: <Chip value={b.status} /> },
    { label: "Adapter", value: b.adapter_type ?? "—" },
    { label: "Location", value: b.location ?? "—" },
    { label: "Heartbeat", value: `${ago(b.last_heartbeat_at)}${b.last_heartbeat_at ? ` · ${fmtDate(b.last_heartbeat_at)}` : ""}` },
    ...(benchState ? [{ label: "Agent state", value: benchState }] : []),
    ...(b.project_id ? [{ label: "Project", value: shortId(b.project_id) }] : []),
  ];

  return (
    <>
      <PageHead title={b.name}
        sub={`${b.adapter_type ?? "adapter —"} · ${b.location ?? "no location"} · heartbeat ${ago(b.last_heartbeat_at)}`}
        right={
          <div className="flex flex-wrap items-center gap-2">
            <span className={`tnum inline-flex items-center gap-1.5 border px-2 py-1 font-mono text-xs ${wsStatus === "live" ? "border-ok/50 text-ok" : "border-warn/50 text-warn"}`}>
              <span className="relative flex h-1.5 w-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {wsStatus === "live" && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-60" />}
              </span>
              {wsStatus === "live" ? "Stream live" : wsStatus === "reconnecting" ? `Reconnecting (#${attempt})` : `Stream ${wsStatus}`}
            </span>
            <Chip value={b.status} />
            <Link href="/app/runs" className={`${btnAccent} active:translate-y-px`}>
              <Icon d={I.run} size={13} /> Start run
            </Link>
          </div>
        } />

      <AnimatePresence>
        {b.status === "quarantined" && (
          <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
            transition={{ duration: 0.3, ease: EASE }}
            className="mb-4 flex flex-wrap items-center gap-3 border border-bad/60 bg-panel px-4 py-3">
            <span className="text-bad"><Icon d={I.warn} size={18} /></span>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-bad">Bench quarantined</div>
              <div className="truncate text-sm text-dim">{b.quarantine_reason ?? "Rollback verification failed or fault persisted."}</div>
            </div>
            <button type="button" className={`${btnAccent} active:translate-y-px`}
              onClick={() => setReleaseOpen(true)}>
              Release quarantine
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {notice && (
        <p className="mb-4 flex items-center gap-3 border border-line bg-panel px-4 py-2 text-sm" role="status">
          <span className="min-w-0 flex-1">{notice}</span>
          <button type="button" aria-label="Dismiss notice"
            className="shrink-0 text-dim transition-colors hover:text-ink active:translate-y-px"
            onClick={() => setNotice(null)}>
            <Icon d={I.x} size={13} />
          </button>
        </p>
      )}

      {/* Tab strip: console vs. this bench's runs (real sections only). */}
      <div className="flex items-stretch border border-b-0 border-line bg-panel" role="tablist" aria-label="Bench sections">
        {([
          { id: "console", label: "Console", meta: currentRun ? runState(currentRun).replaceAll("_", " ").toLowerCase() : null },
          { id: "runs", label: "Runs", meta: runs.data ? String(runs.data.length) : null },
        ] as const).map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`relative px-4 py-2 text-sm transition-colors active:translate-y-px ${
              tab === t.id ? "font-medium text-ink" : "text-dim hover:text-ink"}`}>
            {t.label}
            {t.meta && <span className="tnum ml-2 font-mono text-[11px] text-muted">{t.meta}</span>}
            {tab === t.id && (
              <motion.span layoutId="bench-tab" aria-hidden
                className="absolute inset-x-0 bottom-0 h-px bg-accent"
                transition={{ duration: 0.3, ease: EASE }} />
            )}
          </button>
        ))}
        <span className="tnum ml-auto hidden items-center px-4 font-mono text-[11px] text-muted sm:flex">
          bench {shortId(b.id)}
        </span>
      </div>

      {/* Console: scope dominant left, identity/slots/faults in the right rail.
          Kept mounted while the runs tab shows so scope state survives. */}
      <div className={tab === "console" ? "" : "hidden"}>
        <div className="grid gap-px border border-line bg-line lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
          <div className="min-w-0 bg-panel">
            <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
              <h2 className="text-xs font-medium text-dim">Live telemetry</h2>
              <span className="tnum font-mono text-[11px] text-muted">
                {latest
                  ? `frame ${new Date(latest.ts * 1000).toLocaleTimeString(undefined, { hour12: false })}`
                  : "no frames yet"}
                {latest?.fault && <span className="ml-2 text-bad">fault: {latest.fault}</span>}
              </span>
            </div>
            <OscilloscopeCanvas />
            <div className="border-t border-line">
              <div className="flex items-center justify-between px-4 pt-2.5">
                <h2 className="text-xs font-medium text-dim">Current run</h2>
                {currentRun && (
                  <Link className="text-xs text-accent hover:underline active:translate-y-px"
                    href={`/app/runs/${currentRun.id}`}>
                    Open inspector →
                  </Link>
                )}
              </div>
              <div className="px-4 py-3">
                {currentRun
                  ? <RollbackPipeline run={currentRun} />
                  : (
                    <p className="text-sm text-dim">
                      No run in flight.{" "}
                      <Link className="text-accent hover:underline" href="/app/runs">Start one from Runs</Link>.
                    </p>
                  )}
              </div>
            </div>
          </div>

          <div className="min-w-0 bg-panel">
            {/* Identity */}
            <section className="border-b border-line">
              <h2 className="px-4 pt-2.5 text-xs font-medium text-dim">Bench identity</h2>
              <dl className="px-4 py-2">
                {identity.map((row) => (
                  <div key={row.label} className="flex items-baseline justify-between gap-3 border-b border-line/60 py-1.5 last:border-b-0">
                    <dt className="shrink-0 text-xs text-muted">{row.label}</dt>
                    <dd className="tnum min-w-0 truncate text-right font-mono text-xs text-ink">{row.value}</dd>
                  </div>
                ))}
                <div className="flex items-center justify-between gap-3 py-1.5">
                  <dt className="shrink-0 text-xs text-muted">Bench id</dt>
                  <dd className="flex min-w-0 items-center gap-2">
                    <span className="tnum truncate font-mono text-xs text-dim" title={b.id}>{b.id}</span>
                    <CopyBtn text={b.id} />
                  </dd>
                </div>
              </dl>
            </section>

            {/* Latest-frame readouts */}
            <section className="border-b border-line">
              <h2 className="px-4 pt-2.5 text-xs font-medium text-dim">Latest frame</h2>
              <div className="grid grid-cols-2 gap-px bg-line mt-2 border-t border-line">
                {readouts.map((r) => (
                  <div key={r.label} className="bg-panel px-4 py-2">
                    <div className="text-[11px] text-muted">{r.label}</div>
                    <div className={`tnum font-mono text-base leading-tight ${r.tone}`}>{r.value}</div>
                    <div className="tnum font-mono text-[10px] text-muted">{r.hint}</div>
                  </div>
                ))}
              </div>
            </section>

            {/* Firmware slots */}
            <section className="border-b border-line">
              <h2 className="px-4 pt-2.5 text-xs font-medium text-dim">Firmware slots (A/B)</h2>
              <div className="mt-2 grid grid-cols-2 gap-px border-t border-line bg-line">
                {(["A", "B"] as const).map((slot) => {
                  const fw = slotFw(slot);
                  const isActive = Boolean(fw && b.active_firmware_id === fw.id);
                  const isGood = Boolean(fw && b.last_known_good_firmware_id === fw.id);
                  return (
                    <div key={slot} className="relative bg-panel px-4 py-3">
                      {isActive && (
                        <motion.span layoutId="slot-active" aria-hidden
                          className="pointer-events-none absolute inset-0 border border-accent"
                          transition={{ duration: 0.35, ease: EASE }} />
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-base font-semibold">Slot {slot}</span>
                        {isActive && <span className="tnum font-mono text-[11px] font-medium text-accent">Active</span>}
                        {!isActive && isGood && <span className="tnum font-mono text-[11px] font-medium text-ok">Known-good</span>}
                      </div>
                      {fw ? (
                        <>
                          <div className="tnum mt-1 font-mono text-sm">v{fw.version}</div>
                          <div className="tnum truncate font-mono text-[11px] text-muted" title={fw.sha256 ?? ""}>
                            sha {fw.sha256?.slice(0, 16) ?? "—"}…
                          </div>
                        </>
                      ) : <div className="mt-1 text-sm text-dim">Empty</div>}
                    </div>
                  );
                })}
              </div>
              <p className="tnum px-4 py-2 font-mono text-[11px] text-muted">
                active: {activeFw ? `v${activeFw.version} (slot ${activeFw.slot})` : shortId(b.active_firmware_id)}
                {" · "}last known-good: {goodFw ? `v${goodFw.version} (slot ${goodFw.slot})` : shortId(b.last_known_good_firmware_id)}
              </p>
            </section>

            {/* Fault injection */}
            <section>
              <h2 className="px-4 pt-2.5 text-xs font-medium text-dim">Fault injection</h2>
              <div className="mt-2 border-t border-line">
                {FAULTS.map((f) => {
                  const pending = inject.isPending && inject.variables === f.id;
                  const active = f.id !== "none" && latest?.fault === f.id;
                  return (
                    <button key={f.id} type="button" disabled={inject.isPending}
                      onClick={() => inject.mutate(f.id)}
                      className={`flex w-full items-center gap-2 border-b border-line/60 px-4 py-2 text-left transition-colors last:border-b-0 hover:bg-panel2 active:translate-y-px disabled:pointer-events-none disabled:opacity-40 ${active ? "bg-panel2" : ""}`}>
                      <span className={f.id === "none" ? "text-ok" : "text-bad"}>
                        <Icon d={I.bolt} size={13} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium leading-tight">
                          {pending ? (f.id === "none" ? "Clearing…" : "Injecting…") : f.label}
                        </span>
                        <span className="block text-xs leading-tight text-muted">{f.hint}</span>
                      </span>
                      {active && <span className="tnum font-mono text-[11px] font-medium text-bad">Active</span>}
                    </button>
                  );
                })}
              </div>
              <p className="px-4 py-2 text-xs text-muted">
                Published to the agent over the bench command channel; the effect appears on the trace within a frame or two.
              </p>
            </section>
          </div>
        </div>
      </div>

      {/* Runs for this bench */}
      {tab === "runs" && (
        <Panel>
          <PanelHead title="Recent runs on this bench"
            right={(
              <Link href="/app/runs" className={`${btn} active:translate-y-px`}>
                <Icon d={I.run} size={13} /> Start run
              </Link>
            )} />
          {runs.isLoading ? <Empty>Loading runs…</Empty>
            : runs.error ? (
              <div className="px-4 py-4">
                <ErrorBox error={runs.error} retry={() => void runs.refetch()} />
              </div>
            )
            : (runs.data ?? []).length === 0 ? <Empty>No runs yet on this bench.</Empty>
            : (
              <Table head={["Run", "State", "Trigger", "Started"]}>
                {(runs.data ?? []).slice(0, 10).map((r) => (
                  <tr key={r.id} className="transition-colors hover:bg-panel2">
                    <td>
                      <Link className="tnum font-mono text-accent hover:underline active:translate-y-px"
                        href={`/app/runs/${r.id}`}>
                        {shortId(r.id)}
                      </Link>
                    </td>
                    <td><Chip value={runState(r)} /></td>
                    <td className="text-dim">{r.trigger ?? "manual"}</td>
                    <td className="tnum font-mono text-dim">{fmtDate(r.created_at)}</td>
                  </tr>
                ))}
              </Table>
            )}
        </Panel>
      )}

      <QuarantineDrawer
        open={releaseOpen}
        benchId={b.id}
        benchName={b.name}
        quarantineReason={b.quarantine_reason}
        onClose={() => setReleaseOpen(false)}
        onReleased={() => {
          setReleaseOpen(false);
          setNotice("Quarantine released.");
          invalidate();
        }} />
    </>
  );
}
