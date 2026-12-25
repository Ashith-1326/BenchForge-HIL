export type Role = "owner" | "maintainer" | "qa_engineer" | "viewer" | "agent";
export interface User { id: string; email: string; name?: string; role: Role }
export interface Org { id: string; name: string; slug: string; plan?: string }
export interface AuthResponse { access_token: string; refresh_token: string; user: User; org: Org }
export interface Project { id: string; name: string; slug: string; description?: string | null; created_at?: string }
export type BenchStatus = "online" | "offline" | "quarantined" | "busy";
export interface Bench {
  id: string; org_id?: string; project_id?: string | null; name: string; status: BenchStatus;
  adapter_type?: string; capabilities?: Record<string, unknown> | string[] | null; location?: string | null;
  last_heartbeat_at?: string | null; active_firmware_id?: string | null;
  last_known_good_firmware_id?: string | null; quarantine_reason?: string | null; created_at?: string;
}
export interface Firmware {
  id: string; project_id?: string | null; version: string; slot: "A" | "B";
  sha256?: string | null; artifact_uri?: string | null; notes?: string | null; created_at?: string;
}
export interface Sla {
  max_p99_latency_ms?: number; watchdog_timeout_ms?: number; max_error_frame_rate?: number;
  max_temp_c?: number; assertion_failures?: number;
}
export interface Suite {
  id: string; project_id?: string | null; name: string; plan_yaml?: string;
  plan_json?: Record<string, unknown> | null; sla?: Sla | null; created_at?: string;
}
export const RUN_STATES = [
  "QUEUED", "PROVISIONING", "FLASHING_CANDIDATE", "BASELINE_WARMUP", "EXECUTING_SUITE",
  "FAULT_DETECTED", "ROLLBACK_INITIATED", "VERIFYING_KNOWN_GOOD", "QUARANTINED",
  "PASSED", "ROLLBACK_FAILED", "CANCELLED",
] as const;
export type RunState = (typeof RUN_STATES)[number];
export interface RunStep {
  id?: string; name: string; type?: string; status?: string; passed?: boolean;
  metric?: string; op?: string; threshold?: number | string; actual?: number | string;
  observed?: number | string; expected?: number | string; detail?: unknown;
  duration_ms?: number; started_at?: string; finished_at?: string; [k: string]: unknown;
}
export interface RunTransition {
  id?: string; from_state?: string | null; to_state: string; at: string; detail?: unknown;
}
export interface Run {
  id: string; bench_id: string; firmware_id?: string | null; suite_id?: string | null;
  status: RunState | string; trigger?: string; created_at?: string; started_at?: string | null;
  finished_at?: string | null; steps?: RunStep[]; transitions?: RunTransition[];
  [k: string]: unknown;
}
export interface AuditEntry {
  id: string; actor?: string; actor_id?: string; action: string; resource?: string;
  resource_id?: string; detail?: unknown; created_at: string; [k: string]: unknown;
}
export interface ApiKey {
  id: string; name: string; scopes?: string[]; prefix?: string; key?: string;
  created_at?: string; last_used_at?: string | null; revoked_at?: string | null;
}
export type Fault = "brownout" | "bus_off" | "latency_spike" | "sensor_stuck" | "none";
export interface TelemetryFrame {
  ts: number; bench_id: string; run_id?: string | null; loop_latency_ms: number;
  bus_error_rate: number; temp_c: number; current_a: number; watchdog_age_ms: number;
  voltage_v: number; fault?: Exclude<Fault, "none"> | null; metrics?: Record<string, unknown>;
}
/** Usage shape is plan-dependent; keep it open and render defensively. */
export type Usage = Record<string, unknown>;
export interface Subscription {
  plan?: string; status?: string; current_period_end?: string | null;
  [k: string]: unknown;
}
export function runState(r: Run): string {
  return String(r.status ?? (r as Record<string, unknown>).state ?? "QUEUED");
}
export function asList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    for (const k of ["items", "results", "data"]) if (Array.isArray(o[k])) return o[k] as T[];
  }
  return [];
}
