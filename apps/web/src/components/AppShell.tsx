"use client";
import { useEffect, useState, useTransition, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { useAuth } from "@/lib/auth-store";
import { API_URL } from "@/lib/api";
import { useBenches, useRuns } from "@/lib/queries";
import { runState } from "@/lib/types";
import { EASE, I, Icon } from "@/components/ui";
import { ThemeToggle } from "@/components/Providers";
import { CommandPalette } from "@/components/CommandPalette";
// CommandPalette listens for Cmd+K and the "benchforge:palette" window
// event dispatched by the telemetry-strip button.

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

const RAIL_KEY = "benchforge.rail";
const ROLLBACK_STATES = new Set(["FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD"]);

/**
 * Honest API round-trip: times a real authenticated GET /benches until
 * response headers arrive, every 15s. Returns null until first sample,
 * -1 when the request itself fails (network down / API unreachable).
 */
function useApiRtt(enabled: boolean): number | null {
  const [rtt, setRtt] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const probe = async () => {
      const token = useAuth.getState().accessToken;
      const t0 = performance.now();
      try {
        const res = await fetch(`${API_URL}/api/v1/benches`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          cache: "no-store",
        });
        const ms = Math.round(performance.now() - t0);
        void res.body?.cancel().catch(() => undefined);
        if (!cancelled) setRtt(ms);
      } catch {
        if (!cancelled) setRtt(-1);
      }
    };
    void probe();
    const id = setInterval(() => void probe(), 15_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [enabled]);
  return rtt;
}

const Divider = () => <span aria-hidden className="h-4 w-px shrink-0 bg-line" />;

