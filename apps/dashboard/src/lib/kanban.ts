/**
 * Live Kanban derivation — job cards on a board of status swimlanes.
 *
 * What this module is for
 * -----------------------
 * The live activity timeline answers "what changed?". The board answers the
 * other question: "what is every bot's work doing right now?" — one card
 * per scheduled job, sitting in the swimlane its own stored evidence puts
 * it in.
 *
 * The rules the board follows, and why
 * ------------------------------------
 * 1. **Every card is backed by a stored observation.** A card is derived
 *    from a real `SnapshotRecord` row and the real `JobSummary` entries
 *    inside it. Nothing is inferred from wall-clock time, from a schedule
 *    we were never told about, or from what a job "should" be doing.
 *
 * 2. **A status is only claimed when the evidence supports it.**
 *      - `running`  — the stored job record says a run is in flight.
 *      - `failed`   — the stored last-run status is a failure, or the
 *                      collector stored a failure label for the job.
 *      - `completed`— the stored last-run status is a success and the
 *                      collector recorded a completion time.
 *      - `queued`   — the scheduler still has the job enabled. The time is
 *                      only shown when the collector recorded one.
 *      - `unknown`  — the owning agent's observation is stale or unusable,
 *                      so no status can be trusted. This is never silently
 *                      downgraded to "idle".
 *
 * 3. **Stale and unavailable are explicit.** When the newest observation is
 *    older than the collector's staleness budget (or the collector recorded
 *    the host as unreachable), every card for that agent moves to the
 *    "Stale / Unknown" lane and says how old the observation is. The board
 *    never presents an old picture as a current one.
 *
 * 4. **Cards move, they do not multiply.** A card's identity is the job on
 *    an agent (`agentId|jobId`), so the same card survives a move between
 *    swimlanes. Each card also carries a stable `runId` identifying the
 *    specific run it refers to, so the same run is never shown twice and a
 *    new run is recognisable as new.
 *
 * 5. **Transitions are observed, never invented.** A transition exists only
 *    where two consecutive real observations of the same job disagree about
 *    its status. Two identical observations produce nothing.
 *
 * 6. **History is bounded.** The board caps the cards per lane and the
 *    number of retained transitions, so a long-lived fleet cannot grow the
 *    page without limit.
 */

/**
 * The status swimlanes, in board order.
 *
 * The order follows the life of a job: it waits, it runs, it finishes (or
 * gets stuck), and — when we cannot prove any of that — it sits in the
 * explicit "we do not know" lane rather than pretending to be idle.
 */
export const KANBAN_LANES = [
  {
    id: "queued",
    label: "Queued",
    hint: "Scheduled and waiting for its next run",
  },
  {
    id: "running",
    label: "Running",
    hint: "A run is in flight right now",
  },
  {
    id: "completed",
    label: "Completed",
    hint: "The last observed run succeeded",
  },
  {
    id: "failed",
    label: "Blocked",
    hint: "The last observed run failed",
  },
  {
    id: "unknown",
    label: "Stale / Unknown",
    hint: "No trustworthy evidence for this job",
  },
] as const;

/** One of the five board statuses. */
export type KanbanStatus = (typeof KANBAN_LANES)[number]["id"];

/**
 * Presentation tones per status.
 *
 * Every tone pairs a background, a text colour and a dot that are legible
 * on the dark board background, and each carries the plain-English label
 * used on cards and in the transition history. The label is always shown as
 * text next to the colour, so the board is never colour-only.
 */
export const KANBAN_STATUS_TONES: Record<
  KanbanStatus,
  { bg: string; text: string; ring: string; dot: string; label: string }
> = {
  queued: {
    bg: "bg-sky-500/10",
    text: "text-sky-200",
    ring: "ring-sky-500/30",
    dot: "bg-sky-400",
    label: "Queued",
  },
  running: {
    bg: "bg-amber-500/10",
    text: "text-amber-200",
    ring: "ring-amber-500/30",
    dot: "bg-amber-400",
    label: "Running",
  },
  completed: {
    bg: "bg-emerald-500/10",
    text: "text-emerald-200",
    ring: "ring-emerald-500/30",
    dot: "bg-emerald-400",
    label: "Completed",
  },
  failed: {
    bg: "bg-rose-500/10",
    text: "text-rose-200",
    ring: "ring-rose-500/30",
    dot: "bg-rose-400",
    label: "Blocked",
  },
  unknown: {
    bg: "bg-ink-800/60",
    text: "text-ink-300",
    ring: "ring-ink-700/40",
    dot: "bg-ink-500",
    label: "Stale / Unknown",
  },
};

