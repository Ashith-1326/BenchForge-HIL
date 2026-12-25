"use client";
import { create } from "zustand";
import type { AuthResponse, Org, User } from "./types";

const KEY = "benchforge.auth";
interface Persisted { accessToken: string; refreshToken: string; user: User; org: Org }
interface AuthState {
  accessToken: string | null; refreshToken: string | null;
  user: User | null; org: Org | null; hydrated: boolean;
  setSession: (r: AuthResponse) => void;
  setTokens: (access: string, refresh: string) => void;
  clear: () => void; hydrate: () => void;
}
function persist(s: Persisted | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch { /* storage unavailable */ }
}
export const useAuth = create<AuthState>((set, get) => ({
  accessToken: null, refreshToken: null, user: null, org: null, hydrated: false,
  setSession: (r) => {
    const p = { accessToken: r.access_token, refreshToken: r.refresh_token, user: r.user, org: r.org };
    persist(p); set({ ...p, hydrated: true });
  },
  setTokens: (accessToken, refreshToken) => {
    const { user, org } = get();
    if (user && org) persist({ accessToken, refreshToken, user, org });
    set({ accessToken, refreshToken });
  },
  clear: () => { persist(null); set({ accessToken: null, refreshToken: null, user: null, org: null }); },
  hydrate: () => {
    if (get().hydrated) return;
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) { const p = JSON.parse(raw) as Persisted; set({ ...p, hydrated: true }); return; }
    } catch { /* corrupt entry */ }
    set({ hydrated: true });
  },
}));
