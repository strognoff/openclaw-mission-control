"use client";

/**
 * LiveActivityPanel — the live activity section, with a view toggle.
 *
 * The live activity view has two readings of the same stored observations:
 *
 *   Timeline — what changed, as a stream of observed differences (the
 *              original view, unchanged).
 *   Kanban   — what every bot's jobs are doing right now, as cards on
 *              status swimlanes.
 *
 * Both read from the same <LiveStreamProvider> state, so switching between
 * them costs no extra request and no extra poll.
 *
 * Accessibility
 * -------------
 * The toggle is a real tablist: each view is a tab with `aria-selected`,
 * the panel is a `tabpanel` labelled by the active tab, and the arrow keys
 * (plus Home/End) move between tabs — the behaviour screen-reader and
 * keyboard users expect from a tablist. The choice is remembered in
 * localStorage; the server render always ships the Timeline, so the first
 * paint never depends on stored state.
 */

import { useEffect, useRef, useState } from "react";
import { LiveActivityFeed } from "@/components/LiveActivityFeed";
import { LiveKanbanBoard } from "@/components/LiveKanbanBoard";
import { RecoveryPanel } from "@/components/RecoveryPanel";
import { ActivityIcon, GridIcon } from "@/components/icons";
import { useActivityFullscreen } from "./useActivityFullscreen";
import styles from "./LiveActivityPanel.module.css";

type LiveActivityView = "timeline" | "kanban";

const VIEWS: { id: LiveActivityView; label: string }[] = [
  { id: "timeline", label: "Timeline" },
  { id: "kanban", label: "Kanban" },
];

const STORAGE_KEY = "mc:live-activity-view";

function isView(value: string | null): value is LiveActivityView {
  return value === "timeline" || value === "kanban";
}

export function LiveActivityPanel() {
  const [view, setView] = useState<LiveActivityView>("timeline");
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { panelRef, toggleRef, mode, pending, toggleFullscreen } = useActivityFullscreen();
  const expanded = mode !== "none";

  // Restore the remembered view after mount. The server always renders the
  // Timeline, so the first paint is never different from the markup.
  useEffect(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (isView(stored)) setView(stored);
    } catch {
      /* localStorage unavailable (private mode, etc.) */
    }
  }, []);

  const select = (next: LiveActivityView) => {
    setView(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* localStorage unavailable */
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const index = VIEWS.findIndex((v) => v.id === view);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % VIEWS.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + VIEWS.length) % VIEWS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = VIEWS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = VIEWS[nextIndex];
    select(next.id);
    tabRefs.current[next.id]?.focus();
  };

  return (
    <section
      ref={panelRef}
      id="mc-live-activity"
      aria-labelledby="live-activity-heading"
      role={expanded ? "dialog" : undefined}
      aria-modal={expanded || undefined}
      data-testid="live-activity-section"
      data-fullscreen-mode={mode}
      className={expanded ? `${styles.expanded} ${mode === "overlay" ? styles.overlay : ""}` : undefined}
    >
      <div className={`mb-3 flex flex-wrap items-end justify-between gap-3 ${styles.header}`}>
        <div>
          <h3 id="live-activity-heading" className="mc-section-title">Live activity</h3>
          <p className="text-[11px] text-ink-600">
            Streaming via SSE · auto-reconnect
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label="Live activity view"
          className="flex items-center gap-1 rounded-lg bg-ink-900/60 p-1 ring-1 ring-ink-800/60"
          onKeyDown={onKeyDown}
          data-testid="live-activity-tabs"
        >
          {VIEWS.map((entry) => {
            const active = entry.id === view;
            return (
              <button
                key={entry.id}
                ref={(node) => {
                  tabRefs.current[entry.id] = node;
                }}
                type="button"
                role="tab"
                id={`live-activity-tab-${entry.id}`}
                aria-selected={active}
                aria-controls="live-activity-panel"
                tabIndex={active ? 0 : -1}
                onClick={() => select(entry.id)}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "bg-ink-800/80 text-ink-50 ring-1 ring-ink-700/40"
                    : "text-ink-400 hover:bg-ink-800/40 hover:text-ink-200"
                }`}
                data-testid={`live-activity-tab-${entry.id}`}
              >
                {entry.id === "timeline" ? (
                  <ActivityIcon className="h-3.5 w-3.5" />
                ) : (
                  <GridIcon className="h-3.5 w-3.5" />
                )}
                {entry.label}
              </button>
            );
          })}
        </div>
          <button
            ref={toggleRef}
            type="button"
            aria-label={expanded ? "Exit fullscreen" : "Enter fullscreen"}
            aria-pressed={expanded}
            disabled={pending}
            onClick={() => void toggleFullscreen()}
            data-testid="live-activity-fullscreen"
            className="flex items-center gap-1.5 rounded-lg bg-ink-900/60 px-2.5 py-1.5 text-xs font-medium text-ink-200 ring-1 ring-ink-800/60 hover:bg-ink-800/80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400 disabled:opacity-60"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-3.5 w-3.5">
              {expanded ? <path d="M4 9h5V4m11 5h-5V4M4 15h5v5m11-5h-5v5" /> : <path d="M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5" />}
            </svg>
            {expanded ? "Exit fullscreen" : "Fullscreen"}
          </button>
        </div>
      </div>

      {/* The recovery panel sits above the view switch rather than in a
          tab of its own: recovery progress is not an alternative view of
          the activity, it is a second fact about the same observations.
          It reads the snapshots the page already holds, so it adds no
          polling and no new connection, and the navigation is
          unchanged. */}
      <div className="mb-4">
        <RecoveryPanel />
      </div>

      <div
        role="tabpanel"
        id="live-activity-panel"
        aria-labelledby={`live-activity-tab-${view}`}
        data-testid="live-activity-panel"
        data-view={view}
      >
        {view === "timeline" ? <LiveActivityFeed /> : <LiveKanbanBoard />}
      </div>
    </section>
  );
}
