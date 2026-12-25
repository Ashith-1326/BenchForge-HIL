"use client";
import { useEffect, useRef, useState } from "react";
import { useAmbient, type FleetHealth } from "@/lib/ambient-store";

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb | null {
  const m = hex.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1] ?? "0", 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * Ambient layer: one fixed canvas behind the content plane (z-0; Providers
 * wraps children in relative z-10). Dot matrix at ~5% opacity plus a slowly
 * drifting calibration crosshair. Pointer velocity nudges the whole field
 * through a critically damped spring. Tint shifts only on warning (amber)
 * or rollback (red); nominal stays muted ink. Pauses when the tab is
 * hidden, renders nothing under prefers-reduced-motion, ~30fps.
 */
export function Ambient() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const healthRef = useRef<FleetHealth>("nominal");
  const [reduced, setReduced] = useState(false);

  useEffect(() => useAmbient.subscribe((s) => { healthRef.current = s.health; }), []);
  useEffect(() => {
    healthRef.current = useAmbient.getState().health;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (reduced) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let palette: Record<FleetHealth, Rgb> = {
      nominal: [85, 92, 105], warning: [234, 179, 8], rollback: [239, 68, 68],
    };
    let monoFont = "9px ui-monospace, monospace";
    const readPalette = () => {
      const css = getComputedStyle(document.documentElement);
      palette = {
        nominal: hexToRgb(css.getPropertyValue("--muted")) ?? palette.nominal,
        warning: hexToRgb(css.getPropertyValue("--warn")) ?? palette.warning,
        rollback: hexToRgb(css.getPropertyValue("--bad")) ?? palette.rollback,
      };
      const fam = css.getPropertyValue("--font-mono").trim();
      if (fam) monoFont = `9px ${fam}`;
    };
    readPalette();
    const themeObserver = new MutationObserver(readPalette);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    let w = 0, h = 0, dpr = 1;
    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    window.addEventListener("resize", resize);

    // Pointer velocity -> spring offset (critically damped, k=70, c=2*sqrt(k)).
    let px = -9999, py = -9999, lastPx = -9999, lastPy = -9999, lastMove = 0;
    let velX = 0, velY = 0;
    let offX = 0, offY = 0, offVelX = 0, offVelY = 0;
    const onMove = (e: PointerEvent) => {
      const now = performance.now();
      if (lastPx > -9000 && now > lastMove) {
        const dt = Math.max(now - lastMove, 1) / 1000;
        const ivx = (e.clientX - lastPx) / dt;
        const ivy = (e.clientY - lastPy) / dt;
        velX += (ivx - velX) * 0.35;
        velY += (ivy - velY) * 0.35;
      }
      px = e.clientX; py = e.clientY;
      lastPx = px; lastPy = py; lastMove = now;
    };
    window.addEventListener("pointermove", onMove, { passive: true });

    const tint: Rgb = [...palette.nominal];
    let raf = 0, running = true, lastFrame = 0, lastT = performance.now();

    const draw = (t: number) => {
      const dt = Math.min((t - lastT) / 1000, 0.05);
      lastT = t;

      // Ease tint toward the health target (slow, ~1.2s settle).
      const target = palette[healthRef.current];
      const k = 1 - Math.exp(-dt * 2.5);
      tint[0] += (target[0] - tint[0]) * k;
      tint[1] += (target[1] - tint[1]) * k;
      tint[2] += (target[2] - tint[2]) * k;
      const [r, g, b] = tint.map(Math.round);
      const health = healthRef.current;
      const dotAlpha = health === "rollback" ? 0.07 : health === "warning" ? 0.06 : 0.05;

      // Spring the field offset toward a velocity-derived target (max 7px),
      // decaying pointer velocity so the field settles back to rest.
      const decay = Math.exp(-dt * 3);
      velX *= decay; velY *= decay;
      const clamp = (v: number) => Math.max(-7, Math.min(7, v));
      const tx = clamp(velX * 0.008), ty = clamp(velY * 0.008);
      const stiff = 70, damp = 2 * Math.sqrt(stiff);
      offVelX += ((tx - offX) * stiff - offVelX * damp) * dt;
      offVelY += ((ty - offY) * stiff - offVelY * damp) * dt;
      offX += offVelX * dt; offY += offVelY * dt;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // Dot matrix, 24px pitch; dots near the pointer brighten slightly.
      const pitch = 24;
      const startX = ((offX % pitch) + pitch) % pitch;
      const startY = ((offY % pitch) + pitch) % pitch;
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      for (let x = startX; x <= w; x += pitch) {
        for (let y = startY; y <= h; y += pitch) {
          const dx = x - px, dy = y - py;
          const d2 = dx * dx + dy * dy;
          const boost = d2 < 25600 ? (1 - Math.sqrt(d2) / 160) * 0.05 : 0;
          ctx.globalAlpha = dotAlpha + boost;
          ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
        }
      }

      // Drifting calibration crosshair on a slow lissajous path.
      const cx = w * (0.74 + 0.055 * Math.sin(t * 0.00006)) + offX * 1.6;
      const cy = h * (0.3 + 0.085 * Math.cos(t * 0.000083)) + offY * 1.6;
      const R = 26, tick = 7;
      ctx.globalAlpha = health === "nominal" ? 0.1 : 0.14;
      ctx.strokeStyle = `rgb(${r},${g},${b})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.moveTo(cx - R - tick, cy); ctx.lineTo(cx - R + tick, cy);
      ctx.moveTo(cx + R - tick, cy); ctx.lineTo(cx + R + tick, cy);
      ctx.moveTo(cx, cy - R - tick); ctx.lineTo(cx, cy - R + tick);
      ctx.moveTo(cx, cy + R - tick); ctx.lineTo(cx, cy + R + tick);
      ctx.stroke();
      ctx.globalAlpha = health === "nominal" ? 0.16 : 0.22;
      ctx.fillRect(cx - 1, cy - 1, 2, 2);
      ctx.globalAlpha = 0.32;
      ctx.font = monoFont;
      ctx.fillText(`x ${String(Math.round(cx)).padStart(4, "0")}  y ${String(Math.round(cy)).padStart(4, "0")}`,
        cx + R + 10, cy + 3);
      ctx.globalAlpha = 1;
    };

    const loop = (t: number) => {
      if (!running) return;
      raf = requestAnimationFrame(loop);
      if (t - lastFrame < 33) return; // ~30fps
      lastFrame = t;
      draw(t);
    };
    const onVis = () => {
      running = !document.hidden;
      cancelAnimationFrame(raf);
      if (running) { lastT = performance.now(); raf = requestAnimationFrame(loop); }
    };
    raf = requestAnimationFrame(loop);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      running = false;
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      themeObserver.disconnect();
    };
  }, [reduced]);

  if (reduced) return null;
  return (
    <canvas ref={canvasRef} aria-hidden
      className="pointer-events-none fixed inset-0 z-0 h-full w-full" />
  );
}
