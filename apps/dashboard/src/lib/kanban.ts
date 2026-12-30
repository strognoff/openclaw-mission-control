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
 *      - `running`   — the stored job record says a run is in flight.
 *      - `failed`    — the stored last-run status is a recognised failure,
 *                       or the collector stored an unclassifiable failure
 *                       label for the job.
 *      - `completed` — the stored last-run status is a recognised success
 *                       **and** the collector recorded a completion time.
 *                       A completion time on its own proves nothing: the
 *                       same field also carries the time of a run that was
 *                       skipped or cancelled.
 *      - `scheduled` — the scheduler still has the job enabled **and** we
 *                       know when it runs next (a recorded next-run time) or
 *                       that it is waiting (an explicit queued/pending
 *                       status). "Enabled" alone only means "not retired".
 *      - `unknown`   — the owning agent's observation is stale or unusable,
 *                       or the stored record supports no status at all.
 *                       This is never silently downgraded to "idle".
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
    id: "scheduled",
    label: "Scheduled",
    hint: "Waiting for a known next run",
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
    hint: "No status the stored evidence supports",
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
  scheduled: {
    bg: "bg-sky-500/10",
    text: "text-sky-200",
    ring: "ring-sky-500/30",
    dot: "bg-sky-400",
    label: "Scheduled",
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

/**
 * Maximum cards rendered per lane by default.
 *
 * The cap bounds the page; it does not hide work. The lane's count always
 * shows how many jobs the lane really holds, and a lane that is over the
 * cap says so ("showing 100 of 143") and can be expanded by the reader.
 */
export const MAX_CARDS_PER_LANE = 100;

/**
 * Maximum cards rendered per lane once the reader asks to see the rest.
 *
 * The expansion is client-only — it re-uses the cards the board already
 * holds — but it is still finite, so a lane with a pathological number of
 * jobs cannot grow the page without limit.
 */
export const MAX_CARDS_PER_LANE_EXPANDED = 500;

/** Maximum transitions kept in the bounded recent history. */
export const MAX_TRANSITIONS = 24;

/**
 * A single job card.
 *
 * `id` is stable for the life of the job on that agent — it is what React
 * keys on, so a card that moves from "Scheduled" to "Running" is the same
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
  /**
   * The native runtime status the collector stored for the job.
   *
   * While the job is not running this is the outcome of its last run, which
   * is what lets a card say "last run skipped" rather than guess.
   */
  lastRunStatus: string | null;
  /** When the current run was first observed in flight. */
  startedAt: string | null;
  /**
   * When the current run completed, when that can be attributed.
   *
   * Null when the collector recorded no completion time for this run, or
   * when the recorded time still belongs to the previous run. The snapshot
   * time is never substituted for it.
   */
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
    /**
     * The cards this lane shows by default, in board order.
     *
     * At most `MAX_CARDS_PER_LANE` of them — see `totalCount` for how
     * many the lane really holds.
     */
    cards: KanbanCard[];
    /**
     * How many jobs this lane really holds.
     *
     * This is the whole truth about the lane, never the capped number of
     * cards that happen to be rendered, so the count on the board can
     * never disagree with the fleet.
     */
    totalCount: number;
    /** True when the per-lane cap hides cards from this lane. */
    truncated: boolean;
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

/* ------------------------------------------------------------------ *
 * The native status vocabulary
 *
 * The collector stores the scheduler's own runtime status verbatim. The
 * statuses the board understands are listed here, so "what does this
 * label mean" is answered in exactly one place.
 * ------------------------------------------------------------------ */

/** Native statuses that mean "the run succeeded". */
const SUCCESS_STATUSES = ["ok", "success", "succeeded"];

/** Native statuses that mean "the run failed". */
const FAILURE_STATUSES = ["error", "failed", "failure", "timeout", "aborted"];

/**
 * Native statuses that mean "the run did not happen".
 *
 * A skipped or cancelled run is neither a success nor a failure. It must
 * never be shown as Completed, and it must never be shown as Blocked
 * either.
 */
const NEUTRAL_STATUSES = [
  "skipped",
  "cancelled",
  "canceled",
  "missed",
  "deferred",
];

/** Native statuses that mean "the job is waiting to run". */
const SCHEDULED_STATUSES = ["queued", "pending"];

/** Native statuses that mean "we have no outcome evidence". */
const NO_EVIDENCE_STATUSES = ["unknown", "none", ""];

/** Lower-case and trim a native status label. */
export function normaliseStatus(status: string | null | undefined): string {
  if (typeof status !== "string") return "";
  return status.trim().toLowerCase();
}

/** True when the label is one the board understands. */
export function isNativeStatusLabel(status: string | null | undefined): boolean {
  const label = normaliseStatus(status);
  if (!label) return false;
  return (
    SUCCESS_STATUSES.includes(label) ||
    FAILURE_STATUSES.includes(label) ||
    NEUTRAL_STATUSES.includes(label) ||
    SCHEDULED_STATUSES.includes(label) ||
    NO_EVIDENCE_STATUSES.includes(label)
  );
}

/** True when the label means "the run succeeded". */
export function isSuccessStatus(status: string | null | undefined): boolean {
  return SUCCESS_STATUSES.includes(normaliseStatus(status));
}

/** True when the label means "the run failed". */
export function isFailureStatus(status: string | null | undefined): boolean {
  return FAILURE_STATUSES.includes(normaliseStatus(status));
}

/** True when the label means "the run was skipped or cancelled". */
export function isNeutralStatus(status: string | null | undefined): boolean {
  return NEUTRAL_STATUSES.includes(normaliseStatus(status));
}

/** True when the label means "the job is waiting to run". */
export function isScheduledStatus(status: string | null | undefined): boolean {
  return SCHEDULED_STATUSES.includes(normaliseStatus(status));
}

/** True when the label means "no outcome was recorded". */
export function isNoEvidenceStatus(status: string | null | undefined): boolean {
  return NO_EVIDENCE_STATUSES.includes(normaliseStatus(status));
}

/** True when the value is a usable timestamp. */
export function isValidTimestamp(value: string | null | undefined): boolean {
  return parseMs(value) !== null;
}

/**
 * The failure label on a job record, when there is one.
 *
 * A failure is claimed when the collector stored a recognised failure
 * status on either channel, or when it stored a label we cannot classify
 * on the failure channel: an unclassifiable label is treated as a failure
 * rather than quietly dropped. A neutral label ("skipped", "cancelled") and
 * a no-evidence label ("unknown") are never failures.
 */
function jobFailureLabel(job: JobSummary): string | null {
  const status = normaliseStatus(job.status);
  const reason = normaliseStatus(job.errorReason);
  if (isFailureStatus(status)) return job.status;
  if (isFailureStatus(reason)) return job.errorReason;
  if (reason && !isNativeStatusLabel(reason)) return job.errorReason;
  return null;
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
 *
 * The rules are applied in this order, first match wins:
 *
 *   1. the observation is not fresh            -> unknown
 *   2. a run is in flight                       -> running
 *   3. a failure is on the record               -> failed
 *   4. a success status and a completion time   -> completed
 *   5. enabled, with a known next run           -> scheduled
 *   6. otherwise                                -> unknown
 *
 * A neutral outcome (skipped, cancelled) blocks rule 4 and never triggers
 * rule 3: it is not a success and it is not a failure.
 */
export function deriveJobStatus(
  job: JobSummary,
  availability: AgentAvailability,
): KanbanStatus {
  if (availability !== "fresh") return "unknown";
  if (job.running) return "running";
  if (jobFailureLabel(job)) return "failed";

  const status = normaliseStatus(job.status);
  const reason = normaliseStatus(job.errorReason);
  const neutral = isNeutralStatus(status) || isNeutralStatus(reason);

  if (!neutral && isSuccessStatus(status) && isValidTimestamp(job.lastRunAt)) {
    return "completed";
  }

  if (
    job.enabled &&
    (isValidTimestamp(job.nextRunAt) ||
      isScheduledStatus(status) ||
      isScheduledStatus(reason))
  ) {
    return "scheduled";
  }

  return "unknown";
}

/**
 * Whether a job belongs on the board at all.
 *
 * A job the scheduler no longer runs is retired: showing it as "completed"
 * forever would misrepresent it, and hiding it entirely would hide a
 * failure. So a retired job is left off the board *unless* its last run
 * failed — a blocked job stays visible. A retired job whose last run was
 * merely skipped or cancelled has nothing to report and leaves the board.
 */
export function isBoardJob(job: JobSummary): boolean {
  if (job.running) return true;
  if (job.enabled) return true;
  return jobFailureLabel(job) !== null;
}

/**
 * Identity of the run a card refers to.
 *
 * A run is identified by a marker that is assigned once, when the run is
 * first observed, and never changes while the run lives:
 *
 *   - `run:<time>`  — the collector's own record of when the in-flight run
 *     started. The collector writes `collectedAt` and measures
 *     `activeDurationMs` from the same clock instant, so the difference
 *     between them is exactly the run's start. It is therefore stable
 *     across refreshes *and* across the bounded sliding window: dropping
 *     older observations cannot change it.
 *   - `prev:<time>` — the fallback when the run's start cannot be derived
 *     (the collector stored no elapsed time): the completion time of the
 *     previous run, which the collector keeps unchanged for the whole
 *     duration of the current one.
 *   - `done:<time>` — a run that was already finished when we first saw
 *     it; it is identified by its own completion time.
 *   - `none`        — the job has never run.
 *
 * The prefixes keep the cases apart, so two different runs of the same job
 * can never share an id.
 */
interface RunIdentity {
  marker: string;
  startedAt: string | null;
  completedAt: string | null;
  running: boolean;
  /**
   * The completion time observed while this run was in flight.
   *
   * The collector holds the previous run's completion time unchanged for
   * the whole duration of the current run, so this is what tells us
   * whether a later completion time belongs to *this* run or still refers
   * to the previous one.
   */
  anchorLastRunAt: string | null;
  /** The derived start of the in-flight run, when there is one. */
  startKey: string | null;
}

/**
 * The instant the collector recorded the start of the in-flight run.
 *
 * `collectedAt` and `activeDurationMs` come from the same clock instant
 * in the collector, so their difference is exactly the run's start.
 */
function runStartMs(
  job: JobSummary,
  snapshot: SnapshotRecord,
): number | null {
  const collected = parseMs(snapshot.collectedAt);
  if (collected === null) return null;
  const active = job.activeDurationMs;
  if (typeof active !== "number" || !Number.isFinite(active) || active < 0) {
    return null;
  }
  return collected - active;
}

/** The marker for a run observed in flight. */
function runMarkerFor(job: JobSummary, snapshot: SnapshotRecord): string {
  const start = runStartMs(job, snapshot);
  if (start !== null) return `run:${new Date(start).toISOString()}`;
  if (job.lastRunAt) return `prev:${job.lastRunAt}`;
  return `obs:${snapshot.collectedAt}`;
}

/**
 * Walk one agent's observations and work out which run each job is on.
 *
 * The walk is forward-only over real stored observations. It never guesses:
 * a run is only "seen in flight" if some observation actually said so, and
 * a completion time is only attributed to a run when it demonstrably
 * advanced past the time observed while the run was in flight.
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
      const start = runStartMs(job, snapshot);
      const startKey = start === null ? null : new Date(start).toISOString();

      if (job.running) {
        // A new run starts when we see one for the first time, when the
        // previous one finished, or when the collector's record of the run
        // start moved — that is the signal that a different run began.
        const newRun =
          !previous ||
          !previous.running ||
          (previous.startKey !== null &&
            startKey !== null &&
            startKey !== previous.startKey);

        if (newRun) {
          identities.set(job.id, {
            marker: runMarkerFor(job, snapshot),
            startedAt:
              startKey ??
              (previous && previous.running ? previous.startedAt : null) ??
              snapshot.collectedAt,
            completedAt: null,
            running: true,
            anchorLastRunAt: job.lastRunAt ?? null,
            startKey,
          });
        }
      } else if (previous?.running) {
        // The run finished between two observations. Its completion time
        // is the collector's own recorded completion — and only when that
        // value demonstrably belongs to this run. If the collector still
        // reports the previous run's time, we do not know when this run
        // ended, and the card says so instead of guessing.
        const finished =
          job.lastRunAt !== null &&
          (previous.anchorLastRunAt === null ||
            job.lastRunAt !== previous.anchorLastRunAt);

        identities.set(job.id, {
          ...previous,
          completedAt: finished ? job.lastRunAt : null,
          running: false,
        });
      } else if (job.lastRunAt && job.lastRunAt !== previous?.completedAt) {
        // A run completed that was never observed in flight.
        identities.set(job.id, {
          marker: `done:${job.lastRunAt}`,
          startedAt: null,
          completedAt: job.lastRunAt,
          running: false,
          anchorLastRunAt: job.lastRunAt,
          startKey: null,
        });
      } else if (!previous) {
        // The job is known but has never run.
        identities.set(job.id, {
          marker: "none",
          startedAt: null,
          completedAt: null,
          running: false,
          anchorLastRunAt: null,
          startKey: null,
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
        lastRunStatus: job.status ?? null,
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

  const lanes = KANBAN_LANES.map((lane) => {
    const all = sortCards(cards.filter((c) => c.status === lane.id));
    const visible = all.slice(0, Math.max(0, maxCardsPerLane));
    return {
      id: lane.id,
      label: lane.label,
      hint: lane.hint,
      cards: visible,
      // The count is the truth about the lane, never the capped number of
      // cards that happen to be rendered.
      totalCount: all.length,
      truncated: all.length > visible.length,
    };
  });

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
 * The cards a lane shows, with the reader's "show all" applied or not.
 *
 * The expanded list is built from the cards the board already holds, so
 * revealing more of a lane costs no request and no poll — it is purely a
 * client-side view of data that is already in memory. It is still finite
 * (see `MAX_CARDS_PER_LANE_EXPANDED`), so a lane with a pathological
 * number of jobs cannot grow the page without limit.
 */
export function laneCards(
  board: KanbanBoard,
  laneId: KanbanStatus,
  expanded: boolean,
): KanbanCard[] {
  if (!expanded) {
    const lane = board.lanes.find((l) => l.id === laneId);
    return lane ? lane.cards : [];
  }
  return sortCards(board.cards.filter((c) => c.status === laneId)).slice(
    0,
    MAX_CARDS_PER_LANE_EXPANDED,
  );
}

/**
 * Order cards inside a lane so the ones that matter most come first.
 *
 * Running cards are ordered by how long they have been running (longest
 * first), failures and completions by recency, and scheduled cards by how
 * soon they are due.
 */
function sortCards(cards: KanbanCard[]): KanbanCard[] {
  return cards.slice().sort((a, b) => {
    if (a.status === "running" && b.status === "running") {
      return (b.activeDurationMs ?? 0) - (a.activeDurationMs ?? 0);
    }
    if (a.status === "scheduled" && b.status === "scheduled") {
      const aNext = parseMs(a.nextRunAt) ?? Number.POSITIVE_INFINITY;
      const bNext = parseMs(b.nextRunAt) ?? Number.POSITIVE_INFINITY;
      if (aNext !== bNext) return aNext - bNext;
    }
    const aAt = parseMs(a.lastRunAt) ?? parseMs(a.observedAt) ?? 0;
    const bAt = parseMs(b.lastRunAt) ?? parseMs(b.observedAt) ?? 0;
    return bAt - aAt;
  });
}
