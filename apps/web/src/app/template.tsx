"use client";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "framer-motion";

/**
 * Route entrance: remounts on every navigation, so each route visibly
 * animates in (opacity 0->1, y 14->0, scale 0.992->1, 0.34s).
 * The app chrome (rail, telemetry strip) is mounted in the root layout
 * ABOVE this template, so it never remounts or flickers.
 */
export default function Template({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.992 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduced ? { duration: 0.01 } : { duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}
