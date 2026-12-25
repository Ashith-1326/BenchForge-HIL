"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import { downloadJson, get, post } from "@/lib/api";
import { runState, type Run, type RunStep } from "@/lib/types";
import { duration, fmtDate, shortId } from "@/lib/format";
import { Chip, Drawer, Empty, ErrorBox, I, Icon, Loading, PageHead, Panel, PanelHead, btn, btnAccent } from "@/components/ui";
import { StateStepper } from "@/components/Stepper";
import { useAmbient } from "@/lib/ambient-store";

const TERMINAL = ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"];
function stepPassed(s: RunStep): boolean | null {
  if (typeof s.passed === "boolean") return s.passed;
  if (s.status) return ["passed", "pass", "ok", "success"].includes(s.status.toLowerCase());
  return null;
}
function StepRow({ step, index }: { step: RunStep; index: number }) {
  const [open, setOpen] = useState(false);
  const passed = stepPassed(step);
  const actual = step.actual ?? step.observed;
  const expected = step.expected ?? step.threshold;
  return (
    <div className="border-b border-line/60 last:border-0">
      <button className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-panel2"
        onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tnum w-6 text-xs text-dim">{String(index + 1).padStart(2, "0")}</span>
        <span className={passed == null ? "text-dim" : passed ? "text-ok" : "text-bad"}>
          <Icon d={passed === false ? I.x : I.check} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{step.name}</span>
        {step.type && <span className="font-mono text-[11px] text-dim">{step.type}</span>}
        {step.metric && (
          <span className="tnum hidden text-xs text-dim sm:block">
            {step.metric} {step.op ?? ""} {String(expected ?? "—")}
            {" → "}<strong className={passed === false ? "text-bad" : "text-ink"}>{String(actual ?? "—")}</strong>
          </span>
        )}
        <motion.span animate={{ rotate: open ? 180 : 0 }} className="text-dim"><Icon d={I.chev} size={14} /></motion.span>
      </button>
      <Drawer open={open}>
        <div className="bg-bg px-4 py-3 pl-14">
          {step.metric ? (
            <div className="tnum grid max-w-lg grid-cols-3 gap-px border border-line bg-line text-center text-sm">
              <div className="bg-panel px-2 py-2"><div className="text-[10px] text-dim">Expected</div>
                {step.op ?? ""} {String(expected ?? "—")}</div>
              <div className={`bg-panel px-2 py-2 ${passed === false ? "text-bad" : ""}`}>
                <div className="text-[10px] text-dim">Actual</div>{String(actual ?? "—")}</div>
              <div className="bg-panel px-2 py-2"><div className="text-[10px] text-dim">Verdict</div>
                {passed == null ? "—" : passed ? "Pass" : "Fail"}</div>
            </div>
          ) : null}
          {step.detail != null && (
            <pre className="mt-2 max-h-48 overflow-auto border border-line bg-panel p-3 font-mono text-xs whitespace-pre-wrap">
              {typeof step.detail === "string" ? step.detail : JSON.stringify(step.detail, null, 2)}
            </pre>
          )}
          {step.duration_ms != null && <p className="tnum mt-2 text-xs text-dim">duration {duration(step.duration_ms)}</p>}
        </div>
      </Drawer>
    </div>
  );
}

