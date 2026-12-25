"use client";
import { motion } from "framer-motion";
import { RUN_STATES } from "@/lib/types";

/** Happy-path + rollback branch of the run state machine. */
const HAPPY = ["QUEUED", "PROVISIONING", "FLASHING_CANDIDATE", "BASELINE_WARMUP", "EXECUTING_SUITE", "PASSED"];
const ROLLBACK = ["FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD", "QUARANTINED"];

export function StateStepper({ current, visited }: { current: string; visited?: string[] }) {
  const seen = new Set(visited ?? []);
  const onRollback = ROLLBACK.includes(current) || current === "ROLLBACK_FAILED" || [...seen].some((s) => ROLLBACK.includes(s));
  const path = onRollback
    ? [...HAPPY.slice(0, 5), ...ROLLBACK]
    : HAPPY;
  const idx = path.indexOf(current);
  return (
    <div className="overflow-x-auto pb-1" aria-label={`Run state: ${current}`}>
      <ol className="flex min-w-max items-start">
        {path.map((s, i) => {
          const done = seen.has(s) || (idx >= 0 && i < idx);
          const active = s === current;
          const bad = active && (s === "QUARANTINED" || s === "FAULT_DETECTED");
          return (
            <li key={s} className="flex items-start">
              {i > 0 && (
                <div className="relative mt-[7px] h-px w-8 bg-line sm:w-12">
                  <motion.div className="absolute inset-y-0 left-0 bg-accent"
                    initial={false} animate={{ width: done || active ? "100%" : "0%" }}
                    transition={{ duration: 0.4 }} />
                </div>
              )}
              <div className="flex w-20 flex-col items-center text-center">
                <motion.span layout
                  className={`z-10 flex h-4 w-4 items-center justify-center rounded-full border-2 ${
                    bad ? "border-bad bg-bad" : active ? "border-accent bg-accent"
                    : done ? "border-accent bg-bg" : "border-line bg-bg"}`}
                  animate={active ? { scale: [1, 1.25, 1] } : { scale: 1 }}
                  transition={active ? { repeat: Infinity, duration: 1.6 } : { duration: 0.2 }} />
                <span className={`mt-1.5 font-mono text-[9px] leading-tight tracking-wide uppercase ${
                  active ? "font-bold text-ink" : done ? "text-dim" : "text-dim/50"}`}>
                  {s.replaceAll("_", " ")}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
      {(current === "CANCELLED" || current === "ROLLBACK_FAILED") && (
        <p className="mt-2 font-mono text-xs text-bad">Terminal: {current.replaceAll("_", " ")}</p>
      )}
      {!RUN_STATES.includes(current as never) && (
        <p className="mt-2 font-mono text-xs text-dim">State: {current}</p>
      )}
    </div>
  );
}
