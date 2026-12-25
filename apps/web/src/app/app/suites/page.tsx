"use client";
import { useMemo, useState, type FormEvent } from "react";
import { load as yamlLoad } from "js-yaml";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useProjects, useSuites } from "@/lib/queries";
import type { Sla } from "@/lib/types";
import { fmtDate } from "@/lib/format";
import { Drawer, Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, Table, btn, btnAccent, input, label } from "@/components/ui";

const TEMPLATE = `name: motor-controller-regression
steps:
  - name: loop latency within budget
    type: assert
    metric: loop_latency_ms
    op: lt
    threshold: 8
    duration_s: 10
  - name: rail voltage stable
    type: measure
    metric: voltage_v
    op: between
    threshold: [11.4, 12.6]
    duration_s: 5
sla:
  max_p99_latency_ms: 10
  watchdog_timeout_ms: 500
  max_error_frame_rate: 0.01
  max_temp_c: 85
  assertion_failures: 0
`;
const STEP_TYPES = ["assert", "wait", "stimulus", "measure"];
const OPS = ["lt", "gt", "between"];

function validatePlan(text: string): { errors: string[]; plan: Record<string, unknown> | null } {
  let doc: unknown;
  try { doc = yamlLoad(text); } catch (e) {
    return { errors: [`YAML parse error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`], plan: null };
  }
  if (!doc || typeof doc !== "object") return { errors: ["Plan must be a YAML mapping."], plan: null };
  const plan = doc as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof plan.name !== "string" || !plan.name) errors.push("name: required string");
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) errors.push("steps: non-empty list required");
  else plan.steps.forEach((raw, i) => {
    const s = raw as Record<string, unknown>;
    if (!s || typeof s !== "object") { errors.push(`steps[${i}]: must be a mapping`); return; }
    if (typeof s.name !== "string" || !s.name) errors.push(`steps[${i}].name: required`);
    if (typeof s.type !== "string" || !STEP_TYPES.includes(s.type))
      errors.push(`steps[${i}].type: one of ${STEP_TYPES.join("|")}`);
    if ((s.type === "assert" || s.type === "measure")) {
      if (typeof s.metric !== "string") errors.push(`steps[${i}].metric: required for ${String(s.type)}`);
      if (typeof s.op !== "string" || !OPS.includes(s.op)) errors.push(`steps[${i}].op: one of ${OPS.join("|")}`);
      if (s.threshold === undefined) errors.push(`steps[${i}].threshold: required`);
      if (s.op === "between" && !(Array.isArray(s.threshold) && s.threshold.length === 2))
        errors.push(`steps[${i}].threshold: between needs [min, max]`);
    }
  });
  if (plan.sla !== undefined && (typeof plan.sla !== "object" || plan.sla === null))
    errors.push("sla: must be a mapping");
  return { errors, plan: errors.length ? null : plan };
}

const SLA_FIELDS: { key: keyof Sla; label: string }[] = [
  { key: "max_p99_latency_ms", label: "Max p99 latency (ms)" },
  { key: "watchdog_timeout_ms", label: "Watchdog timeout (ms)" },
  { key: "max_error_frame_rate", label: "Max error frame rate" },
  { key: "max_temp_c", label: "Max temp (°C)" },
  { key: "assertion_failures", label: "Allowed assertion failures" },
];

