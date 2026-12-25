"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AnimatePresence, motion, useReducedMotion, useSpring, useTransform, type Variants,
} from "framer-motion";

/** The one motion curve for the whole console. No bounce, no wobble. */
export const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

export const Icon = ({ d, size = 15 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="square" aria-hidden>
    <path d={d} />
  </svg>
);
export const I = {
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  bench: "M3 17h18M5 17V8l7-4 7 4v9M9 21h6",
  run: "M5 3l14 9-14 9z",
  suite: "M4 6h16M4 12h16M4 18h10",
  fw: "M7 7h10v10H7zM10 2v3M14 2v3M10 19v3M14 19v3M2 10h3M2 14h3M19 10h3M19 14h3",
  plug: "M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4",
  card: "M3 6h18v12H3zM3 10h18",
  audit: "M6 2h9l5 5v15H6zM14 2v6h6M9 13h6M9 17h6",
  copy: "M8 8h12v12H8zM4 16V4h12",
  warn: "M12 3L2 21h20zM12 10v5M12 18.5v.5",
  check: "M4 12l5 5L20 6",
  x: "M5 5l14 14M19 5L5 19",
  bolt: "M13 2L4 14h6l-1 8 9-12h-6z",
  download: "M12 3v12M6 10l6 6 6-6M4 21h16",
  chev: "M6 9l6 6 6-6",
  chevL: "M15 5l-7 7 7 7",
  chevR: "M9 5l7 7-7 7",
  search: "M4 11a7 7 0 1 0 14 0a7 7 0 1 0-14 0M16.5 16.5L21 21",
  signout: "M9 4H4v16h5M16 8l4 4-4 4M20 12H9",
  activity: "M3 12h4l2.5-6 4 12L16 12h5",
};

export function PageHead({ title, sub, right }: { title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 border-b border-line pb-3">
      <div className="min-w-0">
        <h1 className="text-[15px] font-semibold leading-tight tracking-tight">{title}</h1>
        {sub && <p className="mt-0.5 text-[13px] text-dim">{sub}</p>}
      </div>
      {right}
    </div>
  );
}
export const Panel = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <section className={`frost rounded-2xl border border-line bg-panel ${className}`}>{children}</section>
);
export const PanelHead = ({ title, right }: { title: string; right?: ReactNode }) => (
  <header className="flex items-center justify-between gap-3 border-b border-line px-3 py-2">
    <h2 className="text-[12px] font-medium text-dim">{title}</h2>{right}
  </header>
);
export const btn = "ease-terminal inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel2 px-2.5 py-1.5 text-[13px] leading-none text-ink transition-colors duration-150 hover:border-dim disabled:pointer-events-none disabled:opacity-40";
export const btnAccent = "ease-terminal inline-flex items-center gap-1.5 rounded-lg border border-accent bg-accent px-2.5 py-1.5 text-[13px] font-medium leading-none text-[var(--on-accent)] transition-opacity duration-150 hover:opacity-90 disabled:pointer-events-none disabled:opacity-40";
export const input = "w-full rounded-lg border border-line bg-panel px-2 py-1.5 text-[13px] text-ink placeholder:text-muted";
export const label = "mb-1 block text-[12px] font-medium text-dim";

