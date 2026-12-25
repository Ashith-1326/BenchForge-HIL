"use client";
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { post } from "@/lib/api";
import { Chip, I, Icon, btn, input, label } from "./ui";

export interface QuarantineDrawerProps {
  open: boolean;
  benchId: string;
  benchName: string;
  quarantineReason?: string | null;
  onClose: () => void;
  onReleased: () => void;
}

const HOLD_MS = 900;
const MIN_REASON = 3;
const MAX_REASON = 500;
const EASE: [number, number, number, number] = [0.19, 1, 0.22, 1];
const MUTED = "text-[var(--muted,#555C69)]";
const RING_R = 8;
const RING_C = 2 * Math.PI * RING_R;

/**
 * Slide-over sheet for releasing a quarantined bench. The operator must type
 * a reason (written to the audit log) and press-and-hold the confirm button
 * for 900ms; releasing early cancels. Pointer and keyboard (hold Enter or
 * Space while focused) both count.
 */
export function QuarantineDrawer({
  open, benchId, benchName, quarantineReason, onClose, onReleased,
}: QuarantineDrawerProps) {
  const qc = useQueryClient();
  const reduced = useReducedMotion();
  const reasonId = useId();
  const hintId = useId();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState(0);

  const sheetRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const holdStartRef = useRef(0);
  const holdingRef = useRef(false);
  const submittingRef = useRef(false);
  const pendingRef = useRef(false);
  pendingRef.current = pending;

  const trimmed = reason.trim();
  const valid = trimmed.length >= MIN_REASON;
  const canHold = valid && !pending;

  const cancelHold = () => {
    holdingRef.current = false;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setProgress(0);
  };

  const submit = async () => {
    if (submittingRef.current || trimmed.length < MIN_REASON) return;
    submittingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await post(`/benches/${benchId}/quarantine-release`, { reason: trimmed });
      void qc.invalidateQueries({ queryKey: ["benches"] });
      void qc.invalidateQueries({ queryKey: ["bench", benchId] });
      onReleased();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Quarantine release failed.");
      setProgress(0);
    } finally {
      submittingRef.current = false;
      setPending(false);
    }
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  const startHold = () => {
    if (!canHold || holdingRef.current) return;
    holdingRef.current = true;
    holdStartRef.current = performance.now();
    const tick = (now: number) => {
      if (!holdingRef.current) return;
      const p = Math.min(1, (now - holdStartRef.current) / HOLD_MS);
      setProgress(p);
      if (p >= 1) {
        holdingRef.current = false;
        rafRef.current = null;
        void submitRef.current();
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  // Fresh form + focus on each open (per bench).
  useEffect(() => {
    if (!open) return;
    setReason("");
    setError(null);
    setProgress(0);
    const raf = requestAnimationFrame(() => textareaRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, benchId]);

  // Esc closes (unless a release is in flight); lock body scroll while open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pendingRef.current) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  // Cancel any in-flight hold on unmount.
  useEffect(() => () => {
    holdingRef.current = false;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  const trapTab = (e: ReactKeyboardEvent) => {
    if (e.key !== "Tab" || !sheetRef.current) return;
    const focusables = sheetRef.current.querySelectorAll<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const holding = progress > 0 && !pending;

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[70]" role="presentation">
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.2, ease: EASE }}
            className="scrim absolute inset-0"
            onClick={() => { if (!pending) onClose(); }}
            aria-hidden
          />
          <motion.section
            ref={sheetRef}
            role="dialog" aria-modal="true" aria-label={`Release quarantine for ${benchName}`}
            initial={{ x: reduced ? 0 : "100%" }} animate={{ x: 0 }}
            exit={{ x: reduced ? 0 : "100%" }}
            transition={{ duration: reduced ? 0 : 0.34, ease: EASE }}
            onKeyDown={trapTab}
            className="frost pop absolute inset-y-0 right-0 flex h-full w-[min(420px,100vw)] flex-col border-l border-line bg-panel"
          >
            <header className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-ink">Release quarantine</h2>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-medium text-ink">{benchName}</span>
                  <Chip value="quarantined" />
                </div>
                <div className="tnum mt-0.5 break-all font-mono text-[11px] text-dim">{benchId}</div>
              </div>
              <button
                type="button" aria-label="Close" disabled={pending}
                onClick={onClose}
                className="shrink-0 p-1 text-dim hover:text-ink disabled:pointer-events-none disabled:opacity-40"
              >
                <Icon d={I.x} size={16} />
              </button>
            </header>

            <div className="flex-1 overflow-y-auto px-5 py-4">
              <div className={`text-[11px] font-medium ${MUTED}`}>Quarantine reason</div>
              <div className="mt-1.5 border border-line bg-panel2 px-3 py-2.5 text-sm text-ink">
                {quarantineReason?.trim() ? quarantineReason : (
                  <span className="text-dim">No reason was recorded for this quarantine.</span>
                )}
              </div>

              <p className="mt-4 text-sm text-dim">
                Maintainer role or above required. Your reason is written to the audit log,
                and the bench returns to service immediately.
              </p>

              <div className="mt-5">
                <label className={label} htmlFor={reasonId}>Operator reason (required)</label>
                <textarea
                  id={reasonId} ref={textareaRef} rows={4} maxLength={MAX_REASON}
                  className={`${input} resize-y`} value={reason} disabled={pending}
                  placeholder="e.g. Replaced CAN transceiver, bench passes loopback"
                  aria-describedby={hintId} aria-invalid={reason.length > 0 && !valid}
                  onChange={(e) => { setReason(e.target.value); if (error) setError(null); }}
                />
                <div id={hintId} className="mt-1.5 flex items-baseline justify-between gap-3">
                  <span className={`text-xs ${MUTED}`}>
                    {valid
                      ? "Ready. Press and hold the button below to confirm."
                      : `At least ${MIN_REASON} characters.`}
                  </span>
                  <span className={`tnum shrink-0 font-mono text-[11px] ${MUTED}`}>
                    {trimmed.length}/{MAX_REASON}
                  </span>
                </div>
              </div>

              {error && (
                <p role="alert" className="mt-4 border border-bad/60 px-3 py-2.5 text-sm text-bad">
                  {error}
                </p>
              )}
            </div>

            <footer className="border-t border-line px-5 py-4">
              <button
                type="button" disabled={!canHold}
                aria-describedby={hintId}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* capture is best-effort */ }
                  startHold();
                }}
                onPointerUp={cancelHold}
                onPointerCancel={cancelHold}
                onLostPointerCapture={cancelHold}
                onContextMenu={(e) => e.preventDefault()}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  if (!e.repeat) startHold();
                }}
                onKeyUp={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  cancelHold();
                }}
                onBlur={cancelHold}
                onClick={(e) => e.preventDefault()}
                className="flex w-full touch-none select-none items-center justify-center gap-2.5 border border-line bg-panel2 px-3 py-2.5 text-sm font-medium text-ink hover:border-accent disabled:pointer-events-none disabled:opacity-40"
              >
                <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden className="shrink-0 -rotate-90">
                  <circle cx="10" cy="10" r={RING_R} fill="none" strokeWidth="2" className="stroke-line" />
                  <circle
                    cx="10" cy="10" r={RING_R} fill="none" strokeWidth="2"
                    className="stroke-accent"
                    strokeDasharray={RING_C}
                    strokeDashoffset={RING_C * (1 - progress)}
                  />
                </svg>
                {pending ? "Releasing…" : holding ? "Keep holding…" : "Press and hold to release"}
              </button>
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className={`font-mono text-[11px] ${MUTED}`}>Hold 0.9s · release early to cancel</span>
                <button type="button" className={btn} disabled={pending} onClick={onClose}>
                  Cancel
                </button>
              </div>
            </footer>
          </motion.section>
        </div>
      )}
    </AnimatePresence>
  );
}

export default QuarantineDrawer;
