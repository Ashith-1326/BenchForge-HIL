"use client";
import { useEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "framer-motion";
import { useAuth } from "@/lib/auth-store";
import { ColorCycleBackdrop } from "./motion/ColorCycleBackdrop";
import { RouteMotionBar } from "./motion/RouteMotionBar";

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { staleTime: 5_000, retry: 1, refetchOnWindowFocus: false } },
  }));
  const hydrate = useAuth((s) => s.hydrate);
  useEffect(() => {
    hydrate();
    const saved = localStorage.getItem("benchforge.theme");
    const dark = saved === "dark"; // bright default
    document.documentElement.classList.toggle("dark", dark);
  }, [hydrate]);
  return (
    <QueryClientProvider client={client}>
      <MotionConfig reducedMotion="user"><ColorCycleBackdrop /><RouteMotionBar /><div className="relative z-10">{children}</div></MotionConfig>
    </QueryClientProvider>
  );
}
export function ThemeToggle() {
  const [dark, setDark] = useState(false);
  useEffect(() => { setDark(document.documentElement.classList.contains("dark")); }, []);
  return (
    <button aria-label="Toggle theme" title="Toggle theme"
      className="ease-terminal rounded-lg border border-line bg-panel px-2 py-1 text-xs text-dim transition-colors duration-150 hover:text-ink"
      onClick={() => {
        const next = !document.documentElement.classList.contains("dark");
        document.documentElement.classList.toggle("dark", next);
        localStorage.setItem("benchforge.theme", next ? "dark" : "light");
        setDark(next);
      }}>
      {dark ? "Light" : "Dark"}
    </button>
  );
}
