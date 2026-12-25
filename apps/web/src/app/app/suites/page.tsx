"use client";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { load as yamlLoad } from "js-yaml";
import { motion } from "framer-motion";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { useProjects, useSuites } from "@/lib/queries";
import type { Sla } from "@/lib/types";
import { fmtDate, shortId } from "@/lib/format";
import { Empty, ErrorBox, Loading, PageHead, Panel, PanelHead, btn, btnAccent, input, label, rowVariants } from "@/components/ui";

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
  const editorRef = useRef<HTMLTextAreaElement>(null);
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
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["suites"] }); },
  });
  const projectName = (id?: string | null) => projects.data?.find((p) => p.id === id)?.name ?? "—";
  const resetEditor = () => {
    setYaml(TEMPLATE); setSla({}); setProjectId("");
    editorRef.current?.focus();
  };
  const rows = suites.data ?? [];

  return (
    <>
      <PageHead title="Test suites" sub="YAML plans with SLA gates — validated in the browser before submit"
        right={<button className={`${btnAccent} active:opacity-80`} onClick={resetEditor}>+ New suite</button>} />
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {/* Editor: dominant left pane */}
        <Panel className="min-w-0">
          <form onSubmit={(e: FormEvent) => { e.preventDefault(); if (plan) create.mutate(); }}>
            <PanelHead title="Plan YAML" right={
              <span className={`tnum text-xs ${errors.length ? "text-bad" : "text-ok"}`}>
                {errors.length ? `${errors.length} error${errors.length === 1 ? "" : "s"}` : "valid"}
              </span>} />
            <div className="flex">
              <pre aria-hidden className="tnum border-r border-line bg-bg px-2 py-3 text-right font-mono text-xs leading-5 text-muted select-none">
                {Array.from({ length: lineCount }, (_, i) => i + 1).join("\n")}
              </pre>
              <textarea ref={editorRef} value={yaml}
                onChange={(e) => { setYaml(e.target.value); if (create.isSuccess || create.error) create.reset(); }}
                spellCheck={false}
                aria-label="Test plan YAML"
                className="min-h-80 min-w-0 flex-1 resize-y bg-bg px-3 py-3 font-mono text-xs leading-5 text-ink" />
            </div>
            {errors.length > 0 && (
              <ul role="alert" className="border-t border-bad/50 bg-bg px-4 py-2 font-mono text-xs leading-5 text-bad">
                {errors.map((e) => <li key={e}>{e}</li>)}
              </ul>
            )}
            <div className="border-t border-line p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div><label className={label}>Project</label>
                  <select className={input} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                    <option value="">— none —</option>
                    {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select></div>
                <div className="flex items-end">
                  <p className="text-xs text-dim">
                    SLA gates below override the YAML <span className="font-mono">sla</span> block.
                    Leave blank to keep the YAML values.
                  </p>
                </div>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-3">
                {SLA_FIELDS.map((f) => (
                  <div key={f.key}><label className={label}>{f.label}</label>
                    <input type="number" step="any" className={`${input} tnum`} placeholder="from YAML"
                      value={sla[f.key] ?? ""}
                      onChange={(e) => setSla({ ...sla, [f.key]: e.target.value })} /></div>
                ))}
              </div>
              {create.error && <p role="alert" className="mt-3 text-sm text-bad">{create.error.message}</p>}
              {create.isSuccess && !create.isPending && (
                <p className="mt-3 text-sm text-ok">Suite created. It appears in the list.</p>
              )}
              <div className="mt-4 flex gap-2">
                <button className={`${btnAccent} active:opacity-80`} disabled={!plan || create.isPending}>
                  {create.isPending ? "Creating…" : "Create suite"}
                </button>
                <button type="button" className={`${btn} active:bg-panel2`} onClick={resetEditor}>
                  Reset to template
                </button>
              </div>
            </div>
          </form>
        </Panel>

        {/* List: narrower right pane, hairline rows */}
        <Panel className="min-w-0">
          <PanelHead title="Suites"
            right={<span className="tnum text-xs text-muted">{rows.length} total</span>} />
          {suites.isLoading ? <Loading what="suites" />
            : suites.error ? <ErrorBox error={suites.error} retry={() => void suites.refetch()} />
            : rows.length === 0 ? <Empty>No suites yet. Author the first plan in the editor.</Empty>
            : <ul className="divide-y divide-line/60">
                {rows.map((s, i) => {
                  const steps = (s.plan_json as { steps?: unknown[] } | null)?.steps;
                  const gates = s.sla ? Object.entries(s.sla).filter(([, v]) => v != null) : [];
                  return (
                    <motion.li key={s.id} initial="hidden" animate="show" variants={rowVariants}
                      custom={Math.min(i, 14)} className="px-4 py-3 hover:bg-panel2">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate font-medium text-ink">{s.name}</span>
                        <span className="tnum shrink-0 text-xs text-muted">{fmtDate(s.created_at)}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-dim">
                        <span>{projectName(s.project_id)}</span>
                        <span className="tnum">{Array.isArray(steps) ? `${steps.length} steps` : "steps —"}</span>
                        <span className="tnum text-muted">{shortId(s.id)}</span>
                      </div>
                      <div className="tnum mt-1 text-xs break-words text-dim">
                        {gates.length
                          ? gates.map(([k, v]) => `${k}=${String(v)}`).join(" · ")
                          : "no SLA gates"}
                      </div>
                    </motion.li>
                  );
                })}
              </ul>}
        </Panel>
      </div>
    </>
  );
}
