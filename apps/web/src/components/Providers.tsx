"use client";
import { useEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "framer-motion";
import { useAuth } from "@/lib/auth-store";

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { staleTime: 5_000, retry: 1, refetchOnWindowFocus: false } },
  }));
  const hydrate = useAuth((s) => s.hydrate);
  useEffect(() => {
    hydrate();
    const saved = localStorage.getItem("benchforge.theme");
    const dark = saved ? saved === "dark" : true; // dark-first
    document.documentElement.classList.toggle("dark", dark);
  }, [hydrate]);
  return (
    <QueryClientProvider client={client}>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </QueryClientProvider>
  );
}
export function ThemeToggle() {
  const [dark, setDark] = useState(true);
  useEffect(() => { setDark(document.documentElement.classList.contains("dark")); }, []);
  return (
    <button aria-label="Toggle theme" title="Toggle theme"
      className="border border-line px-2 py-1 text-xs text-dim hover:text-ink"
      onClick={() => {
        const next = !document.documentElement.classList.contains("dark");
        document.documentElement.classList.toggle("dark", next);
        localStorage.setItem("benchforge.theme", next ? "dark" : "light");
        setDark(next);
      }}>
      {dark ? "LIGHT" : "DARK"}
    </button>
  );
}
