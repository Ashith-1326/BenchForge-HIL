"use client";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { animate, motion, useMotionValue, useReducedMotion, type AnimationPlaybackControls } from "framer-motion";
import { EASE } from "@/components/ui";

/**
 * Top-edge route progress bar (2px, solid accent, scaleX only).
 * Starts on pointerdown on same-origin /app anchors (capture phase, plain
 * left clicks only), trickles toward 0.9, completes to 1 and fades when the
 * pathname changes. Reduced motion: instant show/hide, no trickle.
 */
export function RouteProgress() {
  const pathname = usePathname();
  const reduced = useReducedMotion();
  const scaleX = useMotionValue(0);
  const opacity = useMotionValue(0);
  const loadingRef = useRef(false);
  const controlsRef = useRef<AnimationPlaybackControls[]>([]);
  const safetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;

  useEffect(() => {
    const stopAll = () => {
      controlsRef.current.forEach((c) => c.stop());
      controlsRef.current = [];
      if (safetyRef.current) { clearTimeout(safetyRef.current); safetyRef.current = null; }
    };
    const reset = () => {
      loadingRef.current = false;
      opacity.set(0);
      scaleX.set(0);
    };
    const start = () => {
      stopAll();
      loadingRef.current = true;
      opacity.set(1);
      if (reducedRef.current) {
        scaleX.set(1);
      } else {
        scaleX.set(0.08);
        // Asymptotic trickle: fast to ~0.6, then creeps toward 0.9.
        controlsRef.current.push(animate(scaleX, 0.9, { duration: 7, ease: EASE }));
      }
      // If navigation never lands (cancelled, blocked), don't stick.
      safetyRef.current = setTimeout(() => { stopAll(); reset(); }, 12_000);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const anchor = (e.target as Element | null)?.closest?.("a[href]");
      if (!anchor) return;
      if (anchor.getAttribute("target") === "_blank" || anchor.hasAttribute("download")) return;
      let url: URL;
      try {
        url = new URL((anchor as HTMLAnchorElement).href, window.location.href);
      } catch { return; }
      if (url.origin !== window.location.origin) return;
      if (!url.pathname.startsWith("/app")) return;
      if (url.pathname === pathnameRef.current) return; // same page / hash jump
      start();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      stopAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loadingRef.current) return;
    controlsRef.current.forEach((c) => c.stop());
    controlsRef.current = [];
    if (safetyRef.current) { clearTimeout(safetyRef.current); safetyRef.current = null; }
    if (reducedRef.current) {
      loadingRef.current = false;
      opacity.set(0);
      scaleX.set(0);
      return;
    }
    const done = animate(scaleX, 1, { duration: 0.18, ease: EASE });
    controlsRef.current.push(done);
    void done.then(() => {
      const fade = animate(opacity, 0, { duration: 0.15, ease: EASE });
      controlsRef.current.push(fade);
      return fade.then(() => {
        loadingRef.current = false;
        scaleX.set(0);
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return (
    <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[70] h-[2px]">
      <motion.div className="h-full w-full origin-left bg-accent" style={{ scaleX, opacity }} />
    </div>
  );
}
