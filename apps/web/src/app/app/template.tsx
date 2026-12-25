import type { ReactNode } from "react";

/**
 * Pass-through by design. A template remounts on every navigation, so the
 * AnimatePresence that drives exit animations cannot live here — it lives in
 * MissionStage, mounted once in app/layout.tsx around {children}, keeping
 * the chrome persistent and animating only the content plane.
 */
export default function AppTemplate({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