function TelemetryStrip() {
  const benches = useBenches(15_000);
  const runs = useRuns("", 15_000);
  const rtt = useApiRtt(true);

  const list = benches.data ?? [];
  const live = list.filter((b) => b.status === "online" || b.status === "busy").length;
  const quarantined = list.filter((b) => b.status === "quarantined").length;
  const rollbacks = (runs.data ?? []).filter((r) => ROLLBACK_STATES.has(runState(r)));
  const firstRollback = rollbacks[0];

  const apiDown = benches.isError || rtt === -1;
  return (
    <div className="frost tnum sticky top-0 z-40 flex h-11 items-center gap-4 overflow-x-auto border-b border-line bg-panel px-4 text-[12px]">
      <span className="flex shrink-0 items-center gap-2 whitespace-nowrap">
        <span className="text-dim">Benches</span>
        {benches.isPending
          ? <span className="text-muted">—</span>
          : benches.isError
            ? <span className="text-bad">unreachable</span>
            : <span><span className="text-ink">{live}</span><span className="text-muted">/{list.length} live</span></span>}
        {quarantined > 0 && <span className="text-bad">{quarantined} quarantined</span>}
      </span>
      <Divider />
      <span className="flex shrink-0 items-center gap-2 whitespace-nowrap">
        <span aria-hidden className={`h-1.5 w-1.5 ${apiDown ? "bg-bad" : "bg-ok"}`} />
        <span className="text-dim">API</span>
        {apiDown
          ? <span className="text-bad">unreachable</span>
          : rtt === null
            ? <span className="text-muted">measuring…</span>
            : <span className="text-ink">{rtt} ms</span>}
      </span>
      {firstRollback && (
        <>
          <Divider />
          <Link href={`/app/runs/${firstRollback.id}`}
            className="ease-terminal flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-bad/60 px-2 py-1 text-bad transition-colors duration-150 hover:bg-panel2">
            <span aria-hidden className="h-1.5 w-1.5 bg-bad" />
            <span>Rollback in progress</span>
            <span className="text-dim">{runState(firstRollback).replaceAll("_", " ").toLowerCase()}</span>
            <span className="text-muted">{firstRollback.id.slice(0, 8)}</span>
            {rollbacks.length > 1 && <span className="text-dim">+{rollbacks.length - 1} more</span>}
          </Link>
        </>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2">
        <button
          aria-label="Open command palette"
          title="Command palette (Cmd+K)"
          onClick={() => window.dispatchEvent(new CustomEvent("benchforge:palette"))}
          className="ease-terminal flex items-center gap-2 rounded-lg border border-line px-2 py-1 text-dim transition-colors duration-150 hover:border-dim hover:text-ink">
          <Icon d={I.search} size={12} />
          <span className="hidden sm:inline">Search</span>
          <kbd className="tnum border border-line bg-panel2 px-1 text-[10px] leading-4 text-muted">Cmd K</kbd>
        </button>
        <ThemeToggle />
      </span>
    </div>
  );
}


/** Nav link: layoutId spring pill on the active item, useTransition pending
 * ping dot on the clicked item until the route commits. */
function NavLink({ href, label, icon, active, collapsed, mobile }: {
  href: string; label: string; icon: string; active: boolean;
  collapsed?: boolean; mobile?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const onClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || active) return;
    e.preventDefault();
    startTransition(() => router.push(href));
  };
  return (
    <Link href={href} onClick={onClick}
      title={collapsed ? label : undefined}
      aria-label={collapsed ? label : undefined}
      aria-current={active ? "page" : undefined}
      className={mobile
        ? `relative shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[12px] ${active ? "text-ink" : "text-dim"}`
        : `ease-terminal relative flex items-center gap-2.5 whitespace-nowrap px-3 py-[7px] text-[13px] transition-colors duration-150 ${collapsed ? "justify-center px-0" : ""} ${active ? "text-ink" : "text-dim hover:text-ink"}`}>
      {active && (
        <motion.span layoutId={mobile ? "bf-nav-active-mobile" : "bf-nav-active"} aria-hidden
          className="absolute inset-0 rounded-lg bg-panel2"
          transition={{ type: "spring", stiffness: 420, damping: 34, mass: 0.9 }} />
      )}
      {!mobile && <span className="relative shrink-0"><Icon d={icon} /></span>}
      {(!collapsed || mobile) && <span className="relative">{label}</span>}
      {pending && (
        <span aria-hidden className="relative ml-1 flex h-1.5 w-1.5 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-accent" />
        </span>
      )}
    </Link>
  );
}

/**
 * Persistent app chrome (rail + telemetry strip), mounted in the ROOT layout
 * above app/template.tsx so route transitions remount only the page plane —
 * the shell never flickers or loses state. Renders children bare on
 * non-/app routes (auth, splash).
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { hydrated, accessToken, user, org, clear } = useAuth();
  const [collapsed, setCollapsed] = useState(false);
  const [railReady, setRailReady] = useState(false);

  const inApp = pathname === "/app" || pathname.startsWith("/app/");
  useEffect(() => {
    if (inApp && hydrated && !accessToken) router.replace("/login");
  }, [inApp, hydrated, accessToken, router]);

  useEffect(() => {
    try { setCollapsed(localStorage.getItem(RAIL_KEY) === "collapsed"); } catch { /* storage unavailable */ }
    setRailReady(true);
  }, []);
  const toggleRail = () => {
    setCollapsed((c) => {
      try { localStorage.setItem(RAIL_KEY, c ? "expanded" : "collapsed"); } catch { /* storage unavailable */ }
      return !c;
    });
  };

  if (!inApp) return <>{children}</>;
  if (!hydrated || !accessToken) {
    return (
      <main className="flex min-h-screen items-center justify-center text-[13px] text-dim">
        <span className="tnum flex items-center gap-2">
          <span aria-hidden className="h-1.5 w-1.5 bg-accent" />Signing in…
        </span>
      </main>
    );
  }

  const signOut = () => { clear(); router.replace("/login"); };

  return (
    <div className="flex min-h-screen">
      <CommandPalette />
      <aside
        style={{ width: collapsed ? 56 : 220 }}
        className={`sticky top-0 hidden h-screen shrink-0 frost flex-col overflow-hidden border-r border-line bg-panel md:flex ${
          railReady ? "ease-terminal transition-[width] duration-200" : ""
        }`}>
        <div className={`flex items-start border-b border-line px-3 py-3 ${collapsed ? "flex-col items-center gap-2" : "justify-between"}`}>
          <div className="min-w-0">
            <div className="whitespace-nowrap font-mono text-[14px] font-semibold tracking-tight">
              {collapsed
                ? <>B<span className="text-accent">F</span></>
                : <><span className="bf-accent-cycle-text">BenchForge</span> <span className="text-dim">HIL</span></>}
            </div>
            {!collapsed && (
              <div className="mt-0.5 truncate text-[12px] text-dim">{org?.name ?? "—"} · {org?.slug}</div>
            )}
          </div>
          <button onClick={toggleRail}
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            title={collapsed ? "Expand navigation" : "Collapse navigation"}
            className="ease-terminal shrink-0 rounded-lg border border-line p-1 text-dim transition-colors duration-150 hover:border-dim hover:text-ink">
            <Icon d={collapsed ? I.chevR : I.chevL} size={13} />
          </button>
        </div>
        <nav aria-label="Primary" className="flex-1 overflow-y-auto py-2">
          {NAV.map((n) => (
            <NavLink key={n.href} href={n.href} label={n.label} icon={n.icon}
              collapsed={collapsed}
              active={n.exact ? pathname === n.href : pathname.startsWith(n.href)} />
          ))}
        </nav>
        <div className={`border-t border-line px-3 py-3 text-[12px] ${collapsed ? "flex flex-col items-center gap-2" : ""}`}>
          {!collapsed && (
            <>
              <div className="truncate font-medium">{user?.name ?? user?.email}</div>
              <div className="tnum text-dim">{user?.role}</div>
            </>
          )}
          <button onClick={signOut}
            aria-label="Sign out" title="Sign out"
            className={`ease-terminal flex items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-[12px] text-dim transition-colors duration-150 hover:border-dim hover:text-ink ${collapsed ? "" : "mt-2"}`}>
            <Icon d={I.signout} size={13} />
            {!collapsed && <span>Sign out</span>}
          </button>
        </div>
      </aside>
      <div className="min-w-0 flex-1">
        <header className="frost flex items-center gap-1 overflow-x-auto border-b border-line bg-panel px-3 py-2 md:hidden">
          <span className="mr-2 shrink-0 font-mono text-[13px] font-semibold">BF<span className="text-accent">.</span></span>
          {NAV.map((n) => (
            <NavLink key={n.href} href={n.href} label={n.label} icon={n.icon}
              collapsed={collapsed}
              active={n.exact ? pathname === n.href : pathname.startsWith(n.href)} />
          ))}
        </header>
        <TelemetryStrip />
        <main className="mx-auto w-full max-w-[1400px] px-4 py-5 sm:px-6">
          {children}
        </main>
      </div>
    </div>
  );
}
