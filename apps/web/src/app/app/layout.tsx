import type { ReactNode } from "react";

/* Chrome lives in the root layout (AppShell) above app/template.tsx so it
 * persists across navigations; this segment layout is a pass-through. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
