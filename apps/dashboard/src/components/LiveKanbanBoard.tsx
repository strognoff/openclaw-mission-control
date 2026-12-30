"use client";

/**
 * LiveKanbanBoard — the live activity board.
 *
 * A read-only Kanban view of the same stored observations the live activity
 * timeline already renders. One card per scheduled job, sitting in the
 * swimlane its own stored evidence puts it in:
 *
 *   Scheduled  ->  Running  ->  Completed
 *                          \->  Blocked
 *   Stale / Unknown   (when the evidence supports no status)
 *
 * Every bot keeps one colour everywhere it appears — the card's left border,
 * the chip on the card and the swatch in the legend all use the same accent,
 * so a card can be traced back to its bot at a glance.
 *
 * The board is strictly read-only: cards are not draggable, nothing is
 * written, and every value shown comes from the snapshot rows the dashboard
 * already holds. The only interaction is horizontal scrolling, which is
 * keyboard reachable because the scroll container is a labelled region with
 * a tab stop.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import styles from "./LiveActivityPanel.module.css";
import {
  useAgents,
  useNow,
  useSnapshots,
} from "@/components/LiveStreamProvider";
import { ClientShortTime, ClientTime } from "@/components/ClientTime";
import {
  ActivityIcon,
  RunCompleteIcon,
  RunFailedIcon,
  RunIcon,
  WaitingIcon,
} from "@/components/icons";
import { agentAccent, agentInitial } from "@/lib/agent-colors";
import { londonLabelWithAbbreviation } from "@/lib/london-time";
import { AdhocCardView } from "./AdhocCardView";
import { deriveAdhocActivity, adhocForLane, mergeLaneActivity } from "@/lib/adhoc-activity";
import {
  deriveKanbanBoard,
  isNeutralStatus,
  KANBAN_STATUS_TONES,
  laneCards,
  type KanbanCard,
  type KanbanStatus,
} from "@/lib/kanban";

/** Icon per swimlane. */
const LANE_ICON: Record<KanbanStatus, React.ReactNode> = {
  scheduled: <WaitingIcon className="h-3.5 w-3.5" />,
  running: <RunIcon className="h-3.5 w-3.5" />,
  completed: <RunCompleteIcon className="h-3.5 w-3.5" />,
  failed: <RunFailedIcon className="h-3.5 w-3.5" />,
  unknown: <ActivityIcon className="h-3.5 w-3.5" />,
};

const HEIGHT_KEY = "mc:kanban-visible-cards";
const HEIGHT_OPTIONS = [6, 8, 10, 12] as const;
type VisibleCards = (typeof HEIGHT_OPTIONS)[number];

function isVisibleCards(value: number): value is VisibleCards {
  return HEIGHT_OPTIONS.some(option => option === value);
}

/** Fit whole cards, including mixed-height ad hoc receipts, rather than
 * assuming every card has a fixed pixel height. No new data requests. */
function LaneList({ visibleCards, children }: { visibleCards: VisibleCards; children: ReactNode }) {
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = ref.current;
    if (!list) return;
    const cards = Array.from(list.children).filter(el =>
      el.matches('[data-testid="kanban-card"], [data-testid="adhoc-card"]')
    ).slice(0, visibleCards);
    const measure = () => {
      if (cards.length < visibleCards) {
        list.style.removeProperty("--kanban-list-limit");
        return;
      }
      const css = getComputedStyle(list);
      const gap = parseFloat(css.rowGap) || 0;
      const padding = (parseFloat(css.paddingTop) || 0) + (parseFloat(css.paddingBottom) || 0);
      const height = Math.ceil(cards.reduce((sum, card) => sum + card.getBoundingClientRect().height, 0)
        + gap * (cards.length - 1) + padding);
      if (height > 0) list.style.setProperty("--kanban-list-limit", height + "px");
    };
    measure();
    const observer = new ResizeObserver(measure);
    cards.forEach(card => observer.observe(card));
    return () => observer.disconnect();
  }, [visibleCards, children]);

  return <ul ref={ref} data-testid="kanban-lane-list"
    className={`mc-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2 ${styles.laneList}`}>
    {children}
  </ul>;
}