/** Maximum cards rendered per lane. */
export const MAX_CARDS_PER_LANE = 50;

/** Maximum transitions kept in the bounded recent history. */
export const MAX_TRANSITIONS = 24;

/**
 * A single job card.
 *
 * `id` is stable for the life of the job on that agent — it is what React
 * keys on, so a card that moves from "Queued" to "Running" is the same
 * element moving, not a new one appearing.
 */
export interface KanbanCard {
  /** Stable card identity: `agentId|jobId`. Survives lane moves. */
  id: string;
  /** Stable identity of the run this card currently refers to. */
  runId: string;
  agentId: string;
  agentName: string;
  jobId: string;
  jobName: string;
  /** The status the stored evidence supports. */
  status: KanbanStatus;
  /** True when the scheduler still has this job enabled. */
  enabled: boolean;
  /** When the current run was first observed in flight. */
  startedAt: string | null;
  /** When the current run completed, when observed. */
  completedAt: string | null;
  /** The stored last-run time, as the collector recorded it. */
  lastRunAt: string | null;
  /** The stored next-run time, when the collector knew one. */
  nextRunAt: string | null;
  /** Elapsed time of the in-flight run, when known. */
  activeDurationMs: number | null;
  /** Duration of the last completed run, when known. */
  lastDurationMs: number | null;
  /** The collector's redacted failure label, when it stored one. */
  errorReason: string | null;
  /** The observation this card was derived from. */
  observedAt: string;
  /** Age of that observation, in ms. */
  observedAgeMs: number | null;
  /** Freshness of the owning agent's observation. */
  availability: AgentAvailability;
  /** True when the observation is too old to trust. */
  stale: boolean;
  /** True when the owning agent has no usable observation. */
  unavailable: boolean;
}

/** One observed status change of one job. */
export interface KanbanTransition {
  /** Deterministic id — the same pair of observations always yields it. */
  id: string;
  agentId: string;
  agentName: string;
  jobId: string;
  jobName: string;
  from: KanbanStatus;
  to: KanbanStatus;
  /** The observation that carried the change. */
  at: string;
  /** The run the change belongs to. */
  runId: string;
}

/** Per-agent roll-up shown in the board's legend. */
export interface KanbanAgentSummary {
  agentId: string;
  name: string;
  availability: AgentAvailability;
  /** ISO time of the newest observation, when there is one. */
  lastObservedAt: string | null;
  /** Age of the newest observation, in ms. */
  observedAgeMs: number | null;
  /** How many cards this agent owns on the board. */
  cardCount: number;
  /** How many of them are in flight. */
  runningCount: number;
  /** True when the agent has no observation at all. */
  noObservation: boolean;
}

/** The whole board. */
export interface KanbanBoard {
  /** Every card, in board order. */
  cards: KanbanCard[];
  /** The lanes, each with its own cards. */
  lanes: {
    id: KanbanStatus;
    label: string;
    hint: string;
    cards: KanbanCard[];
  }[];
  /** Bounded, newest-first list of observed transitions. */
  transitions: KanbanTransition[];
  /** Every known agent, including ones with no observation. */
  agents: KanbanAgentSummary[];
  /** Jobs that exist but are not scheduled and have not failed. */
  notScheduledCount: number;
  /** Up to five names of those jobs, for the board footer. */
  notScheduledNames: string[];
}

import type { JobSummary, SnapshotRecord } from "@openclaw-mc/shared";
import {
  deriveLiveAgentStates,
  snapshotAgeMs,
  STALE_AFTER_MS,
  type AgentAvailability,
} from "./live-state";

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Stored runtime statuses that mean "this run did not succeed". */
function isFailureStatus(status: string | null | undefined): boolean {
  return ["error", "failed", "failure", "timeout", "aborted"].includes(
    (status ?? "").toLowerCase(),
  );
}

/**
 * Freshness of an observation judged by the collector's own verdict.
 *
 * This is the right notion for *historical* observations: an observation
 * taken ten minutes ago was fresh when it was taken, and only the newest
 * observation can go stale with the passing of time.
 */
