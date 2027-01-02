import "./globals.css";
import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { logoutOwnerAction } from "@/app/login/actions";
import { AppearanceProvider } from "@/components/AppearanceProvider";

export const metadata: Metadata = {
  title: "Mission Control 2.0 | OpenClaw",
  description:
    "Live operations dashboard for OpenClaw bots — what every agent is doing, right now.",
};

export const viewport: Viewport = {
  themeColor: "#020617",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body>
        <AppearanceProvider>
        {/*
          The page uses the full width of the browser window. The old
          1280px width cap left a wide, empty margin on both sides of every
          desktop viewport, which squeezed the Kanban board into a clipped
          strip with a scrollbar. The only gutter now is the responsive
          padding below, so the board — and every other section — grows
          with the window instead of being pinned to a fixed width.
        */}
        <div className="flex min-h-screen w-full flex-col px-4 pb-12 pt-6 sm:px-6 lg:px-8">
          <header className="mb-10">
            <div className="flex flex-wrap items-center justify-between gap-4 pb-5">
              <Link href="/" className="group flex items-center gap-3.5">
                <span
                  className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-fox-500/30 via-fox-500/10 to-indigo-500/20 ring-1 ring-fox-500/40 transition-transform duration-200 group-hover:scale-105 group-hover:rotate-3"
                  aria-hidden
                >
                  <span className="text-sm font-black tracking-tight text-fox-300">
                    MC
                  </span>
                </span>
                <div>
                  <h1 className="flex items-baseline gap-2 text-lg font-semibold tracking-tight sm:text-xl">
                    <span className="mc-grad-text">Mission Control</span><span className="rounded-md border border-fox-500/40 px-1.5 py-0.5 text-xs text-fox-300">2.0</span>
                    <span className="text-xs font-normal uppercase tracking-[0.2em] text-ink-500">
                      OpenClaw
                    </span>
                  </h1>
                  <p className="text-xs text-ink-400">
                    Live operations for every agent.
                  </p>
                </div>
              </Link>

              <div className="flex items-center gap-3">
                <span className="mc-pill bg-emerald-500/10 text-emerald-200 ring-emerald-500/30">
                  <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 fox-pulse" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
                  </span>
                  Private
                </span>
                <nav className="flex items-center gap-1 rounded-lg border border-ink-800 bg-ink-900/60 p-1 text-sm">
                  <Link
                    className="rounded-md px-3 py-1.5 font-medium text-ink-100 hover:bg-ink-800 transition-colors"
                    href="/"
                  >
                    Agents
                  </Link>
                  <form action={logoutOwnerAction}>
                    <button
                      type="submit"
                      className="rounded-md px-3 py-1.5 font-medium text-ink-400 hover:bg-ink-800 hover:text-ink-100 transition-colors"
                    >
                      Sign out
                    </button>
                  </form>
                </nav>
              </div>
            </div>
            <div
              aria-hidden
              className="h-px bg-gradient-to-r from-transparent via-indigo-500/50 to-transparent"
            />
          </header>

          <main className="flex-1">{children}</main>

          <footer className="mt-14 border-t border-ink-800/60 pt-5 text-xs text-ink-500">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p>
                Mission Control ·{" "}
                <span className="font-mono text-ink-400">Verified snapshots</span>
              </p>
              <p className="font-mono text-[11px] text-ink-600">
                Passive read-only telemetry · No prompt content logged
              </p>
            </div>
          </footer>
        </div>
        </AppearanceProvider>
      </body>
    </html>
  );
}
