"use client";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useBenches, useProjects } from "@/lib/queries";
import { ago, shortId } from "@/lib/format";
import { Chip, Drawer, Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

export default function BenchesPage() {
  const router = useRouter();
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
  const rows = benches.data ?? [];

  return (
    <>
      <PageHead title="Benches" sub="Hardware-in-the-loop stations registered to this org"
        right={<button className={`${btnAccent} active:opacity-80`} onClick={() => setOpen((o) => !o)}>+ New bench</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <PanelHead title="New bench" />
          <form className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4" onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
            <div><label className={label}>Name</label>
              <input className={`${input} font-mono`} required value={form.name} placeholder="bench-07"
                onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div><label className={label}>Project</label>
              <select className={input} value={form.project_id} onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
                <option value="">— none —</option>
                {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></div>
            <div><label className={label}>Adapter</label>
              <select className={`${input} font-mono`} value={form.adapter_type} onChange={(e) => setForm({ ...form, adapter_type: e.target.value })}>
                <option value="virtual">virtual</option><option value="serial">serial</option>
              </select></div>
            <div><label className={label}>Location</label>
              <input className={input} value={form.location} placeholder="Lab 3 / rack B"
                onChange={(e) => setForm({ ...form, location: e.target.value })} /></div>
            {create.error && <p role="alert" className="text-sm text-bad sm:col-span-2 lg:col-span-4">{create.error.message}</p>}
            <div className="flex gap-2 sm:col-span-2 lg:col-span-4">
              <button className={`${btnAccent} active:opacity-80`} disabled={create.isPending}>{create.isPending ? "Creating…" : "Create bench"}</button>
              <button type="button" className={`${btn} active:bg-panel2`} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        </Panel>
      </Drawer>
      <Panel>
        <PanelHead title="Registered benches"
          right={<span className="tnum text-xs text-muted">{rows.length} total</span>} />
        {benches.isLoading ? <Loading what="benches" />
          : benches.error ? <ErrorBox error={benches.error} retry={() => void benches.refetch()} />
          : rows.length === 0 ? <Empty>No benches registered yet.</Empty>
          : <Table head={["Bench", "Status", "Project", "Adapter", "Location", "Heartbeat", "Active FW"]}>
              {rows.map((b, i) => (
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
                  <td><Chip value={b.status} /></td>
                  <td className="text-dim">{projectName(b.project_id)}</td>
                  <td className="font-mono text-xs text-dim">{b.adapter_type ?? "—"}</td>
                  <td className="text-dim">{b.location ?? "—"}</td>
                  <td className="tnum whitespace-nowrap text-dim">{ago(b.last_heartbeat_at)}</td>
                  <td className="tnum whitespace-nowrap text-dim">{shortId(b.active_firmware_id)}</td>
                </motion.tr>
              ))}
            </Table>}
      </Panel>
    </>
  );
}
