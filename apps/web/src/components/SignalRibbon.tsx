"use client";
import { useEffect, useRef } from "react";

/** Low-opacity oscilloscope ribbon. Canvas only; pauses when tab hidden;
 *  static single frame under prefers-reduced-motion. Decorative. */
export function SignalRibbon({ className = "" }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current; if (!canvas) return;
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0; let running = true;
    const draw = (t: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0) return;
      if (canvas.width !== Math.round(rect.width * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
      }
      const W = canvas.width, H = canvas.height;
      const css = getComputedStyle(document.documentElement);
      ctx.clearRect(0, 0, W, H);
      const traces = [
        { color: css.getPropertyValue("--stream").trim(), amp: 0.30, freq: 0.011, speed: 0.00045, alpha: 0.5 },
        { color: css.getPropertyValue("--ok").trim(), amp: 0.18, freq: 0.017, speed: -0.0003, alpha: 0.32 },
      ];
      for (const tr of traces) {
        ctx.strokeStyle = tr.color; ctx.globalAlpha = tr.alpha; ctx.lineWidth = 1.2 * dpr;
        ctx.beginPath();
        for (let px = 0; px <= W; px += 3 * dpr) {
          const ph = px * tr.freq / dpr + t * tr.speed;
          const y = H / 2 + Math.sin(ph) * H * tr.amp + Math.sin(ph * 2.7 + 1.3) * H * tr.amp * 0.35;
          if (px === 0) ctx.moveTo(px, y); else ctx.lineTo(px, y);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };
    const loop = (t: number) => { if (!running) return; draw(t); raf = requestAnimationFrame(loop); };
    const onVis = () => {
      running = !document.hidden && !reduced;
      cancelAnimationFrame(raf);
      if (running) raf = requestAnimationFrame(loop);
    };
    if (reduced) draw(0); else raf = requestAnimationFrame(loop);
    document.addEventListener("visibilitychange", onVis);
    return () => { running = false; cancelAnimationFrame(raf); document.removeEventListener("visibilitychange", onVis); };
  }, []);
  return <canvas ref={ref} aria-hidden className={`pointer-events-none absolute inset-0 h-full w-full ${className}`} />;
}
