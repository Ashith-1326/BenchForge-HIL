"use client";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { wsUrl } from "./api";
import { useAuth } from "./auth-store";
import type { TelemetryFrame } from "./types";

export const RING_CAPACITY = 4800; // ~4 min at 20 Hz

/** Ring buffer lives outside React render cycle; canvas reads it via ref/store. */
interface TelemetryStore {
  frames: TelemetryFrame[];
  latest: TelemetryFrame | null;
  benchState: string | null;
  push: (f: TelemetryFrame) => void;
  setBenchState: (s: string) => void;
  clear: () => void;
}
export const useTelemetryStore = create<TelemetryStore>((set) => ({
  frames: [], latest: null, benchState: null,
  push: (f) => set((s) => {
    const frames = s.frames.length >= RING_CAPACITY
      ? [...s.frames.slice(s.frames.length - RING_CAPACITY + 1), f]
      : [...s.frames, f];
    return { frames, latest: f };
  }),
  setBenchState: (benchState) => set({ benchState }),
  clear: () => set({ frames: [], latest: null, benchState: null }),
}));

export type WsStatus = "connecting" | "live" | "reconnecting" | "closed";

function coerceFrame(raw: unknown, benchId: string): TelemetryFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const inner = (o.frame ?? o.data ?? o) as Record<string, unknown>;
  if (typeof inner.loop_latency_ms !== "number" && typeof inner.voltage_v !== "number") return null;
  const n = (k: string) => (typeof inner[k] === "number" ? (inner[k] as number) : 0);
  return {
    ts: typeof inner.ts === "number" ? inner.ts : Date.now() / 1000,
    bench_id: String(inner.bench_id ?? benchId),
    run_id: (inner.run_id as string | null) ?? null,
    loop_latency_ms: n("loop_latency_ms"), bus_error_rate: n("bus_error_rate"),
    temp_c: n("temp_c"), current_a: n("current_a"),
    watchdog_age_ms: n("watchdog_age_ms"), voltage_v: n("voltage_v"),
    fault: (inner.fault as TelemetryFrame["fault"]) ?? null,
    metrics: inner.metrics as Record<string, unknown> | undefined,
  };
}

/**
 * Live bench telemetry over WS /ws/benches/{id}?token=.
 * Answers server {type:ping} with {type:pong}; exponential backoff reconnect
 * (1s → 30s cap, jittered). Frames land in the Zustand ring buffer.
 */
export function useBenchTelemetry(benchId: string) {
  const [status, setStatus] = useState<WsStatus>("connecting");
  const [attempt, setAttempt] = useState(0);
  const framesRef = useRef<TelemetryFrame[]>([]);
  const token = useAuth((s) => s.accessToken);

  useEffect(() => {
    useTelemetryStore.getState().clear();
    framesRef.current = [];
    if (!token) { setStatus("closed"); return; }
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let backoff = 1000;

    const connect = () => {
      if (stopped) return;
      setStatus(backoff > 1000 ? "reconnecting" : "connecting");
      ws = new WebSocket(wsUrl(benchId, token));
      ws.onopen = () => { backoff = 1000; setStatus("live"); };
      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(String(ev.data)) as Record<string, unknown>; } catch { return; }
        if (msg.type === "ping") { ws?.send(JSON.stringify({ type: "pong" })); return; }
        if (msg.type === "state") {
          const s = msg.state ?? msg.status;
          if (typeof s === "string") useTelemetryStore.getState().setBenchState(s);
          return;
        }
        if (msg.type === "heartbeat") return;
        const frame = coerceFrame(msg, benchId);
        if (frame) {
          useTelemetryStore.getState().push(frame);
          framesRef.current = useTelemetryStore.getState().frames;
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        setStatus("reconnecting");
        setAttempt((a) => a + 1);
        timer = setTimeout(connect, backoff + Math.random() * 500);
        backoff = Math.min(backoff * 2, 30_000);
      };
      ws.onerror = () => ws?.close();
    };
    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.close();
      setStatus("closed");
    };
  }, [benchId, token]);

  return { status, attempt, framesRef };
}
