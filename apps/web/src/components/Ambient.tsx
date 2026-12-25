"use client";
import { useEffect, useRef } from "react";
import { useAmbient, type FleetHealth } from "@/lib/ambient-store";

const HEALTH_VAR: Record<FleetHealth, string> = {
  nominal: "var(--stream)", warning: "var(--warn)", rollback: "var(--bad)",
};

/** Engineered ambient layer: blueprint dot matrix, drifting scanline,
 *  cursor spotlight, status-reactive corner vignette. Transform/opacity only. */
export function Ambient() {
  const health = useAmbient((s) => s.health);
  const spotRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0; let x = -600; let y = -600;
    const onMove = (e: PointerEvent) => {
      x = e.clientX; y = e.clientY;
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        spotRef.current?.style.setProperty(
          "background",
          `radial-gradient(520px circle at ${x}px ${y}px, color-mix(in srgb, var(--stream) 6%, transparent), transparent 70%)`,
        );
      });
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => { window.removeEventListener("pointermove", onMove); cancelAnimationFrame(raf); };
  }, []);

  const color = HEALTH_VAR[health];
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
      <div className="absolute inset-0" style={{
        backgroundImage: "radial-gradient(circle, var(--grid) 1px, transparent 1px)",
        backgroundSize: "24px 24px",
      }} />
      <div ref={spotRef} className="absolute inset-0" />
      <div className="ambient-scanline absolute inset-x-0 top-0 h-px" style={{ background: "var(--grid)" }} />
      <div className={`absolute inset-0 ${health === "nominal" ? "ambient-breathe" : "ambient-pulse"}`}
        style={{
          background:
            `radial-gradient(560px circle at 0% 0%, color-mix(in srgb, ${color} ${health === "nominal" ? 5 : 11}%, transparent), transparent 65%),` +
            `radial-gradient(560px circle at 100% 100%, color-mix(in srgb, ${color} ${health === "nominal" ? 4 : 9}%, transparent), transparent 65%)`,
          transition: "background 0.8s ease",
        }} />
    </div>
  );
}