export function observationAvailability(
  snapshot: SnapshotRecord | undefined,
): AgentAvailability {
  if (!snapshot) return "unavailable";
  if (snapshot.health === "unreachable" || snapshot.health === "unknown") {
    return "unavailable";
  }
  if (snapshot.health === "stale") return "stale";
  return "fresh";
}

/**
 * Freshness of the newest observation, judged against the wall clock.
 *
 * Matches the rest of the dashboard (the agent cards, the office scene and
 * the detail view all use this exact rule), so the board can never disagree
 * with the agent card about whether a host is stale.
 */
export function currentAvailability(
  snapshot: SnapshotRecord | undefined,
  nowMs: number | null,
): AgentAvailability {
  const base = observationAvailability(snapshot);
  if (base !== "fresh") return base;
  const age = snapshotAgeMs(snapshot, nowMs);
  return age !== null && age > STALE_AFTER_MS ? "stale" : "fresh";
}

/**
 * The status a stored job record supports.
 *
 * `availability` is the freshness of the observation the job came from. If
 * that observation cannot be trusted, no status is claimed — the job is
 * reported as unknown rather than as a guess.
 */
export function deriveJobStatus(
  job: JobSummary,
  availability: AgentAvailability,
): KanbanStatus {
  if (availability !== "fresh") return "unknown";
  if (job.running) return "running";
  if (isFailureStatus(job.status) || job.errorReason) return "failed";
  if (job.lastRunAt) return "completed";
  if (job.enabled) return "queued";
  return "unknown";
}

/**
 * Whether a job belongs on the board at all.
 *
 * A job the scheduler no longer runs is retired: showing it as "completed"
 * forever would misrepresent it, and hiding it entirely would hide a
 * failure. So a retired job is left off the board *unless* its last run
 * failed — a blocked job stays visible.
 */
export function isBoardJob(job: JobSummary): boolean {
  if (job.running) return true;
  if (job.enabled) return true;
  return isFailureStatus(job.status) || !!job.errorReason;
}

/**
 * Identity of the run a card refers to.
 *
 * A run is identified by a marker that is assigned once, when the run is
 * first observed in flight, and never changes while the run lives:
 *
 *   - `prev:<time>`  — the completion time of the PREVIOUS run, which the
 *     collector keeps unchanged for the whole duration of the current one.
 *     It is therefore stable across refreshes and differs for every run.
 *   - `obs:<time>`   — the fallback when the job had never completed a
 *     run, so there is no previous completion to anchor on.
 *   - `done:<time>`  — a run that was already finished when we first saw
 *     it; it is identified by its own completion time.
 *   - `none`         — the job has never run.
 *
 * The prefixes keep the three cases apart, so two different runs of the
 * same job can never share an id.
 */
interface RunIdentity {
  marker: string;
  startedAt: string | null;
  completedAt: string | null;
  running: boolean;
}

/**
 * Walk one agent's observations and work out which run each job is on.
 *
 * The walk is forward-only over real stored observations. It never guesses:
 * a run is only "seen in flight" if some observation actually said so.
 */
function deriveRunIdentities(
  agentId: string,
  ordered: SnapshotRecord[],
): Map<string, RunIdentity> {
  const identities = new Map<string, RunIdentity>();
  const lastRunAtSeen = new Map<string, string | null>();

  for (const snapshot of ordered) {
    for (const job of snapshot.jobs ?? []) {
      const previous = identities.get(job.id);
      const seenLastRunAt = lastRunAtSeen.get(job.id) ?? null;
      // The stored completion time advanced while the job is still marked
      // as running: a previous run finished between two observations and
      // a new one started. That is a new run, not a continuation.
      const completionAdvanced =
        seenLastRunAt !== null &&
        job.lastRunAt !== null &&
        job.lastRunAt !== seenLastRunAt;

      if (job.running) {
        if (!previous || !previous.running || completionAdvanced) {
          identities.set(job.id, {
            marker: job.lastRunAt
              ? `prev:${job.lastRunAt}`
              : `obs:${snapshot.collectedAt}`,
            startedAt: snapshot.collectedAt,
            completedAt: null,
            running: true,
          });
        }
      } else if (previous?.running) {
        // The run finished between two observations.
        identities.set(job.id, {
          ...previous,
          completedAt: job.lastRunAt ?? snapshot.collectedAt,
          running: false,
        });
      } else if (job.lastRunAt && job.lastRunAt !== previous?.completedAt) {
        // A run completed that was never observed in flight.
        identities.set(job.id, {
          marker: `done:${job.lastRunAt}`,
          startedAt: null,
          completedAt: job.lastRunAt,
          running: false,
        });
      } else if (!previous) {
        // The job is known but has never run.
        identities.set(job.id, {
          marker: "none",
          startedAt: null,
          completedAt: null,
          running: false,
        });
      }

      lastRunAtSeen.set(job.id, job.lastRunAt ?? null);
    }
  }

  return identities;
}