export default function RunInspector({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const run = useQuery({
    queryKey: ["run", id], queryFn: () => get<Run>(`/runs/${id}`),
    refetchInterval: (q) => (q.state.data && TERMINAL.includes(runState(q.state.data)) ? false : 3_000),
  });
  const cancel = useMutation({
    mutationFn: () => post(`/runs/${id}/cancel`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["run", id] }),
    onError: (e) => setNotice(e.message),
  });
  const bundle = useMutation({
    mutationFn: async () => {
      try { await downloadJson(`/runs/${id}/bundle`, `benchforge-run-${shortId(id)}-bundle.json`); }
      catch {
        await post(`/runs/${id}/bundle/generate`);
        await downloadJson(`/runs/${id}/bundle`, `benchforge-run-${shortId(id)}-bundle.json`);
      }
    },
    onError: (e) => setNotice(`Bundle: ${e.message}`),
  });

  if (run.isLoading) return <Loading what="run" />;
  if (run.error || !run.data) return <ErrorBox error={run.error ?? "Run not found"} retry={() => void run.refetch()} />;
  const r = run.data;
  const state = runState(r);
  const transitions = [...(r.transitions ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  const steps = r.steps ?? [];
  const failed = steps.filter((s) => stepPassed(s) === false).length;
  const setHealth = useAmbient((s) => s.setHealth);
  useEffect(() => {
    setHealth(["ROLLBACK_INITIATED", "FAULT_DETECTED", "VERIFYING_KNOWN_GOOD"].includes(state)
      ? "rollback" : ["QUARANTINED", "ROLLBACK_FAILED"].includes(state) ? "warning" : "nominal");
    return () => setHealth("nominal");
  }, [state, setHealth]);

  return (
    <>
      <PageHead title={`Run ${shortId(r.id)}`}
        sub={<>bench <Link className="text-accent hover:underline" href={`/app/benches/${r.bench_id}`}>{shortId(r.bench_id)}</Link>
          {" · "}{r.trigger ?? "manual"} · created {fmtDate(r.created_at)}</>}
        right={<div className="flex items-center gap-2">
          <Chip value={state} />
          {!TERMINAL.includes(state) && (
            <button className={btn} disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel run</button>
          )}
          <button className={btnAccent} disabled={bundle.isPending} onClick={() => bundle.mutate()}>
            <Icon d={I.download} size={14} /> {bundle.isPending ? "Preparing…" : "Signed bundle"}
          </button>
        </div>} />
      {notice && <p className="mb-4 border border-bad/60 bg-panel px-4 py-2 text-sm text-bad">{notice}</p>}

      <Panel className="mb-5">
        <PanelHead title="State machine" />
        <div className="px-4 py-4">
          <StateStepper current={state} visited={transitions.map((t) => t.to_state)} transitions={transitions} />
        </div>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-5">
        <Panel className="lg:col-span-3">
          <PanelHead title={`Steps (${steps.length})`}
            right={steps.length > 0 && <span className="tnum text-xs text-dim">{steps.length - failed} pass · {failed} fail</span>} />
          {steps.length === 0
            ? <Empty>No steps reported yet{TERMINAL.includes(state) ? "." : " — agent still working."}</Empty>
            : steps.map((s, i) => <StepRow key={s.id ?? i} step={s} index={i} />)}
        </Panel>

        <Panel className="lg:col-span-2">
          <PanelHead title="Transitions" />
          {transitions.length === 0 ? <Empty>No transitions recorded.</Empty> : (
            <ol className="px-4 py-3">
              <AnimatePresence initial={false}>
                {transitions.map((t, i) => {
                  const prev = transitions[i - 1];
                  const dwell = prev ? new Date(t.at).getTime() - new Date(prev.at).getTime() : null;
                  return (
                    <motion.li key={`${t.at}-${t.to_state}-${i}`}
                      initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.04 }}
                      className="relative border-l border-line pb-4 pl-5 last:pb-1">
                      <span className={`absolute top-1 -left-[5px] h-2.5 w-2.5 rounded-full border-2 border-bg ${
                        t.to_state === "PASSED" ? "bg-ok" : ["QUARANTINED", "FAULT_DETECTED", "ROLLBACK_FAILED"].includes(t.to_state)
                          ? "bg-bad" : "bg-accent"}`} />
                      <div className="font-mono text-xs font-semibold">
                        {t.from_state ? `${t.from_state} → ` : ""}{t.to_state}
                      </div>
                      <div className="tnum mt-0.5 text-xs text-dim">
                        {fmtDate(t.at)}{dwell != null && ` · +${duration(dwell)} in previous state`}
                      </div>
                      {t.detail != null && (
                        <pre className="mt-1 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-dim">
                          {typeof t.detail === "string" ? t.detail : JSON.stringify(t.detail)}
                        </pre>
                      )}
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ol>
          )}
        </Panel>
      </div>
    </>
  );
}
