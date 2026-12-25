"use client";
import { useState, type FormEvent } from "react";
import { motion } from "framer-motion";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useBenches, useFirmware, useProjects } from "@/lib/queries";
import { fmtDate, shortId } from "@/lib/format";
import { CopyBtn, Drawer, Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

export default function FirmwarePage() {
  const firmware = useFirmware();
  const projects = useProjects();
  const benches = useBenches();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ version: "", slot: "B", project_id: "", artifact_uri: "", sha256: "", notes: "" });
  const create = useMutation({
    mutationFn: () => post("/firmware", {
      version: form.version, slot: form.slot,
      ...(form.project_id ? { project_id: form.project_id } : {}),
      ...(form.artifact_uri ? { artifact_uri: form.artifact_uri } : {}),
      ...(form.sha256 ? { sha256: form.sha256 } : {}),
      ...(form.notes ? { notes: form.notes } : {}),
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["firmware"] }); setOpen(false); },
  });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const projectName = (id?: string | null) => projects.data?.find((p) => p.id === id)?.name ?? "—";
  const benchUse = (fid: string) => {
    const active = (benches.data ?? []).filter((b) => b.active_firmware_id === fid).map((b) => b.name);
    const good = (benches.data ?? []).filter((b) => b.last_known_good_firmware_id === fid).map((b) => b.name);
    return { active, good };
  };
  const rows = firmware.data ?? [];

  return (
    <>
      <PageHead title="Firmware" sub="A/B slot artifacts — candidate vs last known-good"
        right={<button className={`${btnAccent} active:opacity-80`} onClick={() => setOpen((o) => !o)}>+ Register firmware</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <PanelHead title="Register firmware" />
          <form className="grid gap-3 p-4 sm:grid-cols-3" onSubmit={(e: FormEvent) => { e.preventDefault(); create.mutate(); }}>
            <div><label className={label}>Version</label>
              <input className={`${input} tnum`} required placeholder="2.4.1" value={form.version} onChange={set("version")} /></div>
            <div><label className={label}>Slot</label>
              <select className={`${input} font-mono`} value={form.slot} onChange={set("slot")}>
                <option value="A">A</option><option value="B">B</option>
              </select></div>
            <div><label className={label}>Project</label>
              <select className={input} value={form.project_id} onChange={set("project_id")}>
                <option value="">— none —</option>
                {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></div>
            <div className="sm:col-span-2"><label className={label}>Artifact URI</label>
              <input className={`${input} tnum`} placeholder="s3://… / https://…" value={form.artifact_uri} onChange={set("artifact_uri")} /></div>
            <div><label className={label}>SHA-256 (optional)</label>
              <input className={`${input} tnum`} placeholder="computed server-side if content sent" value={form.sha256} onChange={set("sha256")} /></div>
            <div className="sm:col-span-3"><label className={label}>Notes</label>
              <input className={input} placeholder="What changed in this build" value={form.notes} onChange={set("notes")} /></div>
            {create.error && <p role="alert" className="text-sm text-bad sm:col-span-3">{create.error.message}</p>}
            <div className="flex gap-2 sm:col-span-3">
              <button className={`${btnAccent} active:opacity-80`} disabled={create.isPending}>{create.isPending ? "Registering…" : "Register"}</button>
              <button type="button" className={`${btn} active:bg-panel2`} onClick={() => setOpen(false)}>Cancel</button>
            </div>
          </form>
        </Panel>
      </Drawer>

      <Panel>
        <PanelHead title="Registered artifacts"
          right={<span className="tnum text-xs text-muted">{rows.length} total</span>} />
        {firmware.isLoading ? <Loading what="firmware" />
          : firmware.error ? <ErrorBox error={firmware.error} retry={() => void firmware.refetch()} />
          : rows.length === 0 ? <Empty>No firmware registered yet.</Empty>
          : <Table head={["Version", "Slot", "Project", "SHA-256", "On benches", "Notes", "Created"]}>
              {rows.map((f, i) => {
                const use = benchUse(f.id);
                return (
                  <motion.tr key={f.id} initial="hidden" animate="show" variants={rowVariants}
                    custom={Math.min(i, 14)} className="hover:bg-panel2">
                    <td className="tnum font-medium whitespace-nowrap text-ink">v{f.version}
                      <span className="ml-2 text-xs font-normal text-muted">{shortId(f.id)}</span></td>
                    <td>
                      <span className="inline-block border border-line bg-panel2 px-2 py-px font-mono text-xs font-medium whitespace-nowrap text-ink">
                        Slot {f.slot}
                      </span>
                    </td>
                    <td className="text-dim">{projectName(f.project_id)}</td>
                    <td>
                      {f.sha256 ? (
                        <span className="flex items-center gap-2">
                          <span className="tnum max-w-32 truncate text-xs text-dim" title={f.sha256}>
                            {f.sha256}
                          </span>
                          <CopyBtn text={f.sha256} label="Copy" />
                        </span>
                      ) : <span className="tnum text-xs text-muted">—</span>}
                    </td>
                    <td className="text-xs text-dim">
                      {use.active.length > 0 && (
                        <span><span className="text-muted">active:</span>{" "}
                          <span className="text-ink">{use.active.join(", ")}</span></span>
                      )}
                      {use.active.length > 0 && use.good.length > 0 && " · "}
                      {use.good.length > 0 && <span className="text-ok">known-good: {use.good.join(", ")}</span>}
                      {use.active.length === 0 && use.good.length === 0 && "—"}
                    </td>
                    <td className="max-w-56 truncate text-dim" title={f.notes ?? undefined}>{f.notes ?? "—"}</td>
                    <td className="tnum whitespace-nowrap text-dim">{fmtDate(f.created_at)}</td>
                  </motion.tr>
                );
              })}
            </Table>}
      </Panel>
    </>
  );
}
