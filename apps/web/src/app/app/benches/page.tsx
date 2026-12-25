"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useBenches, useProjects } from "@/lib/queries";
import { ago, shortId } from "@/lib/format";
import { Chip, Drawer, Empty, ErrorBox, Loading, PageHead, Panel, Table, btn, btnAccent, input, label } from "@/components/ui";

export default function BenchesPage() {
  const benches = useBenches(10_000);
  const projects = useProjects();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", project_id: "", adapter_type: "virtual", location: "" });
  const create = useMutation({
    mutationFn: () => post("/benches", {
      name: form.name, adapter_type: form.adapter_type,
      ...(form.project_id ? { project_id: form.project_id } : {}),
      ...(form.location ? { location: form.location } : {}),
      capabilities: {},
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["benches"] }); setOpen(false); },
  });
  const projectName = (id?: string | null) => projects.data?.find((p) => p.id === id)?.name ?? "—";

  return (
    <>
      <PageHead title="Benches" sub="Hardware-in-the-loop stations registered to this org"
        right={<button className={btnAccent} onClick={() => setOpen((o) => !o)}>+ New bench</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <form className="grid gap-3 p-4 sm:grid-cols-4" onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
            <div><label className={label}>Name</label>
              <input className={input} required value={form.name} placeholder="bench-07"
                onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div><label className={label}>Project</label>
              <select className={input} value={form.project_id} onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
                <option value="">— none —</option>
                {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></div>
            <div><label className={label}>Adapter</label>
              <select className={input} value={form.adapter_type} onChange={(e) => setForm({ ...form, adapter_type: e.target.value })}>
                <option value="virtual">virtual</option><option value="serial">serial</option>
              </select></div>
            <div><label className={label}>Location</label>
              <input className={input} value={form.location} placeholder="Lab 3 / rack B"
                onChange={(e) => setForm({ ...form, location: e.target.value })} /></div>
            {create.error && <p className="text-sm text-bad sm:col-span-4">{create.error.message}</p>}
            <div className="flex gap-2 sm:col-span-4">
              <button className={btnAccent} disabled={create.isPending}>{create.isPending ? "Creating…" : "Create bench"}</button>
              <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        </Panel>
      </Drawer>
      <Panel>
        {benches.isLoading ? <Loading what="benches" />
          : benches.error ? <ErrorBox error={benches.error} retry={() => void benches.refetch()} />
          : (benches.data ?? []).length === 0 ? <Empty>No benches registered yet.</Empty>
          : <Table head={["Bench", "Status", "Project", "Adapter", "Location", "Heartbeat", "Active FW"]}>
              {(benches.data ?? []).map((b) => (
                <tr key={b.id} className="hover:bg-panel2">
                  <td><Link href={`/app/benches/${b.id}`} className="font-medium text-accent hover:underline">{b.name}</Link>
                    <span className="tnum ml-2 text-xs text-dim">{shortId(b.id)}</span></td>
                  <td><Chip value={b.status} /></td>
                  <td className="text-dim">{projectName(b.project_id)}</td>
                  <td className="font-mono text-xs">{b.adapter_type ?? "—"}</td>
                  <td className="text-dim">{b.location ?? "—"}</td>
                  <td className="tnum text-dim">{ago(b.last_heartbeat_at)}</td>
                  <td className="tnum text-dim">{shortId(b.active_firmware_id)}</td>
                </tr>
              ))}
            </Table>}
      </Panel>
    </>
  );
}