/** Every agent's observations, oldest first. */
function observationsByAgent(
  snapshots: SnapshotRecord[],
): Map<string, SnapshotRecord[]> {
  const byAgent = new Map<string, SnapshotRecord[]>();
  for (const snapshot of snapshots) {
    if (!snapshot?.agentId) continue;
    const list = byAgent.get(snapshot.agentId) ?? [];
    list.push(snapshot);
    byAgent.set(snapshot.agentId, list);
  }
  for (const list of byAgent.values()) {
    list.sort(
      (a, b) => (parseMs(a.collectedAt) ?? 0) - (parseMs(b.collectedAt) ?? 0),
    );
  }
  return byAgent;
}

/** Options for {@link deriveKanbanBoard}. */
export interface KanbanBoardOptions {
  /** Wall clock used to age the newest observation. */
  nowMs: number | null;
  /** Agents known to the dashboard, including ones with no observation. */
  knownAgents?: { id: string; name: string }[];
  /** Maximum cards per lane. */
  maxCardsPerLane?: number;
  /** Maximum transitions retained in the bounded history. */
  maxTransitions?: number;
}

/**
 * Build the whole board from the stored observations.
 *
 * The only input is the snapshot history the dashboard already holds; no
 * new poll, no extra request, no write.
 */
export function deriveKanbanBoard(
  snapshots: SnapshotRecord[],
  options: KanbanBoardOptions,
): KanbanBoard {
  const {
    nowMs,
    knownAgents = [],
    maxCardsPerLane = MAX_CARDS_PER_LANE,
    maxTransitions = MAX_TRANSITIONS,
  } = options;

  const byAgent = observationsByAgent(snapshots);
  const liveStates = deriveLiveAgentStates(snapshots, nowMs);

  const cards: KanbanCard[] = [];
  const transitions: KanbanTransition[] = [];
  const notScheduledNames: string[] = [];
  let notScheduledCount = 0;

  for (const [agentId, ordered] of byAgent) {
    const newest = ordered[ordered.length - 1];
    const availability = liveStates.get(agentId)?.availability ?? "unavailable";
    const agentName = newest?.name ?? agentId;
    const identities = deriveRunIdentities(agentId, ordered);

    const seenJobIds = new Set<string>();
    for (const job of newest?.jobs ?? []) {
      // A duplicated job record in one observation is still one job.
      if (seenJobIds.has(job.id)) continue;
      seenJobIds.add(job.id);
      if (!isBoardJob(job)) {
        notScheduledCount += 1;
        if (notScheduledNames.length < 5) notScheduledNames.push(job.name);
        continue;
      }

      const identity = identities.get(job.id);
      const status = deriveJobStatus(job, availability);
      const age = snapshotAgeMs(newest, nowMs);

      cards.push({
        id: `${agentId}|${job.id}`,
        runId: `${agentId}|${job.id}|${identity?.marker ?? "none"}`,
        agentId,
        agentName,
        jobId: job.id,
        jobName: job.name,
        status,
        enabled: job.enabled,
        startedAt: identity?.startedAt ?? null,
        completedAt: identity?.completedAt ?? null,
        lastRunAt: job.lastRunAt ?? null,
        nextRunAt: job.nextRunAt ?? null,
        activeDurationMs:
          typeof job.activeDurationMs === "number" ? job.activeDurationMs : null,
        lastDurationMs:
          typeof job.lastDurationMs === "number" ? job.lastDurationMs : null,
        errorReason: job.errorReason ?? null,
        observedAt: newest.collectedAt,
        observedAgeMs: age,
        availability,
        stale: availability === "stale",
        unavailable: availability === "unavailable",
      });
    }

    // Observed transitions: only where two consecutive real observations
    // disagree about the status of the same job.
    for (let i = 1; i < ordered.length; i++) {
      const older = ordered[i - 1];
      const newer = ordered[i];
      const olderAvailability = observationAvailability(older);
      const newerAvailability = observationAvailability(newer);
      const olderJobs = new Map(
        (older.jobs ?? []).map((j) => [j.id, j] as const),
      );

      const seenTransitionJobs = new Set<string>();
      for (const job of newer.jobs ?? []) {
        if (seenTransitionJobs.has(job.id)) continue;
        seenTransitionJobs.add(job.id);
        if (!isBoardJob(job)) continue;
        const before = olderJobs.get(job.id);
        if (!before) continue;
        const from = deriveJobStatus(before, olderAvailability);
        const to = deriveJobStatus(job, newerAvailability);
        if (from === to) continue;

        const identity = identities.get(job.id);
        transitions.push({
          id: `${agentId}|${newer.collectedAt}|${job.id}|${from}>${to}`,
          agentId,
          agentName: newer.name ?? agentId,
          jobId: job.id,
          jobName: job.name,
          from,
          to,
          at: newer.collectedAt,
          runId: `${agentId}|${job.id}|${identity?.marker ?? "none"}`,
        });
      }
    }
  }

  transitions.sort(
    (a, b) => (parseMs(b.at) ?? 0) - (parseMs(a.at) ?? 0),
  );

  const lanes = KANBAN_LANES.map((lane) => ({
    id: lane.id,
    label: lane.label,
    hint: lane.hint,
    cards: sortCards(
      cards.filter((c) => c.status === lane.id),
    ).slice(0, Math.max(0, maxCardsPerLane)),
  }));

  const cardsByAgent = new Map<string, KanbanCard[]>();
  for (const card of cards) {
    const list = cardsByAgent.get(card.agentId) ?? [];
    list.push(card);
    cardsByAgent.set(card.agentId, list);
  }

  const agents: KanbanAgentSummary[] = [];
  const seenAgentIds = new Set<string>();

  for (const agent of knownAgents) {
    seenAgentIds.add(agent.id);
    const state = liveStates.get(agent.id);
    const owned = cardsByAgent.get(agent.id) ?? [];
    agents.push({
      agentId: agent.id,
      name: agent.name,
      availability: state?.availability ?? "unavailable",
      lastObservedAt: state?.lastObservedAt ?? null,
      observedAgeMs: state?.observedAgeMs ?? null,
      cardCount: owned.length,
      runningCount: owned.filter((c) => c.status === "running").length,
      noObservation: !state?.hasData,
    });
  }

  for (const [agentId, state] of liveStates) {
    if (seenAgentIds.has(agentId)) continue;
    const owned = cardsByAgent.get(agentId) ?? [];
    agents.push({
      agentId,
      name: state.name || agentId,
      availability: state.availability,
      lastObservedAt: state.lastObservedAt,
      observedAgeMs: state.observedAgeMs,
      cardCount: owned.length,
      runningCount: owned.filter((c) => c.status === "running").length,
      noObservation: !state.hasData,
    });
  }

  agents.sort((a, b) => a.name.localeCompare(b.name));

  return {
    cards,
    lanes,
    transitions: transitions.slice(0, Math.max(0, maxTransitions)),
    agents,
    notScheduledCount,
    notScheduledNames,
  };
}

/**
 * Order cards inside a lane so the ones that matter most come first.
 *
 * Running cards are ordered by how long they have been running (longest
 * first), failures and completions by recency, and queued cards by how
 * soon they are due.
 */
function sortCards(cards: KanbanCard[]): KanbanCard[] {
  return cards.slice().sort((a, b) => {
    if (a.status === "running" && b.status === "running") {
      return (b.activeDurationMs ?? 0) - (a.activeDurationMs ?? 0);
    }
    if (a.status === "queued" && b.status === "queued") {
      const aNext = parseMs(a.nextRunAt) ?? Number.POSITIVE_INFINITY;
      const bNext = parseMs(b.nextRunAt) ?? Number.POSITIVE_INFINITY;
      if (aNext !== bNext) return aNext - bNext;
    }
    const aAt = parseMs(a.lastRunAt) ?? parseMs(a.observedAt) ?? 0;
    const bAt = parseMs(b.lastRunAt) ?? parseMs(b.observedAt) ?? 0;
    return bAt - aAt;
  });
}
