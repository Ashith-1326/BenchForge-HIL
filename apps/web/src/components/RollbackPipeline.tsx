"use client";
import { RUN_STATES, runState, type Run } from "@/lib/types";

/**
 * Rollback pipeline: the run state machine as a horizontal node graph.
 *
 * Stage mapping (real backend states -> pipeline stages):
 *   Queued   QUEUED / PROVISIONING
 *   Flashing FLASHING_CANDIDATE
 *   Warmup   BASELINE_WARMUP
 *   Suite    EXECUTING_SUITE
 *   Fault    FAULT_DETECTED
 *   Rollback ROLLBACK_INITIATED / VERIFYING_KNOWN_GOOD
 *   Terminal PASSED (Verified) / QUARANTINED / ROLLBACK_FAILED / CANCELLED
 *
 * The fault/rollback branch is collapsed out entirely until a fault state
 * is current or appears in the transition history, so a passing run reads
 * Queued -> Flashing -> Warmup -> Suite -> Verified with no failed-looking
 * branch. Entry clocks and dwell badges come only from run.transitions;
 * anything unknown renders "—".
 */

type StageKey = "queued" | "flashing" | "warmup" | "suite" | "fault" | "rollback" | "terminal";
type NodeStatus = "done" | "active" | "pending" | "skipped" | "terminal-ok" | "terminal-bad" | "terminal-dim";