export default function SuitesPage() {
  const suites = useSuites();
  const projects = useProjects();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [yaml, setYaml] = useState(TEMPLATE);
  const [projectId, setProjectId] = useState("");
  const [sla, setSla] = useState<Record<string, string>>({});
  const { errors, plan } = useMemo(() => validatePlan(yaml), [yaml]);
  const lineCount = yaml.split("\n").length;

  const create = useMutation({
    mutationFn: () => {
      const slaOut: Record<string, number> = {};
      for (const f of SLA_FIELDS) {
        const v = sla[f.key];
        if (v !== undefined && v !== "") slaOut[f.key] = Number(v);
      }
      const planSla = (plan?.sla ?? {}) as Record<string, unknown>;
      return post("/suites", {
        name: String(plan?.name ?? "suite"),
        ...(projectId ? { project_id: projectId } : {}),
        plan_yaml: yaml, plan_json: plan,
        sla: { ...planSla, ...slaOut },
      });
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["suites"] }); setOpen(false); },
  });
  const projectName = (id?: string | null) => projects.data?.find((p) => p.id === id)?.name ?? "—";

  return (
    <>
      <PageHead title="Test suites" sub="YAML plans with SLA gates — validated in the browser before submit"
        right={<button className={btnAccent} onClick={() => setOpen((o) => !o)}>+ New suite</button>} />
      <Drawer open={open}>
        <Panel className="mb-5">
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (plan) create.mutate(); }}>
            <div className="grid lg:grid-cols-5">
              <div className="border-b border-line lg:col-span-3 lg:border-r lg:border-b-0">
                <PanelHead title="Plan YAML" right={
                  <span className={`tnum text-xs ${errors.length ? "text-bad" : "text-ok"}`}>
                    {errors.length ? `${errors.length} error(s)` : "✓ valid"}
                  </span>} />
                <div className="flex">
                  <pre aria-hidden className="tnum border-r border-line bg-bg px-2 py-3 text-right font-mono text-xs leading-5 text-dim select-none">
                    {Array.from({ length: lineCount }, (_, i) => i + 1).join("\n")}
                  </pre>
                  <textarea value={yaml} onChange={(e) => setYaml(e.target.value)} spellCheck={false}
                    aria-label="Test plan YAML"
                    className="min-h-80 flex-1 resize-y bg-bg px-3 py-3 font-mono text-xs leading-5" />
                </div>
                {errors.length > 0 && (
                  <ul className="border-t border-bad/50 px-4 py-2 font-mono text-xs text-bad">
                    {errors.map((e) => <li key={e}>✗ {e}</li>)}
                  </ul>
                )}
              </div>
              <div className="p-4 lg:col-span-2">
                <div className="mb-3"><label className={label}>Project</label>
                  <select className={input} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">— none —</option>
                    {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select></div>
                <div className="mb-2 text-[11px] font-semibold tracking-[0.12em] text-dim uppercase">
                  SLA gates <span className="normal-case">(override YAML sla)</span>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {SLA_FIELDS.map((f) => (
                    <div key={f.key}><label className={label}>{f.label}</label>
                      <input type="number" step="any" className={`${input} tnum`} placeholder="from YAML"
                        value={sla[f.key] ?? ""}
                        onChange={(e) => setSla({ ...sla, [f.key]: e.target.value })} /></div>
                  ))}
                </div>
                {create.error && <p className="mt-3 text-sm text-bad">{create.error.message}</p>}
                <div className="mt-4 flex gap-2">
                  <button className={btnAccent} disabled={!plan || create.isPending}>
                    {create.isPending ? "Creating…" : "Create suite"}
                  </button>
                  <button type="button" className={btn} onClick={() => setOpen(false)}>Cancel</button>
                </div>
              </div>
            </div>
          </form>
        </Panel>
      </Drawer>

      <Panel>
        {suites.isLoading ? <Loading what="suites" />
          : suites.error ? <ErrorBox error={suites.error} retry={() => void suites.refetch()} />
          : (suites.data ?? []).length === 0 ? <Empty>No suites yet. Author the first plan above.</Empty>
          : <Table head={["Suite", "Project", "Steps", "SLA gates", "Created"]}>
              {(suites.data ?? []).map((s) => {
                const steps = (s.plan_json as { steps?: unknown[] } | null)?.steps;
                const gates = s.sla ? Object.entries(s.sla).filter(([, v]) => v != null) : [];
                return (
                  <tr key={s.id} className="hover:bg-panel2">
                    <td className="font-medium">{s.name}</td>
                    <td className="text-dim">{projectName(s.project_id)}</td>
                    <td className="tnum text-dim">{Array.isArray(steps) ? steps.length : "—"}</td>
                    <td className="tnum text-xs text-dim">
                      {gates.length ? gates.map(([k, v]) => `${k}=${String(v)}`).join(" · ") : "—"}
                    </td>
                    <td className="tnum text-dim">{fmtDate(s.created_at)}</td>
                  </tr>
                );
              })}
            </Table>}
      </Panel>
    </>
  );
}
