"use client";
import { useQuery } from "@tanstack/react-query";
import { get } from "./api";
import { asList, type AuditEntry, type Bench, type Firmware, type Project, type Run, type Suite, type Usage } from "./types";

export const useBenches = (refetchMs?: number) => useQuery({
  queryKey: ["benches"], queryFn: async () => asList<Bench>(await get("/benches")),
  refetchInterval: refetchMs,
});
export const useProjects = () => useQuery({
  queryKey: ["projects"], queryFn: async () => asList<Project>(await get("/projects")),
});
export const useFirmware = () => useQuery({
  queryKey: ["firmware"], queryFn: async () => asList<Firmware>(await get("/firmware")),
});
export const useSuites = () => useQuery({
  queryKey: ["suites"], queryFn: async () => asList<Suite>(await get("/suites")),
});
export const useRuns = (qs = "", refetchMs?: number) => useQuery({
  queryKey: ["runs", qs], queryFn: async () => asList<Run>(await get(`/runs${qs}`)),
  refetchInterval: refetchMs,
});
export const useUsage = () => useQuery({
  queryKey: ["usage"], queryFn: () => get<Usage>("/usage"),
});
export const useAudit = (qs = "") => useQuery({
  queryKey: ["audit", qs], queryFn: async () => asList<AuditEntry>(await get(`/audit${qs}`)),
});
