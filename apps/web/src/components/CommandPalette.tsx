"use client";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useQuery } from "@tanstack/react-query";
import { downloadJson, get, post } from "@/lib/api";
import { ago, shortId } from "@/lib/format";
import { asList, runState, type Bench, type Run } from "@/lib/types";
import { Chip, I, Icon } from "./ui";
import { QuarantineDrawer } from "./QuarantineDrawer";

const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];
const MUTED = "text-[var(--muted,#555C69)]";
const SEARCH_ICON = "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.3-4.3";

const NAV = [
  { href: "/app", label: "Overview", icon: I.grid },
  { href: "/app/benches", label: "Benches", icon: I.bench },
  { href: "/app/runs", label: "Runs", icon: I.run },
  { href: "/app/suites", label: "Suites", icon: I.suite },
  { href: "/app/firmware", label: "Firmware", icon: I.fw },
  { href: "/app/integrations", label: "Integrations", icon: I.plug },
  { href: "/app/billing", label: "Billing", icon: I.card },
  { href: "/app/audit", label: "Audit", icon: I.audit },
] as const;

interface Item {
  key: string;
  group: string;
  title: string;
  titleMono?: boolean;
  sub?: string;
  keywords: string;
  icon: string;
  chip?: string;
  rightText?: string;
  activate: () => void;
}

/** Every whitespace token must appear in the haystack; title hits rank first. */
function matchScore(item: Item, tokens: string[]): number | null {
  const title = item.title.toLowerCase();
  const haystack = `${title} ${item.sub ?? ""} ${item.keywords}`.toLowerCase();
  for (const t of tokens) if (!haystack.includes(t)) return null;
  const first = tokens[0] ?? "";
  if (title.startsWith(first)) return 0;
  if (title.includes(first)) return 1;
  return 2;
}

const byRecent = (a: Run, b: Run) =>
  String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));

/**
 * Self-contained command palette. Mount once in the app layout; opens on
 * Cmd/Ctrl+K or a `benchforge:palette` window CustomEvent (top strip button).
 * Benches and runs are only fetched while open, sharing the ["benches"] and
 * ["runs", ""] query caches with the rest of the app.
 */
