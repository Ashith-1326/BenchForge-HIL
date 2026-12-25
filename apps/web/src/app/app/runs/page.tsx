"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useBenches, useFirmware, useRuns, useSuites } from "@/lib/queries";
import { RUN_STATES, runState } from "@/lib/types";
import { duration, fmtDate, shortId } from "@/lib/format";
import { Chip, Drawer, Empty, ErrorBox, Loading, PageHead, Panel, Table, btn, btnAccent, input, label } from "@/components/ui";

export default function RunsPage() {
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

  return (
    <>
      <PageHead title="Runs" sub="Regression executions across the fleet"
        right={<button className={btnAccent} onClick={() => setOpen((o) => !o)}>+ Start run</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <form className="grid gap-3 p-4 sm:grid-cols-3"
            onSubmit={(e: FormEvent) => { e.preventDefault(); start.mutate(); }}>
            <div><label className={label}>Bench</label>
              <select className={input} required value={form.bench_id}
                onChange={(e) => setForm({ ...form, bench_id: e.target.value })}>
                <option value="">Select bench…</option>
                {(benches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name} ({b.status})</option>)}
              </select></div>
            <div><label className={label}>Candidate firmware</label>
              <select className={input} required value={form.firmware_id}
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
            {start.error && <p className="text-sm text-bad sm:col-span-3">{start.error.message}</p>}
            <div className="flex gap-2 sm:col-span-3">
              <button className={btnAccent} disabled={start.isPending}>{start.isPending ? "Queueing…" : "Queue run"}</button>
              <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        </Panel>
      </Drawer>

      <div className="mb-4 flex flex-wrap gap-2">
        <select className={`${input} w-auto`} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by state">
          <option value="">All states</option>
          {RUN_STATES.map((s) => <option key={s} value={s}>{s.replaceAll("_", " ")}</option>)}
        </select>
        <select className={`${input} w-auto`} value={benchId} onChange={(e) => setBenchId(e.target.value)} aria-label="Filter by bench">
          <option value="">All benches</option>
          {(benches.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      </div>

      <Panel>
        {runs.isLoading ? <Loading what="runs" />
          : runs.error ? <ErrorBox error={runs.error} retry={() => void runs.refetch()} />
          : (runs.data ?? []).length === 0 ? <Empty>No runs match. Queue the first one above.</Empty>
          : <Table head={["Run", "State", "Bench", "Firmware", "Suite", "Trigger", "Duration", "Created"]}>
              {(runs.data ?? []).map((r) => (
                <tr key={r.id} className="hover:bg-panel2">
                  <td><Link className="tnum text-accent hover:underline" href={`/app/runs/${r.id}`}>{shortId(r.id)}</Link></td>
                  <td><Chip value={runState(r)} /></td>
                  <td>{name(benches.data, r.bench_id)}</td>
                  <td className="tnum text-dim">{name(firmware.data, r.firmware_id)}</td>
                  <td className="text-dim">{name(suites.data, r.suite_id)}</td>
                  <td className="text-dim">{r.trigger ?? "manual"}</td>
                  <td className="tnum text-dim">{r.created_at && r.finished_at
                    ? duration(new Date(r.finished_at).getTime() - new Date(r.created_at).getTime()) : "—"}</td>
                  <td className="tnum text-dim">{fmtDate(r.created_at)}</td>
                </tr>
              ))}
            </Table>}
      </Panel>
    </>
  );
}
