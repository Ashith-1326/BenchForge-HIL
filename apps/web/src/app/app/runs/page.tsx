"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useBenches, useFirmware, useRuns, useSuites } from "@/lib/queries";
import { RUN_STATES, runState } from "@/lib/types";
import { duration, fmtDate, shortId } from "@/lib/format";
import { Chip, Drawer, Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

export default function RunsPage() {
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [benchId, setBenchId] = useState("");
  const qs = new URLSearchParams({
    ...(status ? { status } : {}), ...(benchId ? { bench_id: benchId } : {}),
  }).toString();
  const runs = useRuns(qs ? `?${qs}` : "", 10_000);
  const benches = useBenches();
  const firmware = useFirmware();
  const suites = useSuites();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ bench_id: "", firmware_id: "", suite_id: "" });
  const start = useMutation({
    mutationFn: () => post("/runs", { ...form, trigger: "manual" },
      { "Idempotency-Key": crypto.randomUUID() }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["runs"] }); setOpen(false); },
  });
  const name = (list: { id: string; name?: string; version?: string }[] | undefined, id?: string | null) => {
    const hit = list?.find((x) => x.id === id);
    return hit ? (hit.name ?? `v${hit.version}`) : shortId(id);
  };
  const rows = runs.data ?? [];
  const filtered = Boolean(status || benchId);

  return (
    <>
      <PageHead title="Runs" sub="Regression executions across the fleet"
        right={<button className={`${btnAccent} active:opacity-80`} onClick={() => setOpen((o) => !o)}>+ Start run</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <PanelHead title="Start run" />
          <form className="grid gap-3 p-4 sm:grid-cols-3"
            onSubmit={(e: FormEvent) => { e.preventDefault(); start.mutate(); }}>
            <div><label className={label}>Bench</label>
              <select className={input} required value={form.bench_id}
                onChange={(e) => setForm({ ...form, bench_id: e.target.value })}>
                <option value="">Select bench…</option>
                {(benches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name} ({b.status})</option>)}
              </select></div>
            <div><label className={label}>Candidate firmware</label>
              <select className={`${input} tnum`} required value={form.firmware_id}
                onChange={(e) => setForm({ ...form, firmware_id: e.target.value })}>
                <option value="">Select firmware…</option>
                {(firmware.data ?? []).map((f) => <option key={f.id} value={f.id}>v{f.version} · slot {f.slot}</option>)}
              </select></div>
            <div><label className={label}>Suite</label>
              <select className={input} required value={form.suite_id}
                onChange={(e) => setForm({ ...form, suite_id: e.target.value })}>
                <option value="">Select suite…</option>
                {(suites.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></div>
            {start.error && <p role="alert" className="text-sm text-bad sm:col-span-3">{start.error.message}</p>}
            <div className="flex gap-2 sm:col-span-3">
              <button className={`${btnAccent} active:opacity-80`} disabled={start.isPending}>{start.isPending ? "Queueing…" : "Queue run"}</button>
              <button type="button" className={`${btn} active:bg-panel2`} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        </Panel>
      </Drawer>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <select className={`${input} w-auto font-mono text-xs`} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by state">
          <option value="">All states</option>
          {RUN_STATES.map((s) => <option key={s} value={s}>{s.replaceAll("_", " ")}</option>)}
        </select>
        <select className={`${input} w-auto`} value={benchId} onChange={(e) => setBenchId(e.target.value)} aria-label="Filter by bench">
          <option value="">All benches</option>
          {(benches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        {filtered && (
          <button className={`${btn} active:bg-panel2`}
            onClick={() => { setStatus(""); setBenchId(""); }}>
            Clear filters
          </button>
        )}
        <span className="tnum ml-auto text-xs text-muted">
          {runs.isLoading ? "loading…" : `${rows.length} run${rows.length === 1 ? "" : "s"}`}
        </span>
      </div>

      <Panel>
        <PanelHead title={filtered ? "Filtered runs" : "All runs"} />
        {runs.isLoading ? <Loading what="runs" />
          : runs.error ? <ErrorBox error={runs.error} retry={() => void runs.refetch()} />
          : rows.length === 0 ? <Empty>No runs match. Queue the first one above.</Empty>
          : <Table head={["Run", "State", "Bench", "Firmware", "Suite", "Trigger", "Duration", "Created"]}>
              {rows.map((r, i) => (
                <motion.tr key={r.id} initial="hidden" animate="show" variants={rowVariants}
                  custom={Math.min(i, 14)}
                  className="cursor-pointer hover:bg-panel2 active:bg-panel2"
                  onClick={() => router.push(`/app/runs/${r.id}`)}>
                  <td>
                    <Link className="tnum font-medium text-ink hover:underline hover:underline-offset-4 active:text-dim"
                      href={`/app/runs/${r.id}`}>{shortId(r.id)}</Link>
                  </td>
                  <td><Chip value={runState(r)} /></td>
                  <td className="whitespace-nowrap">{name(benches.data, r.bench_id)}</td>
                  <td className="tnum whitespace-nowrap text-dim">{name(firmware.data, r.firmware_id)}</td>
                  <td className="text-dim">{name(suites.data, r.suite_id)}</td>
                  <td className="font-mono text-xs text-dim">{r.trigger ?? "manual"}</td>
                  <td className="tnum whitespace-nowrap text-dim">{r.created_at && r.finished_at
                    ? duration(new Date(r.finished_at).getTime() - new Date(r.created_at).getTime()) : "—"}</td>
                  <td className="tnum whitespace-nowrap text-dim">{fmtDate(r.created_at)}</td>
                </motion.tr>
              ))}
            </Table>}
      </Panel>
    </>
  );
}
