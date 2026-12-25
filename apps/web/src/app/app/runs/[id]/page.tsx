"use client";
import { use, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { downloadJson, get, post } from "@/lib/api";
import { runState, type Run, type RunStep } from "@/lib/types";
import { duration, fmtDate, shortId } from "@/lib/format";
import { Chip, CopyBtn, EASE, Empty, ErrorBox, I, Icon, Panel, PanelHead, btn, btnAccent } from "@/components/ui";
import { RollbackPipeline } from "@/components/RollbackPipeline";
import { useAmbient } from "@/lib/ambient-store";

const TERMINAL = ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"];
const humanize = (s: string) =>
  s.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
const linkCls = "text-dim underline-offset-4 transition-colors hover:text-ink hover:underline active:text-accent";

function stepPassed(s: RunStep): boolean | null {
  if (typeof s.passed === "boolean") return s.passed;
  if (s.status) return ["passed", "pass", "ok", "success"].includes(s.status.toLowerCase());
  return null;
}

function AssertionRow({ step, index }: { step: RunStep; index: number }) {
  const [open, setOpen] = useState(false);
  const reduced = useReducedMotion();
  const passed = stepPassed(step);
  const actual = step.actual ?? step.observed;
  const expected = step.expected ?? step.threshold;
  const hasDetail = step.metric != null || step.detail != null || step.duration_ms != null
    || step.started_at != null || step.finished_at != null;
  return (
    <div className="border-b border-line/60 last:border-0">
      <button
        className="flex w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-panel2 active:bg-panel2"
        onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="tnum w-6 shrink-0 text-xs text-muted">{pad(index + 1)}</span>
        <span className={`shrink-0 ${passed == null ? "text-muted" : passed ? "text-ok" : "text-bad"}`}>
          <Icon d={passed === false ? I.x : passed === true ? I.check : "M4 12h16"} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{step.name}</span>
        {step.type && <span className="hidden shrink-0 font-mono text-[11px] text-muted sm:block">{step.type}</span>}
        {step.metric && (
          <span className="tnum hidden shrink-0 text-xs text-dim md:block">
            {step.metric} {step.op ?? ""} {String(expected ?? "—")}
            {" → "}
            <span className={passed === false ? "font-semibold text-bad" : "text-ink"}>
              {String(actual ?? "—")}
            </span>
          </span>
        )}
        {step.duration_ms != null && (
          <span className="tnum hidden shrink-0 text-[11px] text-muted lg:block">{duration(step.duration_ms)}</span>
        )}
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ duration: reduced ? 0 : 0.28, ease: EASE }}
          className="shrink-0 text-dim">
          <Icon d={I.chev} size={14} />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.28, ease: EASE }}
            className="overflow-hidden">
            <div className="bg-bg px-4 py-3 pl-[3.25rem]">
              {!hasDetail && <p className="text-xs text-dim">No assertion detail reported.</p>}
              {step.metric && (
                <>
                  <p className="tnum mb-2 text-[11px] text-muted">Metric {step.metric}</p>
                  <div className="tnum grid max-w-lg grid-cols-3 gap-px border border-line bg-line text-center text-sm">
                    <div className="bg-panel px-2 py-2">
                      <div className="text-[10px] text-muted">Threshold</div>
                      {step.op ?? ""} {String(expected ?? "—")}
                    </div>
                    <div className={`bg-panel px-2 py-2 ${passed === false ? "font-semibold text-bad" : ""}`}>
                      <div className="text-[10px] text-muted">Actual</div>
                      {String(actual ?? "—")}
                    </div>
                    <div className={`bg-panel px-2 py-2 ${passed === true ? "text-ok" : passed === false ? "text-bad" : ""}`}>
                      <div className="text-[10px] text-muted">Verdict</div>
                      {passed == null ? "—" : passed ? "Pass" : "Fail"}
                    </div>
                  </div>
                </>
              )}
              {step.detail != null && (
                <pre className="mt-2 max-h-48 overflow-auto border border-line bg-panel p-3 font-mono text-xs whitespace-pre-wrap">
                  {typeof step.detail === "string" ? step.detail : JSON.stringify(step.detail, null, 2)}
                </pre>
              )}
              {(step.duration_ms != null || step.started_at || step.finished_at) && (
                <p className="tnum mt-2 text-[11px] text-dim">
                  {step.duration_ms != null && <>duration {duration(step.duration_ms)}</>}
                  {step.started_at && <> · started {clock(step.started_at)}</>}
                  {step.finished_at && <> · finished {clock(step.finished_at)}</>}
                </p>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function MetaRow({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line/60 px-4 py-1.5 last:border-0">
      <dt className="shrink-0 text-[11px] text-muted">{k}</dt>
      <dd className="tnum min-w-0 text-right text-xs break-all">{children}</dd>
    </div>
  );
}

/** Structural loading state: pane outlines and node detents, no pulse. */
function RunLoading() {
  return (
    <div aria-busy="true">
      <p className="mb-4 text-xs text-dim">Loading run…</p>
      <div className="mb-4 border border-line bg-panel px-4 py-5">
        <div className="flex items-start" aria-hidden>
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="relative min-w-28 flex-1">
              {i < 4 && <span className="absolute top-[5px] right-[calc(-50%+10px)] left-[calc(50%+10px)] h-px bg-line" />}
              <div className="flex flex-col items-center gap-2">
                <span className="h-[11px] w-[11px] border border-line bg-bg" />
                <span className="h-2 w-14 bg-panel2" />
                <span className="h-2 w-10 bg-panel2" />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]" aria-hidden>
        <div className="border border-line bg-panel px-4 py-4">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 border-b border-line/60 py-2.5 last:border-0">
              <span className="h-[11px] w-[11px] border border-line" />
              <span className="h-2 flex-1 bg-panel2" />
              <span className="h-2 w-16 bg-panel2" />
            </div>
          ))}
        </div>
        <div className="border border-line bg-panel px-4 py-4">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex justify-between border-b border-line/60 py-2 last:border-0">
              <span className="h-2 w-16 bg-panel2" />
              <span className="h-2 w-24 bg-panel2" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function RunInspector({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const reduced = useReducedMotion();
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

  const state = run.data ? runState(run.data) : null;
  const setHealth = useAmbient((s) => s.setHealth);
  useEffect(() => {
    if (!state) return;
    setHealth(["ROLLBACK_INITIATED", "FAULT_DETECTED", "VERIFYING_KNOWN_GOOD"].includes(state)
      ? "rollback" : ["QUARANTINED", "ROLLBACK_FAILED"].includes(state) ? "warning" : "nominal");
    return () => setHealth("nominal");
  }, [state, setHealth]);

  if (run.isLoading) return <RunLoading />;
  if (run.error || !run.data || !state)
    return <ErrorBox error={run.error ?? "Run not found"} retry={() => void run.refetch()} />;
  const r = run.data;
  const transitions = [...(r.transitions ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  const steps = r.steps ?? [];
  const passedCount = steps.filter((s) => stepPassed(s) === true).length;
  const failedCount = steps.filter((s) => stepPassed(s) === false).length;
  const unknownCount = steps.length - passedCount - failedCount;

  const startIso = r.started_at ?? r.created_at;
  const durationMs = startIso && r.finished_at
    ? new Date(r.finished_at).getTime() - new Date(startIso).getTime() : null;
  const durationText = durationMs != null && durationMs >= 0
    ? `${duration(durationMs)} · ${Math.round(durationMs).toLocaleString("en-US")} ms`
    : TERMINAL.includes(state) ? "—" : "in progress";

  return (
    <>
      <nav aria-label="Breadcrumb" className="tnum mb-3 flex items-center gap-2 text-xs">
        <Link className={linkCls} href="/app/runs">Runs</Link>
        <span aria-hidden className="text-muted">/</span>
        <Link className={linkCls} href={`/app/benches/${r.bench_id}`}>Bench {shortId(r.bench_id)}</Link>
        <span aria-hidden className="text-muted">/</span>
        <span className="text-ink">Run {shortId(r.id)}</span>
      </nav>

      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="tnum text-xl font-semibold tracking-tight">Run {shortId(r.id)}</h1>
            <Chip value={state} />
          </div>
          <p className="tnum mt-1 text-xs text-dim">
            {r.trigger ?? "—"} · created {fmtDate(r.created_at)}
            {!TERMINAL.includes(state) && <> · polling every 3 s</>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!TERMINAL.includes(state) && (
            <button className={`${btn} transition-opacity active:opacity-70`}
              disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              {cancel.isPending ? "Cancelling…" : "Cancel run"}
            </button>
          )}
          <button className={`${btnAccent} transition-opacity active:opacity-70`}
            disabled={bundle.isPending} onClick={() => bundle.mutate()}>
            <Icon d={I.download} size={14} /> {bundle.isPending ? "Preparing…" : "Signed bundle"}
          </button>
        </div>
      </div>

      {notice && (
        <p role="alert" className="mb-4 flex items-center justify-between gap-3 border border-bad/60 bg-panel px-4 py-2 text-sm text-bad">
          {notice}
          <button aria-label="Dismiss" className="shrink-0 transition-opacity hover:opacity-70 active:opacity-50"
            onClick={() => setNotice(null)}>
            <Icon d={I.x} size={13} />
          </button>
        </p>
      )}

      <Panel className="mb-4">
        <PanelHead title="Rollback pipeline"
          right={<span className="tnum text-[11px] text-dim">{humanize(state)} · {durationText}</span>} />
        <div className="px-4 py-4">
          <RollbackPipeline run={r} />
        </div>
      </Panel>

      <div className="grid items-start gap-4 lg:grid-cols-[2fr_1fr]">
        <Panel>
          <PanelHead title={`Assertions (${steps.length})`}
            right={steps.length > 0 && (
              <span className="tnum text-[11px] text-dim">
                <span className="text-ok">{passedCount} pass</span>
                {" · "}<span className={failedCount > 0 ? "text-bad" : undefined}>{failedCount} fail</span>
                {unknownCount > 0 && <> · {unknownCount} unknown</>}
              </span>
            )} />
          {steps.length === 0
            ? <Empty>No steps reported yet{TERMINAL.includes(state) ? "." : " — agent still working."}</Empty>
            : steps.map((s, i) => <AssertionRow key={s.id ?? i} step={s} index={i} />)}
        </Panel>

        <div className="grid gap-4">
          <Panel>
            <PanelHead title="Run metadata"
              right={<CopyBtn text={r.id} label="Copy id" />} />
            <dl>
              <MetaRow k="Run id">{r.id}</MetaRow>
              <MetaRow k="Bench">
                <Link className={`${linkCls} text-accent hover:text-accent`} href={`/app/benches/${r.bench_id}`}>
                  {shortId(r.bench_id)}
                </Link>
                <span className="text-muted"> · {r.bench_id}</span>
              </MetaRow>
              <MetaRow k="Firmware">{r.firmware_id ? shortId(r.firmware_id) : "—"}</MetaRow>
              <MetaRow k="Suite">{r.suite_id ? shortId(r.suite_id) : "—"}</MetaRow>
              <MetaRow k="Trigger">{r.trigger ?? "—"}</MetaRow>
              <MetaRow k="State">{humanize(state)}</MetaRow>
              <MetaRow k="Created"><span title={r.created_at ?? undefined}>{fmtDate(r.created_at)}</span></MetaRow>
              <MetaRow k="Started"><span title={r.started_at ?? undefined}>{fmtDate(r.started_at)}</span></MetaRow>
              <MetaRow k="Finished"><span title={r.finished_at ?? undefined}>{fmtDate(r.finished_at)}</span></MetaRow>
              <MetaRow k="Duration">{durationText}</MetaRow>
            </dl>
          </Panel>

          <Panel>
            <PanelHead title={`Transitions (${transitions.length})`} />
            {transitions.length === 0 ? <Empty>No transitions recorded.</Empty> : (
              <ol className="px-4 py-2">
                <AnimatePresence initial={false}>
                  {transitions.map((t, i) => {
                    const prev = transitions[i - 1];
                    const dwell = prev ? new Date(t.at).getTime() - new Date(prev.at).getTime() : null;
                    const latest = i === transitions.length - 1;
                    const tone = t.to_state === "PASSED" ? "bg-ok"
                      : ["QUARANTINED", "FAULT_DETECTED", "ROLLBACK_FAILED"].includes(t.to_state) ? "bg-bad"
                      : ["ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"].includes(t.to_state) ? "bg-warn"
                      : "bg-accent";
                    return (
                      <motion.li key={`${t.at}-${t.to_state}-${i}`}
                        initial={reduced ? false : { opacity: 0, x: -6 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ duration: 0.3, delay: Math.min(i, 10) * 0.03, ease: EASE }}
                        className="relative border-l border-line pb-3 pl-4 last:pb-1">
                        <span aria-hidden className={`absolute top-[3px] -left-[4px] h-[7px] w-[7px] border border-bg ${tone}`} />
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className={`text-xs ${latest ? "font-semibold text-ink" : "text-dim"}`}>
                            {humanize(t.to_state)}
                          </span>
                          {t.from_state && (
                            <span className="text-[10px] text-muted">from {humanize(t.from_state)}</span>
                          )}
                        </div>
                        <div className="tnum mt-0.5 text-[11px] text-dim">
                          {clock(t.at)}
                          {dwell != null && dwell >= 0 && (
                            <> · +{Math.round(dwell).toLocaleString("en-US")} ms</>
                          )}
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
      </div>
    </>
  );
}