interface StageDef { key: StageKey; label: string; states: string[] }
const STAGES: StageDef[] = [
  { key: "queued", label: "Queued", states: ["QUEUED", "PROVISIONING"] },
  { key: "flashing", label: "Flashing", states: ["FLASHING_CANDIDATE"] },
  { key: "warmup", label: "Warmup", states: ["BASELINE_WARMUP"] },
  { key: "suite", label: "Suite", states: ["EXECUTING_SUITE"] },
  { key: "fault", label: "Fault", states: ["FAULT_DETECTED"] },
  { key: "rollback", label: "Rollback", states: ["ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"] },
  { key: "terminal", label: "Verified", states: ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"] },
];
const TERMINAL = ["PASSED", "QUARANTINED", "ROLLBACK_FAILED", "CANCELLED"];
const FAULT_PATH = ["FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD", "QUARANTINED", "ROLLBACK_FAILED"];

const humanize = (s: string) =>
  s.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
/** Local wall-clock HH:MM:SS.mmm for a transition timestamp. */
function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
const fmtMs = (ms: number) => `${Math.round(ms).toLocaleString("en-US")} ms`;

interface Node {
  def: StageDef;
  label: string;
  status: NodeStatus;
  entryMs: number | null;
  dwellMs: number | null;
  sub: string | null;
}

function buildNodes(run: Run, state: string): Node[] {
  const transitions = [...(run.transitions ?? [])]
    .map((t) => ({ to: t.to_state, ms: new Date(t.at).getTime() }))
    .filter((t) => Number.isFinite(t.ms))
    .sort((a, b) => a.ms - b.ms);

  const stageOf = (s: string) => STAGES.find((d) => d.states.includes(s));
  const entry = new Map<StageKey, number>();
  const visited = new Set<StageKey>();
  const lastSubState = new Map<StageKey, string>();
  for (const t of transitions) {
    const def = stageOf(t.to);
    if (!def) continue;
    visited.add(def.key);
    if (!entry.has(def.key)) entry.set(def.key, t.ms);
    lastSubState.set(def.key, t.to);
  }

  const faultPath = FAULT_PATH.includes(state) || transitions.some((t) => FAULT_PATH.includes(t.to));
  const visible = faultPath ? STAGES : STAGES.filter((d) => d.key !== "fault" && d.key !== "rollback");
  const currentDef = stageOf(state);
  const currentFullIdx = currentDef ? STAGES.indexOf(currentDef) : -1;
  const isTerminal = TERMINAL.includes(state);

  const terminalLabel =
    state === "PASSED" ? "Verified"
    : state === "QUARANTINED" ? "Quarantined"
    : state === "ROLLBACK_FAILED" ? "Rollback failed"
    : state === "CANCELLED" ? "Cancelled"
    : faultPath ? "Quarantined" : "Verified";

  return visible.map((def, i) => {
    const fullIdx = STAGES.indexOf(def);
    let status: NodeStatus;
    if (def.key === "terminal") {
      status = !isTerminal ? "pending"
        : state === "PASSED" ? "terminal-ok"
        : state === "CANCELLED" ? "terminal-dim" : "terminal-bad";
    } else if (!isTerminal && currentDef?.key === def.key) {
      status = "active";
    } else if (visited.has(def.key) || def.key === "queued") {
      // A run that exists has been queued, even if no QUEUED transition was recorded.
      status = "done";
    } else if (isTerminal) {
      // Terminal without visiting this stage (e.g. cancelled mid-suite):
      // it was bypassed, not failed. A passed run implies every main stage ran.
      status = state === "PASSED" || (state !== "CANCELLED" && fullIdx < currentFullIdx) ? "done" : "skipped";
    } else if (fullIdx < currentFullIdx) {
      status = "done"; // inferred: the machine is linear up to the current stage
    } else {
      status = "pending";
    }

    const entryMs = entry.get(def.key) ?? null;
    const next = visible[i + 1];
    const nextEntry = next ? entry.get(next.key) ?? null : null;
    const dwellMs =
      entryMs != null && nextEntry != null && nextEntry >= entryMs ? nextEntry - entryMs : null;

    // Grouped stages surface their latest recorded sub-state
    // (Provisioning, Rollback initiated, Verifying known good).
    const subState = lastSubState.get(def.key);
    const sub =
      status === "skipped" ? "Skipped"
      : subState && humanize(subState) !== def.label && def.states.length > 1 && def.key !== "terminal"
        ? humanize(subState)
        : null;

    return {
      def,
      label: def.key === "terminal" ? terminalLabel : def.label,
      status, entryMs, dwellMs, sub,
    };
  });
}

const NODE_FILL: Record<NodeStatus, string> = {
  done: "border-ink bg-ink text-ink",
  active: "border-accent bg-accent text-accent",
  pending: "border-line bg-bg text-muted",
  skipped: "border-dashed border-muted bg-transparent text-muted",
  "terminal-ok": "border-ok bg-ok text-ok",
  "terminal-bad": "border-bad bg-bad text-bad",
  "terminal-dim": "border-dim bg-dim text-dim",
};
/** Fault and rollback nodes keep their semantic colour once reached. */
function nodeFill(node: Node): string {
  if (node.def.key === "fault" && (node.status === "done" || node.status === "active"))
    return "border-bad bg-bad text-bad";
  if (node.def.key === "rollback" && (node.status === "done" || node.status === "active"))
    return "border-warn bg-warn text-warn";
  return NODE_FILL[node.status];
}

/** Edge into `dest`: colour + dash style. Active edges flow. */
function edgeStyle(src: Node, dest: Node): { className: string; dash?: string; flow?: boolean } {
  if (dest.status === "skipped" || src.status === "skipped")
    return { className: "text-muted", dash: "3 4" };
  if (dest.status === "active")
    return {
      className: dest.def.key === "fault" || dest.def.key === "rollback" ? "text-bad" : "text-accent",
      dash: "5 7", flow: true,
    };
  if (dest.status === "pending") return { className: "text-line" };
  if (dest.def.key === "fault" || dest.def.key === "rollback" || dest.status === "terminal-bad")
    return { className: "text-bad" };
  if (dest.status === "terminal-ok") return { className: "text-ok" };
  if (dest.status === "terminal-dim") return { className: "text-dim" };
  return { className: "text-ink/60" };
}

export function RollbackPipeline({ run }: { run: Run }) {
  const state = runState(run);
  const nodes = buildNodes(run, state);
  const known = (RUN_STATES as readonly string[]).includes(state);

  return (
    <div className="overflow-x-auto pb-1">
      {/* Flow animation for the active edge: stroke-dashoffset only. */}
      <style>{`@keyframes rbp-flow{to{stroke-dashoffset:-24}}.rbp-flow{animation:rbp-flow 1s linear infinite}@media (prefers-reduced-motion:reduce){.rbp-flow{animation:none}}`}</style>
      <ol
        aria-label={`Run pipeline, current state ${humanize(state)}`}
        className="flex w-full items-start"
        style={{ minWidth: `${nodes.length * 118}px` }}
      >
        {nodes.map((node, i) => {
          const next = nodes[i + 1];
          const edge = next ? edgeStyle(node, next) : null;
          const reached = node.status !== "pending" && node.status !== "skipped";
          return (
            <li
              key={node.def.key}
              aria-current={node.status === "active" ? "step" : undefined}
              className="relative min-w-28 flex-1"
            >
              {edge && (
                <svg
                  aria-hidden
                  className={`absolute top-[5px] h-px ${edge.className}`}
                  style={{ left: "calc(50% + 10px)", right: "calc(-50% + 10px)" }}
                  preserveAspectRatio="none"
                  viewBox="0 0 100 1"
                >
                  <line
                    x1="0" y1="0.5" x2="100" y2="0.5"
                    stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke"
                    strokeDasharray={edge.dash}
                    className={edge.flow ? "rbp-flow" : undefined}
                  />
                </svg>
              )}
              <div className="flex flex-col items-center px-1 text-center">
                <span className={`relative z-10 flex h-[11px] w-[11px] items-center justify-center border ${nodeFill(node)}`}>
                  {node.status === "active" && (
                    <span aria-hidden className="absolute -inset-[5px] border border-current opacity-40" />
                  )}
                  {reached && <span aria-hidden className="h-[3px] w-[3px] bg-bg" />}
                </span>
                <span className={`mt-2 flex h-5 items-baseline gap-1 text-xs leading-5 ${
                  node.status === "active" ? "font-semibold text-ink"
                  : reached ? "text-ink"
                  : "text-muted"}`}>
                  <span className="tnum text-[10px] text-muted">{pad(i + 1)}</span>
                  {node.label}
                  <span className="sr-only">
                    ({node.status === "active" ? "in progress"
                      : node.status.startsWith("terminal") ? "terminal"
                      : node.status})
                  </span>
                </span>
                <span className="h-4 text-[10px] leading-4 text-dim">{node.sub ?? ""}</span>
                <span className={`tnum h-4 text-[10px] leading-4 ${node.entryMs != null ? "text-dim" : "text-muted"}`}>
                  {node.entryMs != null ? clock(node.entryMs) : "—"}
                </span>
                <span className="mt-1 flex h-5 items-center">
                  {node.dwellMs != null ? (
                    <span className="tnum border border-line bg-panel2 px-1 py-px text-[10px] leading-4 text-dim">
                      {fmtMs(node.dwellMs)}
                    </span>
                  ) : (
                    <span className="tnum text-[10px] text-muted">—</span>
                  )}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
      {!known && <p className="tnum mt-2 text-xs text-dim">State: {state}</p>}
    </div>
  );
}
