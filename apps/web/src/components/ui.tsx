"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion, useSpring, useTransform } from "framer-motion";

export const Icon = ({ d, size = 15 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="square" aria-hidden>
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
};

export function PageHead({ title, sub, right }: { title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {sub && <p className="mt-0.5 text-sm text-dim">{sub}</p>}
      </div>
      {right}
    </div>
  );
}
export const Panel = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <section className={`border border-line bg-panel/90 backdrop-blur-sm ${className}`}>{children}</section>
);
export const PanelHead = ({ title, right }: { title: string; right?: ReactNode }) => (
  <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
    <h2 className="text-xs font-medium text-dim">{title}</h2>{right}
  </header>
);
export const btn = "inline-flex items-center gap-1.5 border border-line bg-panel2 px-3 py-1.5 text-sm hover:border-accent disabled:opacity-40 disabled:pointer-events-none";
export const btnAccent = "inline-flex items-center gap-1.5 border border-accent bg-accent px-3 py-1.5 text-sm font-medium text-[var(--on-accent)] hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none";
export const input = "w-full border border-line bg-bg px-2.5 py-1.5 text-sm placeholder:text-dim";
export const label = "block text-xs font-medium text-dim mb-1";

const TONES: Record<string, string> = {
  online: "text-ok border-ok/50", PASSED: "text-ok border-ok/50", active: "text-ok border-ok/50",
  offline: "text-dim border-line", CANCELLED: "text-dim border-line",
  quarantined: "text-bad border-bad/60", QUARANTINED: "text-bad border-bad/60",
  ROLLBACK_FAILED: "text-bad border-bad/60", FAULT_DETECTED: "text-bad border-bad/60",
  busy: "text-warn border-warn/50", ROLLBACK_INITIATED: "text-warn border-warn/50",
  VERIFYING_KNOWN_GOOD: "text-warn border-warn/50",
};
export function Chip({ value }: { value: string }) {
  const tone = TONES[value] ?? "text-accent border-accent/50";
  const live = value === "online" || value === "busy";
  return (
    <span className={`inline-flex items-center gap-1.5 border px-1.5 py-px font-mono text-[11px] ${tone}`}>
      <span className="relative flex h-1.5 w-1.5"><span className="h-1.5 w-1.5 rounded-full bg-current" />{live && <span className="absolute inset-0 animate-ping rounded-full bg-current opacity-60" />}</span>
      {value.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase())}
    </span>
  );
}
/** Spring counter; snaps instantly under prefers-reduced-motion. */
export function AnimatedNumber({ value, format = (n: number) => String(Math.round(n)) }:
  { value: number; format?: (n: number) => string }) {
  const reduced = useReducedMotion();
  const spring = useSpring(0, { stiffness: 90, damping: 20, mass: 0.6 });
  const text = useTransform(spring, (n) => format(n));
  const [shown, setShown] = useState(() => format(0));
  useEffect(() => { if (reduced) { setShown(format(value)); return; } spring.set(value); },
    [value, reduced, spring]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => text.on("change", setShown), [text]);
  return <span>{shown}</span>;
}
export function Stat({ k, v, hint, className = "" }: { k: string; v: ReactNode; hint?: string; className?: string }) {
  return (
    <div className={`border border-line bg-panel/90 px-4 py-3 backdrop-blur-sm ${className}`}>
      <div className="text-xs font-medium text-dim">{k}</div>
      <div className="tnum mt-1 text-2xl leading-none">{v}</div>
      {hint && <div className="mt-1 text-xs text-dim">{hint}</div>}
    </div>
  );
}
export const Loading = ({ what = "data" }: { what?: string }) => (
  <div className="border border-line bg-panel px-4 py-10 text-center text-sm text-dim">
    Loading {what}…
  </div>
);
export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="border border-bad/60 bg-panel px-4 py-4 text-sm">
      <span className="font-medium text-bad">Request failed.</span>{" "}
      <span className="text-dim">{error instanceof Error ? error.message : String(error)}</span>
      {retry && <button className={`${btn} ml-3`} onClick={retry}>Retry</button>}
    </div>
  );
}
export const Empty = ({ children }: { children: ReactNode }) => (
  <div className="px-4 py-10 text-center text-sm text-dim">{children}</div>
);
export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead><tr className="border-b border-line">
          {head.map((h) => (
            <th key={h} className="px-4 py-2 text-xs font-medium text-dim">{h}</th>
          ))}
        </tr></thead>
        <motion.tbody className="[&_td]:px-4 [&_td]:py-2 [&_tr]:border-b [&_tr]:border-line/60 [&_tr:last-child]:border-0"
          initial="hidden" whileInView="show" viewport={{ once: true }}
          variants={{ hidden: {}, show: { transition: { staggerChildren: 0.03 } } }}>
          {children}
        </motion.tbody>
      </table>
    </div>
  );
}
export const rowVariants = { hidden: { opacity: 0, y: 4 }, show: { opacity: 1, y: 0, transition: { duration: 0.2 } } };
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
          initial={{ opacity: 0, scale: 0.7 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.7 }}
          transition={{ duration: 0.14 }}>
          <Icon d={copied ? I.check : I.copy} size={13} />
        </motion.span>
      </AnimatePresence>
      {copied ? "Copied" : lbl}
    </button>
  );
}
export function Drawer({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <motion.div initial={false} animate={{ height: open ? "auto" : 0, opacity: open ? 1 : 0 }}
      transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }} className="overflow-hidden">
      {children}
    </motion.div>
  );
}
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" onClick={onClose}>
      <motion.div initial={{ opacity: 0, y: 10, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 6, scale: 0.99 }}
        transition={{ type: "spring", stiffness: 420, damping: 32 }}
        className="w-full max-w-md border border-line bg-panel" onClick={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button aria-label="Close" onClick={onClose} className="text-dim hover:text-ink"><Icon d={I.x} /></button>
        </header>
        <div className="px-4 py-4">{children}</div>
      </motion.div>
    </motion.div>
  );
}
