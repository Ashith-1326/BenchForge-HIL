"use client";
import { useEffect, useRef, useState } from "react";
import { useAmbient } from "@/lib/ambient-store";

/**
 * Bright ambient backdrop: slow color-cycle aurora wash + editorial dot
 * matrix + soft cursor spotlight (rAF-throttled, CSS vars --px/--py).
 * Fixed, behind everything (-z-10), pointer-events none. A faint crimson /
 * amber edge appears only while a bench is in fault/rollback or warning.
 * prefers-reduced-motion freezes the wash (CSS) and disables the spotlight.
 */
export function ColorCycleBackdrop() {
  const rootRef = useRef<HTMLDivElement>(null);
  const health = useAmbient((s) => s.health);
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (reduced) return;
    const el = rootRef.current;
    if (!el) return;
    let raf = 0;
    let x = -9999, y = -9999, queued = false;
    const apply = () => {
      queued = false;
      el.style.setProperty("--px", `${x}px`);
      el.style.setProperty("--py", `${y}px`);
    };
    const onMove = (e: PointerEvent) => {
      x = e.clientX; y = e.clientY;
      if (!queued) { queued = true; raf = requestAnimationFrame(apply); }
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(raf);
    };
  }, [reduced]);

  return (
    <div ref={rootRef} aria-hidden
      className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-bg">
      <div className="bf-aurora-wash blur-3xl" />
      <div className="bf-dot-matrix" />
      {!reduced && <div className="bf-spotlight" />}
      <div className="bf-health-edge" data-health={health} />
    </div>
  );
}
