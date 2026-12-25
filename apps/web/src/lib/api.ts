"use client";
import { useAuth } from "./auth-store";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/$/, "");
const BASE = `${API_URL}/api/v1`;

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

let refreshInFlight: Promise<boolean> | null = null;
async function tryRefresh(): Promise<boolean> {
  const { refreshToken, setTokens, clear } = useAuth.getState();
  if (!refreshToken) return false;
  refreshInFlight ??= (async () => {
    try {
      const res = await fetch(`${BASE}/auth/refresh`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!res.ok) { clear(); return false; }
      const data = (await res.json()) as { access_token: string; refresh_token?: string };
      setTokens(data.access_token, data.refresh_token ?? refreshToken);
      return true;
    } catch { return false; } finally { refreshInFlight = null; }
  })();
  return refreshInFlight;
}

interface Opts { method?: string; body?: unknown; headers?: Record<string, string>; raw?: boolean }
export async function api<T>(path: string, opts: Opts = {}, retried = false): Promise<T> {
  const { accessToken } = useAuth.getState();
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, `Cannot reach API at ${API_URL}. Is the backend running?`);
  }
  if (res.status === 401 && !retried && !path.startsWith("/auth/")) {
    if (await tryRefresh()) return api<T>(path, opts, true);
    if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      window.location.href = "/login";
    }
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    throw new ApiError(res.status, typeof detail === "string" ? detail : `Request failed (${res.status})`);
  }
  return data as T;
}
export const get = <T,>(p: string) => api<T>(p);
export const post = <T,>(p: string, body?: unknown, headers?: Record<string, string>) =>
  api<T>(p, { method: "POST", body: body ?? {}, headers });
export const patch = <T,>(p: string, body: unknown) => api<T>(p, { method: "PATCH", body });
export const del = <T,>(p: string) => api<T>(p, { method: "DELETE" });

/** Download a JSON payload (signed run bundle) through the authed client. */
export async function downloadJson(path: string, filename: string) {
  const data = await api<unknown>(path);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
export function wsUrl(benchId: string, token: string): string {
  return `${API_URL.replace(/^http/, "ws")}/ws/benches/${encodeURIComponent(benchId)}?token=${encodeURIComponent(token)}`;
}
