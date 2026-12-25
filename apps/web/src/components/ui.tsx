"use client";
import type { ReactNode } from "react";
import { motion } from "framer-motion";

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
  <section className={`border border-line bg-panel ${className}`}>{children}</section>
);
export const PanelHead = ({ title, right }: { title: string; right?: ReactNode }) => (
  <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
    <h2 className="text-[11px] font-semibold tracking-[0.14em] text-dim uppercase">{title}</h2>{right}
  </header>
);
export const btn = "inline-flex items-center gap-1.5 border border-line bg-panel2 px-3 py-1.5 text-sm hover:border-accent disabled:opacity-40 disabled:pointer-events-none";
export const btnAccent = "inline-flex items-center gap-1.5 border border-accent bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none";
export const input = "w-full border border-line bg-bg px-2.5 py-1.5 text-sm placeholder:text-dim";
export const label = "block text-[11px] font-semibold tracking-[0.12em] text-dim uppercase mb-1";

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
    <span className={`inline-flex items-center gap-1.5 border px-1.5 py-px font-mono text-[11px] tracking-wide uppercase ${tone}`}>
      <span className={`h-1.5 w-1.5 rounded-full bg-current ${live ? "animate-pulse" : ""}`} />
      {value.replaceAll("_", " ")}
    </span>
  );
}
export function Stat({ k, v, hint }: { k: string; v: ReactNode; hint?: string }) {
  return (
    <div className="border border-line bg-panel px-4 py-3">
      <div className="text-[11px] font-semibold tracking-[0.14em] text-dim uppercase">{k}</div>
      <div className="tnum mt-1 text-2xl leading-none">{v}</div>
      {hint && <div className="mt-1 text-xs text-dim">{hint}</div>}
    </div>
  );
}
export const Loading = ({ what = "data" }: { what?: string }) => (
  <div className="border border-line bg-panel px-4 py-10 text-center text-sm text-dim">
    <span className="tnum animate-pulse">▮▮▮</span> Loading {what}…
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
            <th key={h} className="px-4 py-2 text-[11px] font-semibold tracking-[0.12em] text-dim uppercase">{h}</th>
          ))}
        </tr></thead>
        <tbody className="[&_td]:px-4 [&_td]:py-2 [&_tr]:border-b [&_tr]:border-line/60 [&_tr:last-child]:border-0">
          {children}
        </tbody>
      </table>
    </div>
  );
}
export function CopyBtn({ text, label: lbl = "Copy" }: { text: string; label?: string }) {
  return (
    <button className={btn} onClick={() => void navigator.clipboard.writeText(text)}>
      <Icon d={I.copy} size={13} /> {lbl}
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}
        className="w-full max-w-md border border-line bg-panel" onClick={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button aria-label="Close" onClick={onClose} className="text-dim hover:text-ink"><Icon d={I.x} /></button>
        </header>
        <div className="px-4 py-4">{children}</div>
      </motion.div>
    </div>
  );
}