const TONES: Record<string, string> = {
  online: "text-ok border-ok/50", PASSED: "text-ok border-ok/50", active: "text-ok border-ok/50",
  offline: "text-dim border-line", CANCELLED: "text-dim border-line", QUEUED: "text-dim border-line",
  quarantined: "text-bad border-bad/60", QUARANTINED: "text-bad border-bad/60",
  ROLLBACK_FAILED: "text-bad border-bad/60", FAULT_DETECTED: "text-bad border-bad/60",
  busy: "text-warn border-warn/50", ROLLBACK_INITIATED: "text-warn border-warn/50",
  VERIFYING_KNOWN_GOOD: "text-warn border-warn/50",
};
export function Chip({ value }: { value: string }) {
  const tone = TONES[value] ?? "text-accent border-accent/50";
  return (
    <span className={`tnum inline-flex items-center gap-1.5 rounded-full border px-2 py-[3px] text-[11px] leading-none ${tone}`}>
      <span className="h-1.5 w-1.5 shrink-0 bg-current" aria-hidden />
      {value.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase())}
    </span>
  );
}
/** Critically damped counter; snaps instantly under prefers-reduced-motion. */
export function AnimatedNumber({ value, format = (n: number) => String(Math.round(n)) }:
  { value: number; format?: (n: number) => string }) {
  const reduced = useReducedMotion();
  const spring = useSpring(0, { stiffness: 110, damping: 21, mass: 0.6 });
  const text = useTransform(spring, (n) => format(n));
  const [shown, setShown] = useState(() => format(0));
  useEffect(() => { if (reduced) { setShown(format(value)); return; } spring.set(value); },
    [value, reduced, spring]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => text.on("change", setShown), [text]);
  return <span className="tnum">{shown}</span>;
}
export function Stat({ k, v, hint, className = "" }: { k: string; v: ReactNode; hint?: string; className?: string }) {
  return (
    <div className={`frost rounded-2xl border border-line bg-panel px-3 py-2.5 ${className}`}>
      <div className="text-[12px] font-medium text-dim">{k}</div>
      <div className="tnum mt-1 text-[22px] font-medium leading-none">{v}</div>
      {hint && <div className="mt-1.5 text-[12px] text-muted">{hint}</div>}
    </div>
  );
}
/** Structural wireframe placeholder: static hairline rows, no pulse. */
const WIREFRAME: string[][] = [
  ["w-40", "w-16", "w-24", "w-12"],
  ["w-32", "w-20", "w-16", "w-14"],
  ["w-44", "w-14", "w-28", "w-12"],
  ["w-36", "w-16", "w-20", "w-16"],
];
export const Loading = ({ what = "data" }: { what?: string }) => (
  <div role="status" aria-busy="true" aria-label={`Loading ${what}`}
    className="frost rounded-2xl border border-line bg-panel">
    <div className="tnum border-b border-line px-3 py-2 text-[12px] text-dim">Loading {what}…</div>
    <div aria-hidden>
      {WIREFRAME.map((row, i) => (
        <div key={i} className="flex items-center gap-6 border-b border-line/50 px-3 py-[9px] last:border-0">
          {row.map((w, j) => (
            <span key={j} className={`h-2.5 shrink-0 border border-line/70 bg-panel2 ${w}`} />
          ))}
        </div>
      ))}
    </div>
  </div>
);
export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div role="alert" className="frost rounded-2xl border border-bad/60 bg-panel px-3 py-3 text-[13px]">
      <span className="font-medium text-bad">Request failed.</span>{" "}
      <span className="text-dim">{error instanceof Error ? error.message : String(error)}</span>
      {retry && <button className={`${btn} ml-3`} onClick={retry}>Retry</button>}
    </div>
  );
}
export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="px-4 py-8 text-center text-[13px] text-dim">{children}</div>
);
export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left [font-variant-numeric:tabular-nums_lining-nums]">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col"
                className="frost-soft tnum sticky top-0 z-10 border-b border-line bg-panel px-3 py-2 text-[11px] font-medium text-dim">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <motion.tbody
          className="[&_td]:px-3 [&_td]:py-[7px] [&_td]:align-middle [&_td]:font-mono [&_td]:text-[12px] [&_tr]:border-b [&_tr]:border-line/50 [&_tr]:transition-colors [&_tr:last-child]:border-0 [&_tr:hover]:bg-panel2"
          initial="hidden" whileInView="show" viewport={{ once: true }}
          variants={{ hidden: {}, show: { transition: { staggerChildren: 0.024 } } }}>
          {children}
        </motion.tbody>
      </table>
    </div>
  );
}
/**
 * Row entrance. Pass `custom={i}` for a 24ms-per-index stagger, or omit it
 * and let a parent container's staggerChildren (Table does this) drive it.
 */
export const rowVariants: Variants = {
  hidden: { opacity: 0, y: 4 },
  show: (i?: number) => ({
    opacity: 1, y: 0,
    transition: { duration: 0.24, ease: EASE, delay: (typeof i === "number" ? i : 0) * 0.024 },
  }),
  exit: { opacity: 0, transition: { duration: 0.12, ease: EASE } },
};
export function CopyBtn({ text, label: lbl = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button className={btn} aria-live="polite" onClick={() => {
      void navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    }}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={copied ? "check" : "copy"} className="inline-flex"
          initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }}
          transition={{ duration: 0.14, ease: EASE }}>
          <Icon d={copied ? I.check : I.copy} size={13} />
        </motion.span>
      </AnimatePresence>
      {copied ? "Copied" : lbl}
    </button>
  );
}
export function Drawer({ open, children }: { open: boolean; children: ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <motion.div initial={false} aria-hidden={!open}
      animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }}
      transition={{ duration: reduced ? 0.01 : 0.24, ease: EASE }}
      className={`overflow-hidden ${open ? "" : "pointer-events-none"}`}>
      {children}
    </motion.div>
  );
}
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const reduced = useReducedMotion();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0.01 : 0.16, ease: EASE }}
      className="scrim fixed inset-0 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <motion.div role="dialog" aria-modal="true" aria-label={title}
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
        transition={{ duration: reduced ? 0.01 : 0.2, ease: EASE }}
        className="frost pop w-full max-w-md rounded-2xl border border-line bg-panel"
        onClick={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
          <h2 className="text-[14px] font-semibold">{title}</h2>
          <button aria-label="Close" onClick={onClose}
            className="ease-terminal text-dim transition-colors duration-150 hover:text-ink">
            <Icon d={I.x} />
          </button>
        </header>
        <div className="px-3 py-3">{children}</div>
      </motion.div>
    </motion.div>
  );
}
