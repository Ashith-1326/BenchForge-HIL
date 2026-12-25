"use client";
import { useEffect, useRef, useState } from "react";
import { useTelemetryStore } from "@/lib/useBenchTelemetry";
import type { TelemetryFrame } from "@/lib/types";
import { motion } from "framer-motion";
import { btn } from "./ui";

const SERIES = [
  { key: "loop_latency_ms", label: "loop latency", unit: "ms", colorVar: "--stream", digits: 2 },
  { key: "voltage_v", label: "voltage", unit: "V", colorVar: "--ok", digits: 2 },
  { key: "temp_c", label: "temp", unit: "°C", colorVar: "--warn", digits: 1 },
] as const;

export function TraceCanvas() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(false);
  const [windowSec, setWindowSec] = useState(30);
  const [scrubBack, setScrubBack] = useState(0); // seconds behind live edge
  const [latest, setLatest] = useState<TelemetryFrame | null>(null);
  const [hover, setHover] = useState<{ frac: number; frame: TelemetryFrame } | null>(null);
  const stateRef = useRef({ paused, windowSec, scrubBack, hoverFrac: null as number | null });
  stateRef.current = { paused, windowSec, scrubBack, hoverFrac: hover?.frac ?? null };
  const frozenRef = useRef<TelemetryFrame[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let raf = 0; let lastDraw = 0; let lastCount = -1;
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      // ~60fps ceiling; skip redraw when nothing changed while live
      if (now - lastDraw < 16) return;
      const { paused: p, windowSec: w, scrubBack: sb, hoverFrac } = stateRef.current;
      const all = useTelemetryStore.getState().frames;
      if (!p && sb === 0 && hoverFrac == null && all.length === lastCount) return;
      lastDraw = now; lastCount = all.length;
      if (p && frozenRef.current.length === 0) frozenRef.current = all;
      if (!p) frozenRef.current = [];
      const source = p ? frozenRef.current : all;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      if (canvas.width !== Math.round(rect.width * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
      }
      const W = canvas.width, H = canvas.height;
      const css = getComputedStyle(document.documentElement);
      const col = (v: string) => css.getPropertyValue(v).trim() || "#888";
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = col("--panel"); ctx.fillRect(0, 0, W, H);
      // grid
      ctx.strokeStyle = col("--line"); ctx.lineWidth = 1; ctx.globalAlpha = 0.55;
      for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(0, (H / 4) * i); ctx.lineTo(W, (H / 4) * i); ctx.stroke(); }
      for (let i = 1; i < 6; i++) { ctx.beginPath(); ctx.moveTo((W / 6) * i, 0); ctx.lineTo((W / 6) * i, H); ctx.stroke(); }
      ctx.globalAlpha = 1;
      if (source.length < 2) {
        ctx.fillStyle = col("--dim"); ctx.font = `${12 * dpr}px ui-monospace, monospace`;
        ctx.fillText("waiting for telemetry frames…", 14 * dpr, H / 2);
        return;
      }
      const endTs = source[source.length - 1]!.ts - sb;
      const startTs = endTs - w;
      const win = source.filter((f) => f.ts >= startTs && f.ts <= endTs + 0.001);
      const x = (ts: number) => ((ts - startTs) / w) * W;
      // fault markers
      for (const f of win) {
        if (!f.fault) continue;
        ctx.strokeStyle = col("--bad"); ctx.globalAlpha = 0.7;
        ctx.beginPath(); ctx.moveTo(x(f.ts), 0); ctx.lineTo(x(f.ts), H); ctx.stroke();
        ctx.globalAlpha = 1; ctx.fillStyle = col("--bad");
        ctx.font = `${10 * dpr}px ui-monospace, monospace`;
        ctx.fillText(f.fault, x(f.ts) + 4 * dpr, 14 * dpr);
      }
      for (const s of SERIES) {
        const vals = win.map((f) => f[s.key]);
        if (vals.length < 2) continue;
        let min = Math.min(...vals), max = Math.max(...vals);
        if (max - min < 1e-9) { max += 0.5; min -= 0.5; }
        const pad = (max - min) * 0.12; min -= pad; max += pad;
        ctx.strokeStyle = col(s.colorVar); ctx.lineWidth = 1.6 * dpr; ctx.beginPath();
        win.forEach((f, i) => {
          const px = x(f.ts), py = H - ((f[s.key] - min) / (max - min)) * H;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.stroke();
      }
      if (hoverFrac != null && win.length > 1) {
        const hx = hoverFrac * W;
        ctx.strokeStyle = col("--dim"); ctx.globalAlpha = 0.8; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, H); ctx.stroke(); ctx.globalAlpha = 1;
        const target = startTs + hoverFrac * w;
        const near = win.reduce((a, f) => (Math.abs(f.ts - target) < Math.abs(a.ts - target) ? f : a), win[0]!);
        for (const s of SERIES) {
          const vals = win.map((f) => f[s.key]);
          let min = Math.min(...vals), max = Math.max(...vals);
          if (max - min < 1e-9) { max += 0.5; min -= 0.5; }
          const pad = (max - min) * 0.12; min -= pad; max += pad;
          ctx.fillStyle = col(s.colorVar);
          ctx.beginPath();
          ctx.arc(x(near.ts), H - ((near[s.key] - min) / (max - min)) * H, 3 * dpr, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      const last = win[win.length - 1] ?? null;
      setLatest((prev) => (prev?.ts === last?.ts ? prev : last));
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const maxScrub = 240;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <button className={btn} onClick={() => setPaused((p) => !p)}>{paused ? "Resume" : "Pause"}</button>
        <span className="ml-2 text-[11px] text-dim">Window</span>
        {[10, 30, 60, 120].map((w) => (
          <button key={w} onClick={() => setWindowSec(w)} aria-pressed={windowSec === w}
            className={`${btn} tnum relative ${windowSec === w ? "text-accent" : ""}`}>
            {windowSec === w && <motion.span layoutId="trace-window" aria-hidden
              className="absolute inset-0 border border-accent"
              transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
            <span className="relative">{w}s</span>
          </button>
        ))}
        <span className="ml-2 text-[11px] text-dim">Scrub</span>
        <input type="range" min={0} max={maxScrub} step={1} value={scrubBack} aria-label="Scrub back in seconds"
          className="w-36 accent-[var(--accent)]"
          onChange={(e) => setScrubBack(Number(e.target.value))} />
        <span className="tnum text-xs text-dim">{scrubBack === 0 ? "Live" : `−${scrubBack}s`}</span>
        {scrubBack > 0 && <button className={btn} onClick={() => setScrubBack(0)}>Jump to live</button>}
      </div>
      <div className="relative">
        <canvas ref={canvasRef} className="block h-64 w-full" role="img"
          aria-label="Live telemetry trace: loop latency, voltage, temperature"
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            const frames = useTelemetryStore.getState().frames;
            if (frames.length < 2) return;
            const endTs = frames[frames.length - 1]!.ts - scrubBack;
            const target = endTs - windowSec + frac * windowSec;
            const frame = frames.reduce((a, f) => (Math.abs(f.ts - target) < Math.abs(a.ts - target) ? f : a), frames[0]!);
            setHover({ frac, frame });
          }}
          onPointerLeave={() => setHover(null)} />
        {hover && (
          <div className="tnum pointer-events-none absolute top-2 border border-line bg-panel/95 px-2 py-1.5 text-[11px] backdrop-blur-sm"
            style={{ left: `min(calc(${(hover.frac * 100).toFixed(1)}% + 10px), calc(100% - 150px))` }}>
            <div className="text-dim">{new Date(hover.frame.ts * 1000).toLocaleTimeString(undefined, { hour12: false })}</div>
            {SERIES.map((s) => (
              <div key={s.key}><span className="mr-1.5 inline-block h-2 w-2" style={{ background: `var(${s.colorVar})` }} />
                {s.label} {hover.frame[s.key].toFixed(s.digits)} {s.unit}</div>
            ))}
            {hover.frame.fault && <div className="text-bad">Fault: {hover.frame.fault}</div>}
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 border-t border-line px-4 py-2 text-xs">
        {SERIES.map((s) => (
          <span key={s.key} className="tnum">
            <span className="mr-1.5 inline-block h-2 w-2" style={{ background: `var(${s.colorVar})` }} />
            {s.label}{" "}
            <strong>{latest ? latest[s.key].toFixed(s.digits) : "—"} {s.unit}</strong>
          </span>
        ))}
        <span className="tnum text-dim">bus err {latest ? latest.bus_error_rate.toFixed(4) : "—"}</span>
        <span className="tnum text-dim">watchdog {latest ? `${Math.round(latest.watchdog_age_ms)}ms` : "—"}</span>
        <span className="tnum text-dim">current {latest ? `${latest.current_a.toFixed(2)}A` : "—"}</span>
        {latest?.fault && <span className="tnum font-semibold text-bad">Fault: {latest.fault}</span>}
      </div>
    </div>
  );
}