export function CommandPalette() {
  const router = useRouter();
  const reduced = useReducedMotion();
  const uid = useId().replace(/:/g, "");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [bundlePendingId, setBundlePendingId] = useState<string | null>(null);
  const [drawerBench, setDrawerBench] = useState<Bench | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);
  openRef.current = open;
  const openGenRef = useRef(0);
  const drawerOpenRef = useRef(false);
  drawerOpenRef.current = drawerOpen;

  const benchesQ = useQuery({
    queryKey: ["benches"],
    queryFn: async () => asList<Bench>(await get("/benches")),
    enabled: open,
  });
  const runsQ = useQuery({
    queryKey: ["runs", ""],
    queryFn: async () => asList<Run>(await get("/runs")),
    enabled: open,
  });

  const openPalette = useCallback(() => {
    if (drawerOpenRef.current || openRef.current) return;
    prevFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement : null;
    setQuery("");
    setSelected(0);
    setActionError(null);
    openGenRef.current += 1;
    setOpen(true);
  }, []);

  const closePalette = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) prevFocusRef.current?.focus();
    prevFocusRef.current = null;
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (openRef.current) closePalette();
        else openPalette();
      }
    };
    const onEvent = () => openPalette();
    window.addEventListener("keydown", onKey);
    window.addEventListener("benchforge:palette", onEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("benchforge:palette", onEvent);
    };
  }, [openPalette, closePalette]);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  const navigate = useCallback((href: string) => {
    closePalette(false);
    router.push(href);
  }, [closePalette, router]);

  const exportBundle = useCallback(async (run: Run) => {
    if (bundlePendingId) return;
    const gen = openGenRef.current;
    setBundlePendingId(run.id);
    setActionError(null);
    const filename = `benchforge-run-${shortId(run.id)}-bundle.json`;
    try {
      try {
        await downloadJson(`/runs/${run.id}/bundle`, filename);
      } catch {
        await post(`/runs/${run.id}/bundle/generate`);
        await downloadJson(`/runs/${run.id}/bundle`, filename);
      }
      if (openGenRef.current === gen && openRef.current) closePalette();
    } catch (e) {
      setActionError(`Bundle export failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBundlePendingId(null);
    }
  }, [bundlePendingId, closePalette]);

  const benches = useMemo(() => benchesQ.data ?? [], [benchesQ.data]);
  const runs = useMemo(() => [...(runsQ.data ?? [])].sort(byRecent), [runsQ.data]);
  const searching = query.trim().length > 0;

  const groups = useMemo(() => {
    const benchName = new Map(benches.map((b) => [b.id, b.name]));
    const candidates: { label: string; meta?: string; items: Item[] }[] = [];

    const quarantined = benches.filter((b) => b.status === "quarantined");
    if (quarantined.length > 0) {
      candidates.push({
        label: "Actions",
        items: quarantined.map((b) => ({
          key: `release-${b.id}`,
          group: "Actions",
          title: `Release quarantine — ${b.name}`,
          sub: b.quarantine_reason?.trim() || "Hold to confirm in the drawer",
          keywords: `release quarantine unquarantine ${b.name} ${b.id} ${b.status}`,
          icon: I.warn,
          chip: b.status,
          activate: () => {
            setDrawerBench(b);
            setDrawerOpen(true);
            closePalette(false); // drawer takes focus; do not restore underneath it
          },
        })),
      });
    }

    const benchCap = searching ? 24 : 8;
    candidates.push({
      label: "Benches",
      meta: benches.length > benchCap ? `${benchCap} of ${benches.length}` : undefined,
      items: benches.slice(0, benchCap).map((b) => ({
        key: `bench-${b.id}`,
        group: "Benches",
        title: b.name,
        sub: [b.location, b.adapter_type, shortId(b.id)].filter(Boolean).join(" · "),
        keywords: `bench ${b.name} ${b.id} ${b.status} ${b.location ?? ""} ${b.adapter_type ?? ""}`,
        icon: I.bench,
        chip: b.status,
        activate: () => navigate(`/app/benches/${b.id}`),
      })),
    });

    const runCap = searching ? 24 : 8;
    candidates.push({
      label: "Recent runs",
      meta: runs.length > runCap ? `${runCap} of ${runs.length}` : undefined,
      items: runs.slice(0, runCap).map((r) => {
        const state = runState(r);
        return {
          key: `run-${r.id}`,
          group: "Recent runs",
          title: `Run ${shortId(r.id)}`,
          titleMono: true,
          sub: [benchName.get(r.bench_id), ago(r.created_at), r.trigger]
            .filter(Boolean).join(" · "),
          keywords: `run ${r.id} ${state} ${benchName.get(r.bench_id) ?? ""} ${r.trigger ?? ""}`,
          icon: I.run,
          chip: state,
          activate: () => navigate(`/app/runs/${r.id}`),
        };
      }),
    });

    candidates.push({
      label: "Go to",
      items: NAV.map((n) => ({
        key: `nav-${n.href}`,
        group: "Go to",
        title: n.label,
        sub: n.href,
        keywords: `go to page ${n.label} ${n.href}`,
        icon: n.icon,
        activate: () => navigate(n.href),
      })),
    });

    const exportRuns = runs.slice(0, searching ? 12 : 5);
    if (exportRuns.length > 0) {
      candidates.push({
        label: "Export signed bundle",
        items: exportRuns.map((r) => {
          const state = runState(r);
          const pending = bundlePendingId === r.id;
          return {
            key: `bundle-${r.id}`,
            group: "Export signed bundle",
            title: `Export bundle — run ${shortId(r.id)}`,
            sub: [benchName.get(r.bench_id), ago(r.created_at)].filter(Boolean).join(" · "),
            keywords: `export signed bundle download run ${r.id} ${state}`,
            icon: I.download,
            chip: pending ? undefined : state,
            rightText: pending ? "Preparing…" : undefined,
            activate: () => void exportBundle(r),
          };
        }),
      });
    }

    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return candidates.filter((g) => g.items.length > 0);
    return candidates
      .map((g) => ({
        ...g,
        items: g.items
          .map((item) => ({ item, score: matchScore(item, tokens) }))
          .filter((x): x is { item: Item; score: number } => x.score !== null)
          .sort((a, b) => a.score - b.score)
          .map((x) => x.item),
      }))
      .filter((g) => g.items.length > 0);
  }, [benches, runs, query, searching, bundlePendingId, navigate, exportBundle, closePalette]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const indexedGroups = useMemo(() => {
    let i = -1;
    return groups.map((g) => ({
      ...g,
      items: g.items.map((item) => ({ item, index: (i += 1) })),
    }));
  }, [groups]);

  useEffect(() => {
    if (selected >= flat.length) setSelected(Math.max(0, flat.length - 1));
  }, [flat.length, selected]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector(`#${uid}-opt-${selected}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, selected, uid]);

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length === 0) return;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setSelected((s) => (s + delta + flat.length) % flat.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      flat[selected]?.activate();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closePalette();
    } else if (e.key === "Home") {
      e.preventDefault();
      setSelected(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setSelected(Math.max(0, flat.length - 1));
    } else if (e.key === "Tab") {
      e.preventDefault(); // listbox pattern: focus stays on the input
    }
  };

  const loading = benchesQ.isLoading || runsQ.isLoading;
  const loadError = benchesQ.error ?? runsQ.error;

  return (
    <>
      <AnimatePresence>
        {open && (
          <div className="fixed inset-0 z-[60]" role="presentation">
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              transition={{ duration: reduced ? 0 : 0.18, ease: EASE }}
              className="scrim absolute inset-0"
              onClick={() => closePalette()}
              aria-hidden
            />
            <div className="pointer-events-none relative flex justify-center px-4 pt-[12vh]">
              <motion.div
                role="dialog" aria-modal="true" aria-label="Command palette"
                initial={{ opacity: 0, y: reduced ? 0 : -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: reduced ? 0 : -6 }}
                transition={{ duration: reduced ? 0 : 0.22, ease: EASE }}
                className="frost pop pointer-events-auto w-full max-w-[640px] overflow-hidden rounded-2xl border border-line bg-panel"
              >
                <div className="flex items-center gap-2.5 border-b border-line px-3.5">
                  <span className="shrink-0 text-dim"><Icon d={SEARCH_ICON} size={16} /></span>
                  <input
                    ref={inputRef} value={query}
                    onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
                    onKeyDown={onInputKeyDown}
                    placeholder="Search benches, runs, pages and actions"
                    aria-label="Search benches, runs, pages and actions"
                    role="combobox" aria-expanded="true" aria-autocomplete="list"
                    aria-controls={`${uid}-listbox`}
                    aria-activedescendant={flat.length > 0 ? `${uid}-opt-${selected}` : undefined}
                    className="min-w-0 flex-1 bg-transparent py-3 text-[15px] text-ink placeholder:text-dim"
                  />
                  <kbd className={`shrink-0 border border-line px-1.5 py-0.5 font-mono text-[11px] ${MUTED}`}>
                    Esc
                  </kbd>
                </div>

                {(loading || loadError) && (
                  <div className="flex items-center justify-between gap-3 border-b border-line px-3.5 py-2 text-xs">
                    {loadError ? (
                      <>
                        <span className="text-bad">
                          Could not load benches and runs. Navigation still works.
                        </span>
                        <button
                          type="button" className="shrink-0 font-medium text-ink hover:text-accent"
                          onClick={() => {
                            void benchesQ.refetch();
                            void runsQ.refetch();
                            inputRef.current?.focus();
                          }}
                        >
                          Retry
                        </button>
                      </>
                    ) : (
                      <span className="text-dim">Loading benches and runs…</span>
                    )}
                  </div>
                )}

                <div
                  ref={listRef} id={`${uid}-listbox`} role="listbox" aria-label="Results"
                  className="max-h-[min(52vh,480px)] overflow-y-auto overscroll-contain py-1.5"
                >
                  {flat.length === 0 ? (
                    <div className="px-3.5 py-8 text-center text-sm text-dim">
                      {searching
                        ? <>No matches for <span className="font-mono text-ink">{query.trim()}</span>.
                            Try a bench name, run id or page.</>
                        : "Nothing to show yet. Benches and runs appear here once they exist."}
                    </div>
                  ) : indexedGroups.map((group) => (
                    <div key={group.label} role="group" aria-label={group.label}>
                      <div className="flex items-baseline justify-between px-3.5 pb-1 pt-2.5">
                        <span className={`text-[11px] font-medium ${MUTED}`}>{group.label}</span>
                        {group.meta && !searching && (
                          <span className={`tnum font-mono text-[11px] ${MUTED}`}>{group.meta}</span>
                        )}
                      </div>
                      {group.items.map(({ item, index: i }) => {
                        const isSelected = i === selected;
                        return (
                          <div
                            key={item.key} id={`${uid}-opt-${i}`}
                            role="option" aria-selected={isSelected}
                            onMouseMove={() => { if (!isSelected) setSelected(i); }}
                            onMouseDown={(e) => { e.preventDefault(); item.activate(); }}
                            className="relative flex cursor-pointer items-center gap-2.5 px-3.5 py-2"
                          >
                            {isSelected && (
                              <motion.div
                                layoutId="palette-selection" aria-hidden
                                transition={{ duration: reduced ? 0 : 0.18, ease: EASE }}
                                className="absolute inset-0 rounded-lg bg-panel2"
                              >
                                <span className="absolute inset-y-0 left-0 w-0.5 bg-accent" />
                              </motion.div>
                            )}
                            <span className={`relative shrink-0 ${isSelected ? "text-ink" : "text-dim"}`}>
                              <Icon d={item.icon} size={15} />
                            </span>
                            <span className="relative min-w-0 flex-1">
                              <span className={`block truncate text-sm text-ink ${item.titleMono ? "tnum font-mono text-[13px]" : ""}`}>
                                {item.title}
                              </span>
                              {item.sub && (
                                <span className="block truncate text-xs text-dim">{item.sub}</span>
                              )}
                            </span>
                            {item.rightText && (
                              <span className="tnum relative shrink-0 font-mono text-[11px] text-dim">
                                {item.rightText}
                              </span>
                            )}
                            {item.chip && (
                              <span className="relative shrink-0"><Chip value={item.chip} /></span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>

                {actionError && (
                  <div role="alert" className="border-t border-line px-3.5 py-2 text-xs text-bad">
                    {actionError}
                  </div>
                )}

                <footer className={`flex items-center justify-between gap-3 border-t border-line px-3.5 py-2 font-mono text-[11px] ${MUTED}`}>
                  <span>↑↓ navigate · Enter open · Esc close</span>
                  {searching && <span className="tnum">{flat.length} results</span>}
                </footer>
              </motion.div>
            </div>
          </div>
        )}
      </AnimatePresence>

      {drawerBench && (
        <QuarantineDrawer
          open={drawerOpen}
          benchId={drawerBench.id}
          benchName={drawerBench.name}
          quarantineReason={drawerBench.quarantine_reason}
          onClose={() => setDrawerOpen(false)}
          onReleased={() => { /* drawer invalidates ["benches"]; close follows */ }}
        />
      )}
    </>
  );
}

export default CommandPalette;