export function LiveKanbanBoard() {
  const [visibleCards, setVisibleCards] = useState<VisibleCards>(6);
  useEffect(() => {
    try {
      const value = Number(localStorage.getItem(HEIGHT_KEY));
      if (isVisibleCards(value)) setVisibleCards(value);
    } catch { /* private browsing */ }
  }, []);
  function changeHeight(value: number) {
    if (!isVisibleCards(value)) return;
    setVisibleCards(value);
    try { localStorage.setItem(HEIGHT_KEY, String(value)); } catch { /* private browsing */ }
  }
  const snapshots = useSnapshots();
  const now = useNow();
  const agents = useAgents();

  const board = useMemo(
    () =>
      deriveKanbanBoard(snapshots, {
        nowMs: now,
        knownAgents: agents.map((a) => ({ id: a.id, name: a.name })),
      }),
    [snapshots, now, agents],
  );

  const adhoc=useMemo(()=>deriveAdhocActivity(snapshots,now),[snapshots,now]);
  const missingAdhoc=agents.filter(a=>!adhoc.available.includes(a.id));
  const staleAdhoc=agents.filter(a=>adhoc.staleAgents.includes(a.id));
  const totalCards = board.uniqueJobCount;
  const missingNext = board.agents.filter(agent => !board.nextPerAgent.some(next => next.agentId === agent.agentId));
  const noObservation = board.agents.filter((a) => a.noObservation);

  // Lanes the reader has asked to see in full. This is client-side state
  // only: the cards are already in memory, so expanding a lane costs no
  // request, no poll and no API call.
  const [expandedLanes, setExpandedLanes] = useState<Set<KanbanStatus>>(
    () => new Set(),
  );

  const toggleLane = (id: KanbanStatus) =>
    setExpandedLanes((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section aria-label="Live job board" data-testid="kanban-board">
      {/* Legend — one colour per bot, each swatch labelled in text. */}
      {board.agents.length > 0 ? (
        <div
          className="mb-3 flex flex-wrap items-center gap-2"
          data-testid="kanban-legend"
        >
          <span className="text-[11px] uppercase tracking-[0.18em] text-ink-500">
            Bots
          </span>
          {board.agents.map((agent) => {
            const accent = agentAccent(agent.agentId);
            return (
              <span
                key={agent.agentId}
                data-testid="kanban-legend-agent"
                data-agent={agent.agentId}
                data-accent={accent.name}
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] ring-1 ${accent.chipBg} ${accent.chipText} ${accent.chipRing}`}
                title={
                  agent.noObservation
                    ? `${agent.name} — no observation received`
                    : `${agent.name} — ${agent.cardCount} card${agent.cardCount === 1 ? "" : "s"}`
                }
              >
                <span
                  className={`h-2 w-2 rounded-full ${accent.dot}`}
                  aria-hidden
                />
                <span className="font-medium">{agent.name}</span>
                <span className="font-mono text-[10px] opacity-70">
                  {agent.noObservation ? "no obs" : agent.cardCount}
                </span>
              </span>
            );
          })}
        </div>
      ) : null}

      <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-ink-400" data-testid="kanban-job-summary">
        <span data-testid="kanban-unique-job-count">{board.uniqueJobCount} unique jobs observed</span>
        <span data-testid="kanban-upcoming-count">{board.lanes.find(lane => lane.id === "scheduled")?.totalCount ?? 0} next scheduled jobs shown (one per bot)</span>
        <span data-testid="kanban-adhoc-count" className="text-indigo-200">{adhoc.cards.length} ad hoc run receipts shown · last 24h</span>
        {board.noFutureRunJobs.length > 0 && <span>{board.noFutureRunJobs.length} enabled jobs without a verified next run</span>}
      </div>
      <section aria-label="Next run per bot" data-testid="kanban-next-per-agent" className="mb-3">
        <h4 className="mb-1 text-[11px] font-semibold text-ink-400">Next per bot · UK time</h4>
        <div className="flex flex-wrap gap-2">
          {board.nextPerAgent.map(next => {
            const accent = agentAccent(next.agentId);
            return <div key={next.agentId} data-testid="kanban-next-agent" data-agent={next.agentId} data-next-at={next.nextRunAt}
              className={`rounded-lg px-2 py-1 text-[11px] ring-1 ${accent.chipBg} ${accent.chipText} ${accent.chipRing}`}>
              <span className="font-semibold">{next.agentName}:</span> {next.jobName}
              <time className="block font-mono" dateTime={next.nextRunAt}>{londonLabelWithAbbreviation(next.nextRunAt)}</time>
            </div>;
          })}
          {missingNext.map(agent => <div key={agent.agentId} className="rounded-lg bg-ink-900/60 px-2 py-1 text-[11px] text-ink-500 ring-1 ring-ink-800/60">
            {agent.name}: no verified next run
          </div>)}
        </div>
      </section>

      <p data-testid="kanban-adhoc-note" className="mb-2 text-[11px] text-ink-500">
        <span className="text-indigo-200">Ad hoc</span> = native Orion run receipts, not scheduled jobs. Runtime success is not proof of a verified deliverable.
        {missingAdhoc.length>0 && <> {missingAdhoc.map(a=>a.name).join(", ")}: ad hoc observation unavailable.</>}
        {staleAdhoc.length>0 && <> {staleAdhoc.map(a=>a.name).join(", ")}: stale ad hoc observation.</>}
        {adhoc.truncated && <> Recent ad hoc receipts capped for display (10 per bot).</>}
      </p>

      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-ink-400">
        <label htmlFor="kanban-visible-cards">Cards per column</label>
        <select id="kanban-visible-cards" value={visibleCards}
          data-testid="kanban-height-control" onChange={event => changeHeight(Number(event.target.value))}
          className="rounded-lg border border-ink-700/60 bg-ink-900 px-2 py-1.5 text-ink-100 focus-visible:outline-indigo-400">
          {HEIGHT_OPTIONS.map(count => <option key={count} value={count}>{count} cards</option>)}
        </select>
        <button type="button" onClick={() => changeHeight(6)}
          data-testid="kanban-height-reset" disabled={visibleCards === 6}
          className="rounded-lg border border-ink-700/60 px-2 py-1.5 text-ink-200 hover:bg-ink-800/60 disabled:opacity-40">
          Reset height
        </button>
      </div>

      {/* The board itself. Scrollable sideways, and keyboard scrollable.

          The lanes share the available width equally once there is a
          desktop window to share it in: below the `lg` breakpoint they keep
          a fixed width and the board scrolls sideways, from `lg` up each
          lane flexes to an equal share of the row, so a wide window widens
          the lanes instead of leaving a scrollbar in the middle of the
          board. */}
      <div
        className="mc-scroll flex gap-3 overflow-x-auto pb-3"
        role="region"
        aria-label="Job status board"
        tabIndex={0}
        data-testid="kanban-scroll"
      >
        {board.lanes.map((lane) => {
          const tone = KANBAN_STATUS_TONES[lane.id];
          const expanded = expandedLanes.has(lane.id);
          const shown = laneCards(board, lane.id, expanded);
          // The lane's real size, never the number of cards that happen to
          // be rendered — the count must not quietly disagree with the fleet.
          const laneAdhoc=adhocForLane(adhoc.cards,lane.id);
          const mixed=mergeLaneActivity(shown,laneAdhoc,lane.id);
          const total = lane.totalCount;
          const truncated = shown.length < total;
          return (
            <section
              key={lane.id}
              aria-label={`${lane.label} lane`}
              data-testid="kanban-lane"
              data-lane={lane.id}
              className="mc-card flex w-[17rem] shrink-0 flex-col overflow-hidden sm:w-[19rem] lg:w-auto lg:min-w-0 lg:flex-1"
            >
              <header className="flex items-center justify-between gap-2 border-b border-ink-800/70 px-3 py-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className={tone.text}>{LANE_ICON[lane.id]}</span>
                  <h4 className="truncate text-xs font-semibold text-ink-200">
                    {lane.label}
                  </h4>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                <span
                  title="Scheduled-job observations"
                  className={`mc-pill px-2 text-[10px] ${tone.bg} ${tone.text} ${tone.ring}`}
                  data-testid="kanban-lane-count"
                >
                  {total}
                </span>
                {lane.id!=="scheduled" && <span data-testid="kanban-lane-adhoc-count" title="Ad hoc run receipts shown"
                  className="mc-pill whitespace-nowrap bg-indigo-500/10 px-1.5 text-[10px] text-indigo-200 ring-indigo-500/30">+{laneAdhoc.length} ad hoc</span>}
                </div>
              </header>
              <p className="px-3 pt-2 text-[10px] leading-tight text-ink-600">
                {lane.hint}
              </p>
              <LaneList visibleCards={visibleCards}>
                {mixed.length === 0 ? (
                  <li className="px-1 py-6 text-center text-[11px] text-ink-600">
                    No jobs here
                  </li>
                ) : (
                  mixed.map(entry=>entry.kind==="adhoc"
                    ? <AdhocCardView key={`adhoc:${entry.card.key}`} card={entry.card}/>
                    : <KanbanCardView key={`cron:${entry.card.runId}`} card={entry.card} now={now}/>)
                )}
              </LaneList>
              {truncated ? (
                <div
                  className="flex items-center justify-between gap-2 border-t border-ink-800/70 px-3 py-2 text-[10px] text-ink-500"
                  data-testid="kanban-lane-truncation"
                >
                  <span data-testid="kanban-lane-truncation-text">
                    showing {shown.length} of {total}
                  </span>
                  {!expanded ? (
                    <button
                      type="button"
                      onClick={() => toggleLane(lane.id)}
                      data-testid="kanban-lane-more"
                      aria-label={`Show all ${total} ${lane.label} jobs`}
                      className="rounded border border-ink-700/60 px-1.5 py-0.5 text-[10px] text-ink-300 hover:bg-ink-800/60"
                    >
                      show all
                    </button>
                  ) : null}
                </div>
              ) : null}
            </section>
          );
        })}
      </div>


      {/* Recent, bounded history of observed transitions. */}
      {board.transitions.length > 0 ? (
        <div className="mc-card mt-3 overflow-hidden">
          <div className="flex items-center justify-between border-b border-ink-800/70 px-3 py-2">
            <h4 className="text-xs font-semibold text-ink-200">
              Recent transitions
            </h4>
            <span className="font-mono text-[10px] text-ink-600">
              {board.transitions.length}
            </span>
          </div>
          <ul className="mc-scroll divide-y divide-ink-800/60">
            {board.transitions.map((transition) => {
              const accent = agentAccent(transition.agentId);
              const from = KANBAN_STATUS_TONES[transition.from];
              const to = KANBAN_STATUS_TONES[transition.to];
              return (
                <li
                  key={transition.id}
                  data-testid="kanban-transition"
                  data-from={transition.from}
                  data-to={transition.to}
                  className="flex items-center gap-2 px-3 py-1.5"
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${accent.dot}`}
                    aria-hidden
                  />
                  <span className="truncate text-xs text-ink-200">
                    {transition.jobName}
                  </span>
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 text-[10px] ${from.bg} ${from.text}`}
                  >
                    {from.label}
                  </span>
                  <span className="shrink-0 text-[10px] text-ink-600">→</span>
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 text-[10px] ${to.bg} ${to.text}`}
                  >
                    {to.label}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-500">
                    <ClientShortTime iso={transition.at} />
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* Anything the board deliberately left off is stated, not hidden. */}
      {board.notScheduledCount > 0 ? (
        <p
          className="mt-2 text-[11px] text-ink-600"
          data-testid="kanban-not-scheduled"
        >
          {board.notScheduledCount} retired job
          {board.notScheduledCount === 1 ? "" : "s"} not shown (
          {board.notScheduledNames.join(", ")}
          {board.notScheduledCount > board.notScheduledNames.length ? "…" : ""})
          — no longer scheduled and no failure to report.
        </p>
      ) : null}

      {noObservation.length > 0 ? (
        <p
          className="mt-2 text-[11px] text-ink-600"
          data-testid="kanban-no-observation"
        >
          {noObservation.map((a) => a.name).join(", ")}: no observation received —
          data unavailable, no cards shown.
        </p>
      ) : null}

      {totalCards === 0 && adhoc.cards.length === 0 && noObservation.length === 0 ? (
        <p className="mt-3 text-xs text-ink-500" data-testid="kanban-empty">
          No job observations yet — the collector has not recorded a job list.
        </p>
      ) : null}
    </section>
  );
}

/**
 * One job card.
 *
 * The card carries the job's name, the bot that owns it (in that bot's
 * colour), the status the stored evidence supports, and the timestamp that
 * justifies it.
 */
function KanbanCardView({ card, now }: { card: KanbanCard; now: number | null }) {
  const accent = agentAccent(card.agentId);
  const tone = KANBAN_STATUS_TONES[card.status];

  return (
    <li
      data-testid="kanban-card"
      data-status={card.status}
      data-agent={card.agentId}
      data-job={card.jobId}
      data-run-id={card.runId}
      data-occurrence={card.occurrence ?? "observed"}
      data-accent={accent.name}
      className={`rounded-lg border border-ink-800/70 border-l-2 ${accent.border} bg-ink-900/50 p-2`}
    >
      <div className="flex items-start justify-between gap-2">
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium text-ink-100"
          title={card.jobName}
        >
          {card.jobName}
        </span>
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${accent.avatar}`}
          title={card.agentName}
        >
          <span className="text-[9px] font-semibold">
            {agentInitial(card.agentName)}
          </span>
        </span>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ${tone.bg} ${tone.text} ${tone.ring}`}
          data-testid="kanban-card-status"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${tone.dot}`}
            aria-hidden
          />
          {tone.label}
        </span>
        <span
          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] ring-1 ${accent.chipBg} ${accent.chipText} ${accent.chipRing}`}
          data-testid="kanban-card-agent"
          data-accent={accent.name}
        >
          {card.agentName}
        </span>
      </div>

      <p
        className={`mt-1.5 text-[10px] text-ink-500 ${card.occurrence === "upcoming" ? "break-words" : "truncate"}`}
        data-testid="kanban-card-time"
      >
        <CardTimestamp card={card} now={now} />
      </p>
      {card.occurrence !== "upcoming" && card.scheduleReason && (
        <p className="mt-1 break-words text-[10px] text-ink-500" data-testid="kanban-schedule-reason">
          {scheduleReasonText(card.scheduleReason)}
        </p>
      )}
    </li>
  );
}

/**
 * The line that justifies the card's status.
 *
 * Each status has exactly one honest explanation, and every one of them
 * carries a real timestamp taken from the stored observation.
 */
function CardTimestamp({ card, now }: { card: KanbanCard; now: number | null }) {
  if (card.status === "running") {
    return (
      <>
        running for {formatMs(card.activeDurationMs)} · started{" "}
        <ClientTime iso={card.startedAt} />
      </>
    );
  }

  if (card.status === "completed") {
    return (
      <>
        last run <ClientTime iso={card.lastRunAt} />
        {card.lastDurationMs !== null
          ? ` · took ${formatMs(card.lastDurationMs)}`
          : ""}

      </>
    );
  }

  if (card.status === "failed") {
    // The failure time is the collector's own recorded completion of that
    // run. When it cannot be attributed to this run, the card says so —
    // the observation time is never presented as the moment of failure.
    return (
      <>
        {card.completedAt ? (
          <>
            failed <ClientTime iso={card.completedAt} />
          </>
        ) : (
          <>failed · completion time not recorded</>
        )}
        {card.errorReason ? ` · ${card.errorReason}` : ""}
      </>
    );
  }

  if (card.status === "scheduled") {
    const neutral = isNeutralStatus(card.lastRunStatus)
      ? ` · last run ${card.lastRunStatus}`
      : "";
    return card.nextRunAt ? (
      <>
        next run <time dateTime={card.nextRunAt}>{londonLabelWithAbbreviation(card.nextRunAt)}</time>
        {" · "}{countdown(card.nextRunAt, now)}
        {neutral}
      </>
    ) : <>next run time unknown</>;
  }

  // Unknown — always say why we cannot tell.
  if (card.unavailable) {
    return <>observation unusable — data unavailable</>;
  }
  if (card.stale) {
    return (
      <>
        observation <ClientTime iso={card.observedAt} /> — stale, status not
        trusted
      </>
    );
  }
  return (
    <>
      observation <ClientTime iso={card.observedAt} /> — no status evidence
      recorded
    </>
  );
}

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Countdown uses the same existing board clock, no per-card timers or polls. */
function countdown(iso: string, now: number | null): string {
  const target = Date.parse(iso);
  if (now === null || !Number.isFinite(target)) return "time unknown";
  const diff = target - now;
  if (diff <= 0) return "time passed";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "in <1m";
  if (minutes < 60) return `in ${minutes}m`;
  return `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function scheduleReasonText(reason: NonNullable<KanbanCard["scheduleReason"]>): string {
  switch (reason) {
    case "disabled": return "Schedule disabled";
    case "overdue": return "Next run overdue — awaiting fresh scheduler evidence";
    case "stale-next-run": return "Next run not advanced beyond recorded run";
    case "stale-observation": return "Next run unverified — stale observation";
    case "unavailable": return "Next run unverified — observation unavailable";
    default: return "Next run time unknown";
  }
}
