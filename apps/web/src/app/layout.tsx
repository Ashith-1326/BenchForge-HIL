import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Inter, JetBrains_Mono } from "next/font/google";
import { MotionConfig } from "framer-motion";
import { Providers } from "@/components/Providers";
import { AppShell } from "@/components/AppShell";
import { ColorCycleBackdrop } from "@/components/motion/ColorCycleBackdrop";
import { RouteMotionBar } from "@/components/motion/RouteMotionBar";
import "./globals.css";
import "@/styles/color-cycle.css";

/* Self-hosted at build time by next/font; exposed to globals.css as
 * --font-inter / --font-jetbrains, which --font-sans / --font-mono wrap
 * with system fallbacks. */
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jetbrainsMono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains", display: "swap" });

export const metadata: Metadata = {
  title: "BenchForge HIL — Fleet Console",
  description: "Hardware-in-the-loop regression, fault injection and auto-rollback for embedded benches.",
};
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`} suppressHydrationWarning>
      <head>
        {/* Bright is the guaranteed default. Only an explicit dark choice
            saved by THIS build (benchforge.theme.v2) is restored pre-paint;
            stale prefs from older dark-first builds are ignored. */}
        <script dangerouslySetInnerHTML={{ __html:
          "try{if(localStorage.getItem('benchforge.theme.v2')==='dark')document.documentElement.classList.add('dark')}catch(e){}" }} />
      </head>
      <body data-ui-build="color-cycle-v1">
        <Providers>
          <MotionConfig reducedMotion="user">
            <ColorCycleBackdrop />
            <RouteMotionBar />
            <div className="relative z-10">
              <AppShell>{children}</AppShell>
            </div>
          </MotionConfig>
        </Providers>
      </body>
    </html>
  );
}
