"use client";
import { useContext, useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion, type Variants } from "framer-motion";
// Internal Next module: the layout-router context is what makes the exiting
// page render new-route content unless frozen. Verified present in Next 15.5
// (node_modules/next/dist/shared/lib/app-router-context.shared-runtime).
import { LayoutRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { EASE } from "@/components/ui";

/** Container for page-level stagger: children enter 24ms apart. */
export const stageContainer: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.024 } },
};
/** Single staggered item; pair with stageContainer or pass custom={i}. */
export const stageItem: Variants = {
  hidden: { opacity: 0, y: 6 },
  show: (i?: number) => ({
    opacity: 1, y: 0,
    transition: { duration: 0.24, ease: EASE, delay: (typeof i === "number" ? i : 0) * 0.024 },
  }),
  exit: { opacity: 0, transition: { duration: 0.12, ease: EASE } },
};

/**
 * Freezes the router context captured on first render so an exiting page
 * keeps rendering its own route content while AnimatePresence holds it.
 */
function FrozenRouter({ children }: { children: ReactNode }) {
  const context = useContext(LayoutRouterContext);
  const frozen = useRef(context).current;
  return (
    <LayoutRouterContext.Provider value={frozen}>{children}</LayoutRouterContext.Provider>
  );
}

/**
 * Content-plane route transition. Mounted once in app/layout.tsx around
 * {children} so the chrome (rail, telemetry strip) never unmounts; only the
 * page plane cross-fades out; app/template.tsx owns the entrance
 * (opacity/y/scale) so the two never double-animate.
 * app/template.tsx is a pass-through: a template remounts per navigation,
 * which would destroy AnimatePresence state and kill exit animations.
 */
export function MissionStage({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const reduced = useReducedMotion();
  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={pathname}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduced
          ? { opacity: 0, transition: { duration: 0.01 } }
          : { opacity: 0, y: -4, transition: { duration: 0.14, ease: EASE } }}
        transition={reduced ? { duration: 0.01 } : { duration: 0.18, ease: EASE }}
      >
        <FrozenRouter>{children}</FrozenRouter>
      </motion.div>
    </AnimatePresence>
  );
}
