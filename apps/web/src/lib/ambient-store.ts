"use client";
import { create } from "zustand";

export type FleetHealth = "nominal" | "warning" | "rollback";
interface AmbientState { health: FleetHealth; setHealth: (h: FleetHealth) => void }
export const useAmbient = create<AmbientState>((set) => ({
  health: "nominal",
  setHealth: (health) => set((s) => (s.health === health ? s : { health })),
}));
