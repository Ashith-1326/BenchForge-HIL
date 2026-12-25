"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { useTelemetryStore } from "@/lib/useBenchTelemetry";
import type { TelemetryFrame } from "@/lib/types";

/**
 * Bench oscilloscope. Frames are copied out of the telemetry store into
 * Float32Array ring buffers and drawn from a locked rAF loop — React state
 * only changes for controls, hover and a 4 Hz legend readout, never per frame.
 */

const CAP = 4800; // matches the telemetry store ring (~4 min at 20 Hz)
const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];
const DEFAULT_TRIGGER_MS = 30; // p99 loop-latency SLA threshold

interface Channel {
  key: "loop_latency_ms" | "voltage_v" | "temp_c";
  tag: string;
  label: string;
  unit: string;
  colorVar: string;
  fallback: string;
  digits: number;
  lo: number;
  hi: number;
}
const CHANNELS: Channel[] = [
  { key: "loop_latency_ms", tag: "CH1", label: "Loop latency", unit: "ms", colorVar: "--stream", fallback: "#0891B2", digits: 2, lo: 0, hi: 40 },
  { key: "voltage_v", tag: "CH2", label: "Rail voltage", unit: "V", colorVar: "--ok-vivid", fallback: "#10B981", digits: 2, lo: 9, hi: 13.5 },
  { key: "temp_c", tag: "CH3", label: "Temperature", unit: "°C", colorVar: "--warn", fallback: "#D97706", digits: 1, lo: 20, hi: 90 },
];

interface Snapshot {
  ts: number;
  values: [number, number, number];
  busErrorRate: number;
  watchdogAgeMs: number;
  currentA: number;
  fault: string | null;
}

/** Fixed-capacity ring: ts in Float64 (epoch precision), channels in Float32. */
class Ring {
  ts = new Float64Array(CAP);
  data = CHANNELS.map(() => new Float32Array(CAP));
  aux = [new Float32Array(CAP), new Float32Array(CAP), new Float32Array(CAP)]; // bus err, watchdog, current
  fault: (string | null)[] = new Array<string | null>(CAP).fill(null);
  head = 0;
  count = 0;
  lastTs = -Infinity;

  reset() { this.head = 0; this.count = 0; this.lastTs = -Infinity; }
  at(logical: number) { return (this.head + logical) % CAP; }
  tsAt(logical: number) { return this.ts[this.at(logical)] ?? 0; }

  private push(f: TelemetryFrame) {
    let i: number;
    if (this.count < CAP) { i = this.at(this.count); this.count += 1; }
    else { i = this.head; this.head = (this.head + 1) % CAP; }
    this.ts[i] = f.ts;
    CHANNELS.forEach((c, ci) => { this.data[ci]![i] = f[c.key]; });
    this.aux[0]![i] = f.bus_error_rate;
    this.aux[1]![i] = f.watchdog_age_ms;
    this.aux[2]![i] = f.current_a;
    this.fault[i] = f.fault ?? null;
    this.lastTs = f.ts;
  }

  /** Append only frames newer than what the ring already holds. */
  sync(frames: TelemetryFrame[]) {
    if (frames.length === 0) { if (this.count > 0) this.reset(); return; }
    const last = frames[frames.length - 1]!;
    if (last.ts < this.lastTs) this.reset(); // bench switch / clock reset
    let lo = 0, hi = frames.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid]!.ts <= this.lastTs) lo = mid + 1; else hi = mid;
    }
    for (let i = lo; i < frames.length; i += 1) this.push(frames[i]!);
  }

  /** First logical index with ts >= target (count if none). */
  lowerBound(target: number) {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.tsAt(mid) < target) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  snapshot(logical: number): Snapshot {
    const i = this.at(logical);
    return {
      ts: this.ts[i] ?? 0,
      values: [this.data[0]![i] ?? 0, this.data[1]![i] ?? 0, this.data[2]![i] ?? 0],
      busErrorRate: this.aux[0]![i] ?? 0,
      watchdogAgeMs: this.aux[1]![i] ?? 0,
      currentA: this.aux[2]![i] ?? 0,
      fault: this.fault[i] ?? null,
    };
  }
}

interface View {
  paused: boolean;
  frozenBase: number | null; // end-of-window anchor captured on pause
  windowSec: number;
  scrubBack: number;
  triggerMs: number;
  cursorA: number | null; // fractions of the plot width, screen-relative like a real scope
  cursorB: number | null;
  hoverFrac: number | null;
  hoverYFrac: number | null;
  dirty: boolean;
}

