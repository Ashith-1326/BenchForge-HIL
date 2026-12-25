"use client";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "framer-motion";

/**
 * Route entrance choreography. A template remounts on every navigation, so
 * this mount transition runs on each route change: opacity 0->1, y 14->0,
 * scale 0.992->1, 0.3s, ease [0.22, 1, 0.36, 1]. MissionStage (in
 * app/layout.tsx) owns only the exit crossfade of the previous page, and
 * the chrome (rail, telemetry strip) lives outside both, so it stays
 * persistent. Lives under /app rather than the root: a root template would
 * remount the whole app shell on navigation.
 */
export default function AppTemplate({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.992 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduced ? { duration: 0.01 } : { duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}
