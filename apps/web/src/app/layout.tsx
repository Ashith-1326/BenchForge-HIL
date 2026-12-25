import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Providers } from "@/components/Providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "BenchForge HIL — Fleet Console",
  description: "Hardware-in-the-loop regression, fault injection and auto-rollback for embedded benches.",
};
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