const toolBtn =
  "border border-line bg-panel2 px-2 py-1 font-mono text-[11px] leading-none text-dim transition-colors hover:border-dim hover:text-ink active:translate-y-px disabled:pointer-events-none disabled:opacity-40";

const fmtDelta = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(3)} s` : `${ms.toFixed(1)} ms`;

export function OscilloscopeCanvas({ className = "" }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<Ring | null>(null);
  ringRef.current ??= new Ring();
  const viewRef = useRef<View>({
    paused: false, frozenBase: null, windowSec: 30, scrubBack: 0,
    triggerMs: DEFAULT_TRIGGER_MS, cursorA: null, cursorB: null,
    hoverFrac: null, hoverYFrac: null, dirty: true,
  });
  const plotRef = useRef({ x: 8, y: 18, w: 100, h: 100, latLo: 0, latHi: 40 });
  const dragRef = useRef<"trigger" | "cursorA" | "cursorB" | null>(null);
  const reduced = useReducedMotion();
  const reducedRef = useRef(false);
  reducedRef.current = Boolean(reduced);

  // Low-frequency UI mirrors of the view (controls/readouts only).
  const [paused, setPausedUi] = useState(false);
  const [windowSec, setWindowSecUi] = useState(30);
  const [scrubBack, setScrubBackUi] = useState(0);
  const [triggerMs, setTriggerMsUi] = useState(DEFAULT_TRIGGER_MS);
  const [cursors, setCursorsUi] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [hover, setHover] = useState<{ frac: number; snap: Snapshot } | null>(null);
  const [legend, setLegend] = useState<Snapshot | null>(null);

  const syncUi = useCallback(() => {
    const v = viewRef.current;
    setPausedUi(v.paused);
    setWindowSecUi(v.windowSec);
    setScrubBackUi(v.scrubBack);
    setTriggerMsUi(v.triggerMs);
    setCursorsUi({ a: v.cursorA, b: v.cursorB });
  }, []);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (syncTimer.current) clearTimeout(syncTimer.current); }, []);
  const syncUiThrottled = useCallback(() => {
    if (syncTimer.current) return;
    syncTimer.current = setTimeout(() => { syncTimer.current = null; syncUi(); }, 90);
  }, [syncUi]);

  const setPaused = useCallback((next: boolean) => {
    const v = viewRef.current;
    v.paused = next;
    v.frozenBase = next ? ringRef.current!.lastTs : null;
    v.dirty = true;
    syncUi();
  }, [syncUi]);

  const setWindowSec = useCallback((sec: number) => {
    viewRef.current.windowSec = Math.min(240, Math.max(2, sec));
    viewRef.current.dirty = true;
    syncUi();
  }, [syncUi]);

  const setScrubBack = useCallback((sec: number) => {
    viewRef.current.scrubBack = Math.min(240, Math.max(0, sec));
    viewRef.current.dirty = true;
    syncUi();
  }, [syncUi]);

  const clearCursors = useCallback(() => {
    viewRef.current.cursorA = null;
    viewRef.current.cursorB = null;
    viewRef.current.dirty = true;
    syncUi();
  }, [syncUi]);

  /* ------------------------------ draw loop ------------------------------ */
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const ring = ringRef.current!;
    const view = viewRef.current;

    let cssW = 0, cssH = 0, dpr = 1;
    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      cssW = Math.max(1, rect.width);
      cssH = Math.max(1, rect.height);
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      view.dirty = true;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);

    // Theme colors from CSS vars, cached; refreshed on theme class change.
    const FALLBACK: Record<string, string> = {
      "--bg": "#F7F8FC", "--panel": "rgba(255,255,255,0.78)", "--line": "rgba(15,23,42,0.09)", "--ink": "#0F172A",
      "--dim": "#475569", "--muted": "#64748B", "--stream": "#0891B2", "--ok-vivid": "#10B981",
      "--warn": "#D97706", "--bad": "#E11D48",
    };
    let colors: Record<string, string> = { ...FALLBACK };
    let colorsAt = 0;
    const readColors = () => {
      const css = getComputedStyle(document.documentElement);
      const next: Record<string, string> = {};
      for (const k of Object.keys(FALLBACK)) next[k] = css.getPropertyValue(k).trim() || FALLBACK[k]!;
      if (!css.getPropertyValue("--muted").trim()) next["--muted"] = next["--dim"]!;
      colors = next;
      colorsAt = performance.now();
      view.dirty = true;
    };
    readColors();
    const mo = new MutationObserver(readColors);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });

    let raf = 0;
    let lastDraw = 0;
    let lastDrawnTs = -Infinity;
    let lastLegendAt = 0;
    let legendTs = -Infinity;

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      // Locked frame rate: 60 fps, 15 fps under prefers-reduced-motion.
      const interval = reducedRef.current ? 1000 / 15 : 1000 / 60;
      if (now - lastDraw < interval - 1) return;

      ring.sync(useTelemetryStore.getState().frames);
      if (!view.dirty && (view.paused || ring.lastTs === lastDrawnTs)) return;
      lastDraw = now;
      view.dirty = false;
      lastDrawnTs = ring.lastTs;
      if (now - colorsAt > 4000) readColors();

      const plot = { x: 8, y: 20, w: Math.max(10, cssW - 16), h: Math.max(10, cssH - 40) };
      const endTs = (view.paused && view.frozenBase != null && Number.isFinite(view.frozenBase)
        ? view.frozenBase : ring.lastTs) - view.scrubBack;
      const startTs = endTs - view.windowSec;
      const x = (ts: number) => plot.x + ((ts - startTs) / view.windowSec) * plot.w;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = colors["--bg"]!;
      ctx.fillRect(0, 0, cssW, cssH);
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = colors["--panel"]!;
      ctx.fillRect(plot.x, plot.y, plot.w, plot.h);
      ctx.globalAlpha = 1;

      // Graticule: 10 x 8 divisions, brighter center cross, minor ticks.
      ctx.lineWidth = 1;
      for (let i = 0; i <= 10; i += 1) {
        const gx = plot.x + (plot.w / 10) * i;
        ctx.strokeStyle = colors["--line"]!;
        ctx.globalAlpha = i === 5 ? 0.95 : 0.5;
        ctx.beginPath(); ctx.moveTo(gx, plot.y); ctx.lineTo(gx, plot.y + plot.h); ctx.stroke();
      }
      for (let i = 0; i <= 8; i += 1) {
        const gy = plot.y + (plot.h / 8) * i;
        ctx.strokeStyle = colors["--line"]!;
        ctx.globalAlpha = i === 4 ? 0.95 : 0.5;
        ctx.beginPath(); ctx.moveTo(plot.x, gy); ctx.lineTo(plot.x + plot.w, gy); ctx.stroke();
      }
      ctx.globalAlpha = 0.8;
      ctx.strokeStyle = colors["--dim"]!;
      for (let i = 1; i < 50; i += 1) {
        if (i % 5 === 0) continue;
        const tx = plot.x + (plot.w / 50) * i;
        ctx.beginPath(); ctx.moveTo(tx, plot.y + plot.h / 2 - 3); ctx.lineTo(tx, plot.y + plot.h / 2 + 3); ctx.stroke();
      }
      for (let i = 1; i < 40; i += 1) {
        if (i % 5 === 0) continue;
        const ty = plot.y + (plot.h / 40) * i;
        ctx.beginPath(); ctx.moveTo(plot.x + plot.w / 2 - 3, ty); ctx.lineTo(plot.x + plot.w / 2 + 3, ty); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = colors["--line"]!;
      ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);

      // Time axis labels.
      ctx.fillStyle = colors["--muted"]!;
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textBaseline = "top";
      for (let i = 0; i <= 4; i += 1) {
        const back = view.scrubBack + view.windowSec * (1 - i / 4);
        const text = back < 0.05 ? "now" : `-${back % 1 === 0 ? back.toFixed(0) : back.toFixed(1)}s`;
        ctx.textAlign = i === 0 ? "left" : i === 4 ? "right" : "center";
        ctx.fillText(text, plot.x + (plot.w / 4) * i, plot.y + plot.h + 5);
      }

      const i0 = ring.lowerBound(startTs);
      const i1 = Math.min(ring.count, ring.lowerBound(endTs + 0.001));
      const visible = i1 - i0;

      // Per-channel scales: fixed baseline, expanded only if data exceeds it.
      const scales = CHANNELS.map((c, ci) => {
        let lo = c.lo, hi = c.hi;
        for (let i = i0; i < i1; i += 1) {
          const v = ring.data[ci]![ring.at(i)]!;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        if (ci === 0) { // keep the trigger level on-screen
          hi = Math.max(hi, view.triggerMs * 1.12);
          lo = Math.min(lo, view.triggerMs * 0.88);
        }
        const pad = (hi - lo) * 0.04;
        return { lo: lo - pad, hi: hi + pad };
      });
      plotRef.current = { ...plot, latLo: scales[0]!.lo, latHi: scales[0]!.hi };
      const yFor = (ci: number, v: number) => {
        const s = scales[ci]!;
        return plot.y + plot.h - ((v - s.lo) / (s.hi - s.lo)) * plot.h;
      };

      if (visible < 2) {
        ctx.fillStyle = colors["--dim"]!;
        ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(
          ring.count === 0 ? "Waiting for telemetry frames…" : "No frames in this window — scrub back or jump to live.",
          plot.x + 12, plot.y + plot.h / 2 - 6);
      } else {
        // Fault markers: vertical tick per fault frame, label on run start.
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        let prevFault: string | null = null;
        for (let i = i0; i < i1; i += 1) {
          const f = ring.fault[ring.at(i)] ?? null;
          if (f) {
            const fx = x(ring.tsAt(i));
            ctx.strokeStyle = colors["--bad"]!;
            ctx.globalAlpha = f === prevFault ? 0.3 : 0.65;
            ctx.beginPath(); ctx.moveTo(fx, plot.y); ctx.lineTo(fx, plot.y + plot.h); ctx.stroke();
            ctx.globalAlpha = 1;
            if (f !== prevFault) {
              ctx.fillStyle = colors["--bad"]!;
              ctx.textAlign = fx > plot.x + plot.w - 90 ? "right" : "left";
              ctx.fillText(f, fx + (ctx.textAlign === "left" ? 4 : -4), plot.y + 4);
            }
          }
          prevFault = f;
        }

        // Waveforms, clipped to the plot.
        ctx.save();
        ctx.beginPath();
        ctx.rect(plot.x, plot.y, plot.w, plot.h);
        ctx.clip();
        CHANNELS.forEach((c, ci) => {
          ctx.strokeStyle = colors[c.colorVar] ?? c.fallback;
          ctx.lineWidth = 1.5;
          ctx.lineJoin = reducedRef.current ? "miter" : "round";
          ctx.beginPath();
          let pen = false;
          let prevTs = 0;
          for (let i = i0; i < i1; i += 1) {
            const ts = ring.tsAt(i);
            const px = x(ts);
            const py = yFor(ci, ring.data[ci]![ring.at(i)]!);
            if (!pen || ts - prevTs > 1.5) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            pen = true;
            prevTs = ts;
          }
          ctx.stroke();
        });
        ctx.restore();

        // Latency scale labels (trigger channel).
        ctx.fillStyle = colors["--stream"]!;
        ctx.globalAlpha = 0.85;
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(`${scales[0]!.hi.toFixed(0)} ms`, plot.x + 5, plot.y + 4);
        ctx.fillText(`${scales[0]!.lo.toFixed(0)}`, plot.x + 5, plot.y + plot.h - 14);
        ctx.globalAlpha = 1;
      }

      // Trigger level (draggable).
      const trigY = yFor(0, view.triggerMs);
      ctx.strokeStyle = colors["--stream"]!;
      ctx.globalAlpha = 0.75;
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(plot.x, trigY); ctx.lineTo(plot.x + plot.w, trigY); ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
      const trigLabel = `T ${view.triggerMs.toFixed(1)} ms`;
      const tw = ctx.measureText(trigLabel).width;
      ctx.fillStyle = colors["--bg"]!;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(plot.x + plot.w - tw - 10, trigY - 14, tw + 6, 12);
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors["--stream"]!;
      ctx.textAlign = "right";
      ctx.fillText(trigLabel, plot.x + plot.w - 6, trigY - 12);

      // Measurement cursors A/B + Δt bracket.
      const cursorX = (frac: number) => plot.x + frac * plot.w;
      const drawCursor = (frac: number | null, name: string, dashed: boolean) => {
        if (frac == null) return;
        const cx = cursorX(frac);
        ctx.strokeStyle = colors["--ink"]!;
        ctx.globalAlpha = 0.65;
        ctx.setLineDash(dashed ? [2, 3] : []);
        ctx.beginPath(); ctx.moveTo(cx, plot.y); ctx.lineTo(cx, plot.y + plot.h); ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        ctx.fillStyle = colors["--ink"]!;
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.fillText(name, cx, plot.y - 14);
      };
      drawCursor(view.cursorA, "A", false);
      drawCursor(view.cursorB, "B", true);
      if (view.cursorA != null && view.cursorB != null) {
        const ax = cursorX(view.cursorA), bx = cursorX(view.cursorB);
        const by = plot.y - 6;
        ctx.strokeStyle = colors["--dim"]!;
        ctx.beginPath();
        ctx.moveTo(ax, by); ctx.lineTo(bx, by);
        ctx.moveTo(ax, by - 3); ctx.lineTo(ax, by + 3);
        ctx.moveTo(bx, by - 3); ctx.lineTo(bx, by + 3);
        ctx.stroke();
        ctx.fillStyle = colors["--ink"]!;
        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.fillText(`Δt ${fmtDelta(Math.abs(view.cursorB - view.cursorA) * view.windowSec * 1000)}`,
          (ax + bx) / 2, by - 13);
      }

      // Hover crosshair + channel dots at the nearest frame.
      if (view.hoverFrac != null && visible >= 2) {
        const hx = cursorX(view.hoverFrac);
        ctx.strokeStyle = colors["--muted"]!;
        ctx.globalAlpha = 0.7;
        ctx.beginPath(); ctx.moveTo(hx, plot.y); ctx.lineTo(hx, plot.y + plot.h); ctx.stroke();
        if (view.hoverYFrac != null) {
          const hy = plot.y + view.hoverYFrac * plot.h;
          ctx.beginPath(); ctx.moveTo(plot.x, hy); ctx.lineTo(plot.x + plot.w, hy); ctx.stroke();
        }
        ctx.globalAlpha = 1;
        const target = startTs + view.hoverFrac * view.windowSec;
        const near = Math.min(i1 - 1, Math.max(i0, ring.lowerBound(target)));
        const cand = near > i0 && Math.abs(ring.tsAt(near - 1) - target) < Math.abs(ring.tsAt(near) - target)
          ? near - 1 : near;
        CHANNELS.forEach((c, ci) => {
          ctx.fillStyle = colors[c.colorVar] ?? c.fallback;
          ctx.beginPath();
          ctx.arc(x(ring.tsAt(cand)), yFor(ci, ring.data[ci]![ring.at(cand)]!), 3, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      // Legend readout at 4 Hz from the last visible frame (freezes on pause).
      if (visible >= 1 && now - lastLegendAt > 250) {
        const snap = ring.snapshot(i1 - 1);
        if (snap.ts !== legendTs) {
          legendTs = snap.ts;
          lastLegendAt = now;
          setLegend(snap);
        }
      }
    };
    raf = requestAnimationFrame(draw);

    // Wheel zoom (non-passive so the page does not scroll); shift+wheel scrubs.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey) {
        view.scrubBack = Math.min(240, Math.max(0, view.scrubBack + e.deltaY * 0.05));
      } else {
        view.windowSec = Math.min(240, Math.max(2, view.windowSec * Math.exp(e.deltaY * 0.0012)));
      }
      view.dirty = true;
      syncUiThrottled();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [syncUiThrottled]);

  /* ----------------------------- pointer ----------------------------- */
  const posOf = (e: React.PointerEvent) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const plot = plotRef.current;
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    return {
      px, py,
      frac: Math.min(1, Math.max(0, (px - plot.x) / plot.w)),
      yFrac: Math.min(1, Math.max(0, (py - plot.y) / plot.h)),
    };
  };
  const triggerY = () => {
    const plot = plotRef.current;
    const v = viewRef.current;
    return plot.y + plot.h - ((v.triggerMs - plot.latLo) / (plot.latHi - plot.latLo)) * plot.h;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const v = viewRef.current;
    const { px, py, frac } = posOf(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (Math.abs(py - triggerY()) <= 7) {
      dragRef.current = "trigger";
    } else if (v.cursorA == null) {
      v.cursorA = frac; dragRef.current = "cursorA";
    } else if (v.cursorB == null) {
      v.cursorB = frac; dragRef.current = "cursorB";
    } else {
      const plot = plotRef.current;
      const distA = Math.abs(px - (plot.x + v.cursorA * plot.w));
      const distB = Math.abs(px - (plot.x + v.cursorB * plot.w));
      dragRef.current = distA <= distB ? "cursorA" : "cursorB";
      if (dragRef.current === "cursorA") v.cursorA = frac; else v.cursorB = frac;
    }
    v.dirty = true;
    syncUi();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const v = viewRef.current;
    const plot = plotRef.current;
    const { py, frac, yFrac } = posOf(e);
    const drag = dragRef.current;
    if (drag === "trigger") {
      v.triggerMs = Math.max(0, Math.round((plot.latHi - yFrac * (plot.latHi - plot.latLo)) * 10) / 10);
      v.dirty = true;
      syncUiThrottled();
      return;
    }
    if (drag === "cursorA" || drag === "cursorB") {
      if (drag === "cursorA") v.cursorA = frac; else v.cursorB = frac;
      v.hoverFrac = frac;
      v.hoverYFrac = yFrac;
      v.dirty = true;
      syncUiThrottled();
      return;
    }
    // Hover: crosshair in the draw loop, tooltip state only on frame change.
    v.hoverFrac = frac;
    v.hoverYFrac = yFrac;
    v.dirty = true;
    e.currentTarget.style.cursor = Math.abs(py - triggerY()) <= 7 ? "ns-resize" : "crosshair";
    const ring = ringRef.current!;
    if (ring.count < 2) return;
    const endTs = (v.paused && v.frozenBase != null && Number.isFinite(v.frozenBase)
      ? v.frozenBase : ring.lastTs) - v.scrubBack;
    const target = endTs - v.windowSec + frac * v.windowSec;
    const near = Math.min(ring.count - 1, Math.max(0, ring.lowerBound(target)));
    const cand = near > 0 && Math.abs(ring.tsAt(near - 1) - target) < Math.abs(ring.tsAt(near) - target)
      ? near - 1 : near;
    const snap = ring.snapshot(cand);
    setHover((prev) => (prev && prev.snap.ts === snap.ts && Math.abs(prev.frac - frac) < 0.01
      ? prev : { frac, snap }));
  };

  const endPointer = () => {
    dragRef.current = null;
    syncUi();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const v = viewRef.current;
    const step = e.shiftKey ? 5 : 1;
    if (e.key === " ") { e.preventDefault(); setPaused(!v.paused); }
    else if (e.key === "ArrowUp") { e.preventDefault(); v.triggerMs += step; v.dirty = true; syncUi(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); v.triggerMs = Math.max(0, v.triggerMs - step); v.dirty = true; syncUi(); }
    else if (e.key === "+" || e.key === "=") setWindowSec(v.windowSec / 1.25);
    else if (e.key === "-" || e.key === "_") setWindowSec(v.windowSec * 1.25);
    else if (e.key === "c" || e.key === "C") clearCursors();
    else if (e.key === "l" || e.key === "L") setScrubBack(0);
  };

  const deltaMs = cursors.a != null && cursors.b != null
    ? Math.abs(cursors.b - cursors.a) * windowSec * 1000 : null;
  const cursorOffset = (frac: number) => -((1 - frac) * windowSec + scrubBack);

  return (
    <div className={className}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line px-3 py-2">
        <button type="button" className={toolBtn} aria-pressed={paused}
          onClick={() => setPaused(!paused)}>
          {paused ? "Resume" : "Pause"}
        </button>
        <span className="ml-1 font-mono text-[11px] text-muted">Window</span>
        {[10, 30, 60, 120].map((w) => (
          <button key={w} type="button" onClick={() => setWindowSec(w)} aria-pressed={Math.round(windowSec) === w}
            className={`${toolBtn} relative ${Math.round(windowSec) === w ? "text-accent" : ""}`}>
            {Math.round(windowSec) === w && (
              <motion.span layoutId="scope-window" aria-hidden
                className="pointer-events-none absolute inset-0 border border-accent"
                transition={{ duration: 0.3, ease: EASE }} />
            )}
            <span className="relative">{w}s</span>
          </button>
        ))}
        <span className="tnum font-mono text-[11px] text-dim">{windowSec.toFixed(windowSec < 10 ? 1 : 0)}s window</span>
        <span className="ml-1 font-mono text-[11px] text-muted">Scrub</span>
        <input type="range" min={0} max={240} step={1} value={Math.round(scrubBack)}
          aria-label="Scrub back in seconds" className="w-28 accent-[var(--accent)]"
          onChange={(e) => setScrubBack(Number(e.target.value))} />
        <span className="tnum font-mono text-[11px] text-dim">
          {scrubBack < 0.5 ? "Live" : `-${Math.round(scrubBack)}s`}
        </span>
        {scrubBack >= 0.5 && (
          <button type="button" className={toolBtn} onClick={() => setScrubBack(0)}>Jump to live</button>
        )}
        <span className="tnum ml-auto font-mono text-[11px] text-stream">Trig {triggerMs.toFixed(1)} ms</span>
        <button type="button" className={toolBtn} disabled={cursors.a == null && cursors.b == null}
          onClick={clearCursors}>
          Clear cursors
        </button>
      </div>

      {/* Scope face */}
      <div ref={wrapRef} className="relative h-72 w-full lg:h-80">
        <canvas ref={canvasRef} tabIndex={0} role="img"
          aria-label="Oscilloscope: loop latency, rail voltage and temperature. Space pauses, arrow keys move the trigger level, plus and minus zoom, C clears cursors, L jumps to live. Click to place cursors A and B, drag the trigger line, scroll to zoom."
          className="block h-full w-full touch-none"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={() => {
            if (!dragRef.current) {
              viewRef.current.hoverFrac = null;
              viewRef.current.hoverYFrac = null;
              viewRef.current.dirty = true;
              setHover(null);
            }
          }}
          onKeyDown={onKeyDown} />
        {paused && (
          <span className="tnum pointer-events-none absolute right-3 top-2 border border-warn/60 bg-panel px-1.5 py-0.5 font-mono text-[11px] text-warn">
            Paused
          </span>
        )}
        {hover && (
          <div className="tnum pointer-events-none absolute top-2 border border-line bg-panel px-2 py-1.5 font-mono text-[11px] leading-relaxed"
            style={{ left: `min(calc(${(hover.frac * 100).toFixed(1)}% + 12px), calc(100% - 168px))` }}>
            <div className="text-dim">
              {new Date(hover.snap.ts * 1000).toLocaleTimeString(undefined, { hour12: false })}
            </div>
            {CHANNELS.map((c, ci) => (
              <div key={c.key}>
                <span className="mr-1.5 inline-block h-2 w-2" style={{ background: `var(${c.colorVar})` }} />
                {c.tag} {c.label} {hover.snap.values[ci]!.toFixed(c.digits)} {c.unit}
              </div>
            ))}
            {hover.snap.fault && <div className="text-bad">Fault: {hover.snap.fault}</div>}
          </div>
        )}
      </div>

      {/* Legend + readouts */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line px-3 py-2 font-mono text-[11px]">
        {CHANNELS.map((c, ci) => (
          <span key={c.key} className="tnum">
            <span className="mr-1.5 inline-block h-2 w-2" style={{ background: `var(${c.colorVar})` }} />
            <span className="text-dim">{c.tag} {c.label}</span>{" "}
            <span className="text-ink">{legend ? legend.values[ci]!.toFixed(c.digits) : "—"} {c.unit}</span>{" "}
            <span className="text-muted">scale {c.lo}–{c.hi} {c.unit}</span>
          </span>
        ))}
        <span className="tnum">
          <span className="mr-1.5 inline-block h-2 w-2 bg-bad" />
          <span className="text-dim">Fault</span>
          {legend?.fault && <span className="ml-1.5 text-bad">{legend.fault}</span>}
        </span>
        <span className="tnum text-dim">Bus err {legend ? legend.busErrorRate.toFixed(4) : "—"}</span>
        <span className="tnum text-dim">Watchdog {legend ? `${Math.round(legend.watchdogAgeMs)} ms` : "—"}</span>
        <span className="tnum text-dim">Current {legend ? `${legend.currentA.toFixed(2)} A` : "—"}</span>
        <span className="tnum ml-auto text-ink" aria-live="off">
          {deltaMs != null
            ? <>Δt {fmtDelta(deltaMs)}{deltaMs > 0 && <span className="text-dim"> · {(1000 / deltaMs).toFixed(2)} Hz</span>}</>
            : cursors.a != null
              ? <span className="text-dim">A {cursorOffset(cursors.a).toFixed(2)} s — click to place B</span>
              : <span className="text-muted">Click trace to place cursors</span>}
        </span>
      </div>
    </div>
  );
}
