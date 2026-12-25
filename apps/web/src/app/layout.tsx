import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Inter, JetBrains_Mono } from "next/font/google";
import { Providers } from "@/components/Providers";
import "./globals.css";

/* Self-hosted at build time by next/font; exposed to globals.css as
 * --font-inter / --font-jetbrains, which --font-sans / --font-mono wrap
 * with system fallbacks. */
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});
const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains",
  display: "swap",
});

export const metadata: Metadata = {
  title: "BenchForge HIL — Fleet Console",
  description: "Hardware-in-the-loop regression, fault injection and auto-rollback for embedded benches.",
};
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`} suppressHydrationWarning>
      <head>
        {/* Bright is the default; restore a saved dark choice before paint. */}
        <script dangerouslySetInnerHTML={{ __html:
          "try{if(localStorage.getItem('benchforge.theme')==='dark')document.documentElement.classList.add('dark')}catch(e){}" }} />
      </head>
      <body><Providers>{children}</Providers></body>
    </html>
  );
}
