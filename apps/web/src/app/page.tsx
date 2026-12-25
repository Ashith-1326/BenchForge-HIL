"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-store";

export default function Home() {
  const router = useRouter();
  const { hydrated, accessToken } = useAuth();
  useEffect(() => {
    if (hydrated) router.replace(accessToken ? "/app" : "/login");
  }, [hydrated, accessToken, router]);
  return <main className="flex min-h-screen items-center justify-center text-sm text-dim">
    <span className="tnum animate-pulse">BENCHFORGE ▮</span>
  </main>;
}
