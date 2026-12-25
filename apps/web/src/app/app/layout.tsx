"use client";
import { useEffect, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useAuth } from "@/lib/auth-store";
import { I, Icon } from "@/components/ui";
import { ThemeToggle } from "@/components/Providers";

const NAV = [
  { href: "/app", label: "Overview", icon: I.grid, exact: true },
  { href: "/app/benches", label: "Benches", icon: I.bench },
  { href: "/app/runs", label: "Runs", icon: I.run },
  { href: "/app/suites", label: "Suites", icon: I.suite },
  { href: "/app/firmware", label: "Firmware", icon: I.fw },
  { href: "/app/integrations", label: "Integrations", icon: I.plug },
  { href: "/app/billing", label: "Billing", icon: I.card },
  { href: "/app/audit", label: "Audit", icon: I.audit },
];

export default function AppLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { hydrated, accessToken, user, org, clear } = useAuth();
  const reduced = useReducedMotion();

  useEffect(() => {
    if (hydrated && !accessToken) router.replace("/login");
  }, [hydrated, accessToken, router]);

  if (!hydrated || !accessToken) {
    return <main className="flex min-h-screen items-center justify-center text-sm text-dim">
      <span className="tnum animate-pulse">Signing in…</span>
    </main>;
  }
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-52 shrink-0 flex-col border-r border-line bg-panel/90 backdrop-blur-md md:flex">
        <div className="border-b border-line px-4 py-4">
          <div className="font-mono font-semibold tracking-tight">
            Bench<span className="text-accent">Forge</span> <span className="text-dim">HIL</span>
          </div>
          <div className="mt-0.5 truncate text-xs text-dim">{org?.name ?? "—"} · {org?.slug}</div>
        </div>
        <nav className="flex-1 py-2">
          {NAV.map((n) => {
            const active = n.exact ? pathname === n.href : pathname.startsWith(n.href);
            return (
              <Link key={n.href} href={n.href}
                className={`relative flex items-center gap-2.5 px-4 py-2 text-sm ${active ? "text-ink" : "text-dim hover:text-ink"}`}>
                {active && <motion.span layoutId="nav-indicator"
                  className="absolute inset-y-0 left-0 w-0.5 bg-accent"
                  transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
                {active && <motion.span layoutId="nav-bg" className="absolute inset-0 bg-panel2"
                  transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
                <span className="relative"><Icon d={n.icon} /></span>
                <span className="relative">{n.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-line px-4 py-3 text-xs">
          <div className="truncate font-medium">{user?.name ?? user?.email}</div>
          <div className="tnum text-dim">{user?.role}</div>
          <div className="mt-2 flex gap-2">
            <ThemeToggle />
            <button className="border border-line px-2 py-1 text-xs text-dim hover:text-ink"
              onClick={() => { clear(); router.replace("/login"); }}>Sign out</button>
          </div>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-40 flex items-center gap-1 overflow-x-auto border-b border-line bg-panel/90 px-3 py-2 backdrop-blur-md md:hidden">
          <span className="mr-2 font-mono text-sm font-semibold">BF<span className="text-accent">.</span></span>
          {NAV.map((n) => {
            const active = n.exact ? pathname === n.href : pathname.startsWith(n.href);
            return <Link key={n.href} href={n.href}
              className={`relative whitespace-nowrap px-2 py-1 text-xs ${active ? "text-ink" : "text-dim"}`}>
              {active && <motion.span layoutId="nav-bg-mobile" className="absolute inset-0 bg-panel2"
                transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
              <span className="relative">{n.label}</span></Link>;
          })}
          <span className="ml-auto"><ThemeToggle /></span>
        </header>
        <AnimatePresence mode="wait" initial={false}>
          <motion.main key={pathname} className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.995 }}
            animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.998 }}
            transition={{ duration: reduced ? 0.01 : 0.22, ease: [0.22, 1, 0.36, 1] }}>
            {children}
          </motion.main>
        </AnimatePresence>
      </div>
    </div>
  );
}
