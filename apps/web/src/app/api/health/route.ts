import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export function GET() {
  return NextResponse.json({
    status: "ok", service: "benchforge-web",
    api_url: process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000",
    ts: new Date().toISOString(),
  });
}
