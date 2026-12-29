/**
 * Live state derivation from stored collector snapshots.
 *
 * Why this module exists
 * ----------------------
 * Mission Control V2 stores one row per collector poll (`Snapshot` rows) and
 * one `Agent` row per monitored host. The `Agent.currentStatus` column is
 * written once per ingest from the snapshot's `status` field, so it is a
 * *single point in time* value: it says what the collector saw when it last
 * pushed, and it never changes unless a new snapshot arrives. Rendering
 * that column alone produces exactly the failure this module fixes:
 *
 *   - an agent whose last ingest was before a restart keeps showing its
 *     old status forever ("waiting" for a host that is actually busy or
 *     gone),
 *   - there is no way to say "nothing is running" as opposed to "we have
 *     no idea", because both look like an empty string,
 *   - there is no way to show *when* something was last observed.
 *
 * So the dashboard derives the live picture from the snapshot records
 * themselves — the real, stored observations — instead of from a cached
 * column. Every value below is computed from fields that exist in the
 * stored rows. Nothing is invented:
 *
 *   - `availability` is `fresh` / `stale` / `unavailable`, decided by the
 *     age of the newest stored snapshot for that agent and the health the
 *     collector recorded with it,
 *   - `activity` is `running` (a job was in flight when the snapshot was
 *     taken), `idle` (the snapshot was taken and nothing was running),
 *     `stale` (the newest observation is too old to trust) or `unavailable`
 *     (no observation exists at all),
 *   - "no running jobs" and "data unavailable" are therefore different
 *     states with different wording, never the same empty string,
 *   - `gateway` reflects the gateway's own readiness verdict as stored,
 *   - `lastRun` / `nextRun` carry the real job names and timestamps.
 *
 * The activity feed is derived the same way: entries are the *differences*
 * between two consecutive real stored snapshots (a job that started, a job
 * that finished, a status change, a gateway change). A snapshot pair that
 * shows no difference produces no entry — the feed never invents motion.
 */

import type { SnapshotRecord } from "@openclaw-mc/shared";

/**
 * A snapshot older than this is reported as stale.
 *
 * The collector polls roughly once a minute per host, so three minutes is
 * two missed polls plus slack. The value matches the collector's own
 * staleness budget (`staleAfterMs` default) so the dashboard and the
 * collector agree on what "stale" means.
 */
export const STALE_AFTER_MS = 180_000;

/** Can the newest stored observation be trusted as "now"? */
export type AgentAvailability = "fresh" | "stale" | "unavailable";

/** What the agent was doing at the time of the newest observation. */
export type AgentActivity = "running" | "idle" | "stale" | "unavailable";

/** Gateway readiness, as recorded by the collector. */
export type GatewayState = "ready" | "degraded" | "unreachable" | "unknown";

export interface RunningJobView {
  id: string;
  name: string;
  activeDurationMs: number | null;
}

export interface LastRunView {
  id: string;
  name: string;
  status: string | null;
  at: string;
  durationMs: number | null;
}

export interface NextRunView {
  id: string;
  name: string;
  at: string;
}

export interface LiveAgentState {
  agentId: string;
  name: string;
  /** Whether the newest observation can be trusted as current. */
  availability: AgentAvailability;
  /** What the agent was doing when it was last observed. */
  activity: AgentActivity;
  /** Short label for the state pill: Running / Idle / Stale / Unavailable. */
  headline: string;
  /** One sentence explaining the state, with only real numbers in it. */
  detail: string;
  gateway: GatewayState;
  /** The raw gateway status word the collector stored, when there was one. */
  gatewayStatus: string | null;
  runningJobs: RunningJobView[];
  runningCount: number;
  /** Jobs seen in the newest observation. */
  observedJobCount: number;
  /** Jobs the scheduler reports as enabled. */
  enabledJobCount: number;
  /** Jobs whose last observed run status is a failure. */
  failedRunCount: number;
  lastRun: LastRunView | null;
  nextRun: NextRunView | null;
  /** ISO timestamp of the newest stored observation. */
  lastObservedAt: string | null;
  /** Age of the newest stored observation in ms. */
  observedAgeMs: number | null;
  /** The status word stored with the snapshot (IDLE / WORKING / ...). */
  snapshotStatus: string | null;
  /** Short failure label recorded with the snapshot, if any. */
  errorReason: string | null;
  /** False when nothing at all is known about this agent. */
  hasData: boolean;
}

/** Kinds of real, observed change between two consecutive snapshots. */
export type ActivityKind =
  | "job_started"
  | "job_finished"
  | "job_status"
  | "status_changed"
  | "gateway_changed"
  | "health_changed"
  | "observed";

/**
 * Sprite presentation per live activity — one source for the office scene,
 * the grid card and the detail hero.
 *
 * These are *presentation* only: which sprite an agent gets is decided by
 * the derived activity (running / idle / stale / unavailable), never by a
 * cached status column.
 */
export const ACTIVITY_SPRITES: Record<
  AgentActivity,
  { ringClass: string; bodyClass: string; label: string }
> = {
  running: {
    ringClass: "bg-amber-400/70",
    bodyClass: "bg-amber-300",
    label: "running",
  },
  idle: {
    ringClass: "bg-emerald-400/70",
    bodyClass: "bg-emerald-300",
    label: "idle",
  },
  stale: {
    ringClass: "bg-sky-400/60",
    bodyClass: "bg-sky-300",
    label: "stale",
  },
  unavailable: {
    ringClass: "bg-ink-700/70",
    bodyClass: "bg-ink-600",
    label: "unavailable",
  },
};

/** Pill / badge tones per live activity. */
export const ACTIVITY_TONES: Record<
  AgentActivity,
  { bg: string; text: string; ring: string; dot: string }
> = {
  running: {
    bg: "bg-amber-500/10",
    text: "text-amber-200",
    ring: "ring-amber-500/30",
    dot: "bg-amber-400",
  },
  idle: {
    bg: "bg-emerald-500/10",
    text: "text-emerald-200",
    ring: "ring-emerald-500/30",
    dot: "bg-emerald-400",
  },
  stale: {
    bg: "bg-sky-500/10",
    text: "text-sky-200",
    ring: "ring-sky-500/30",
    dot: "bg-sky-400",
  },
  unavailable: {
    bg: "bg-ink-800",
    text: "text-ink-300",
    ring: "ring-ink-700",
    dot: "bg-ink-500",
  },
};

/** Badge tones per observed-change kind, used by the activity feed. */
export const ACTIVITY_KIND_TONES: Record<
  ActivityKind,
  { bg: string; text: string; ring: string; dot: string }
> = {
  job_started: {
    bg: "bg-amber-500/10",
    text: "text-amber-200",
    ring: "ring-amber-500/30",
    dot: "bg-amber-400",
  },
  job_finished: {
    bg: "bg-emerald-500/10",
    text: "text-emerald-200",
    ring: "ring-emerald-500/30",
    dot: "bg-emerald-400",
  },
  job_status: {
    bg: "bg-indigo-500/10",
    text: "text-indigo-200",
    ring: "ring-indigo-500/30",
    dot: "bg-indigo-400",
  },
  status_changed: {
    bg: "bg-fuchsia-500/10",
    text: "text-fuchsia-200",
    ring: "ring-fuchsia-500/30",
    dot: "bg-fuchsia-400",
  },
  gateway_changed: {
    bg: "bg-sky-500/10",
    text: "text-sky-200",
    ring: "ring-sky-500/30",
    dot: "bg-sky-400",
  },
  health_changed: {
    bg: "bg-rose-500/10",
    text: "text-rose-200",
    ring: "ring-rose-500/30",
    dot: "bg-rose-400",
  },
  observed: {
    bg: "bg-ink-800",
    text: "text-ink-300",
    ring: "ring-ink-700",
    dot: "bg-ink-500",
  },
};

/** Badge tone per gateway readiness verdict. */
export const GATEWAY_TONES: Record<
  GatewayState,
  { bg: string; text: string; ring: string; dot: string }
> = {
  ready: {
    bg: "bg-emerald-500/10",
    text: "text-emerald-200",
    ring: "ring-emerald-500/30",
    dot: "bg-emerald-400",
  },
  degraded: {
    bg: "bg-amber-500/10",
    text: "text-amber-200",
    ring: "ring-amber-500/30",
    dot: "bg-amber-400",
  },
  unreachable: {
    bg: "bg-rose-500/10",
    text: "text-rose-200",
    ring: "ring-rose-500/30",
    dot: "bg-rose-400",
  },
  unknown: {
    bg: "bg-ink-800",
    text: "text-ink-300",
    ring: "ring-ink-700",
    dot: "bg-ink-500",
  },
};

export interface ActivityEntry {
  /** Deterministic id — same pair of snapshots always yields the same id. */
  id: string;
  agentId: string;
  agentName: string;
  kind: ActivityKind;
  /** Short label, e.g. "job started". */
  label: string;
  /** What actually changed, in plain words. */
  detail: string;
  /** ISO timestamp of the observation that carried the change. */
  at: string;
  /** Snapshot status at that moment, when known. */
  status: string | null;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isFailureStatus(status: string | null | undefined): boolean {
  return ["error", "failed", "failure", "timeout"].includes(
    (status ?? "").toLowerCase(),
  );
}

/** Human duration for an age/duration in ms. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * Age of a snapshot in ms.
 *
 * `nowMs` may be null during server rendering (no wall clock yet); the age
 * is then measured against the snapshot's own timestamp, which yields 0 and
 * keeps the server and client renders consistent.
 */
export function snapshotAgeMs(
  snapshot: SnapshotRecord | undefined,
  nowMs: number | null,
): number | null {
  if (!snapshot) return null;
  const collected = parseMs(snapshot.collectedAt);
  if (collected === null) return null;
  if (nowMs === null) return 0;
  return Math.max(0, nowMs - collected);
}

/** Map the stored gateway status word onto the four states we render. */
export function gatewayState(snapshot: SnapshotRecord | undefined): GatewayState {
  const status = snapshot?.gateway?.status;
  if (typeof status !== "string") return "unknown";
  const word = status.toLowerCase();
  if (word === "ready") return "ready";
  if (word === "degraded") return "degraded";
  if (word === "unreachable") return "unreachable";
  return "unknown";
}

/**
 * Derive the live picture for one agent from its newest stored snapshot.
 *
 * `snapshot` may be undefined — that is the "we have never heard from this
 * host" case, which is reported as unavailable rather than as idle.
 */
export function deriveLiveAgentState(
  snapshot: SnapshotRecord | undefined,
  nowMs: number | null,
): LiveAgentState {
  const base: LiveAgentState = {
    agentId: snapshot?.agentId ?? "",
    name: snapshot?.name ?? "",
    availability: "unavailable",
    activity: "unavailable",
    headline: "Unavailable",
    detail: "No observation received for this agent — data unavailable.",
    gateway: "unknown",
    gatewayStatus: null,
    runningJobs: [],
    runningCount: 0,
    observedJobCount: 0,
    enabledJobCount: 0,
    failedRunCount: 0,
    lastRun: null,
    nextRun: null,
    lastObservedAt: null,
    observedAgeMs: null,
    snapshotStatus: null,
    errorReason: null,
    hasData: false,
  };

  if (!snapshot) return base;

  const age = snapshotAgeMs(snapshot, nowMs);
  const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  const running = jobs.filter((j) => j.running);
  const lastRunCandidates = jobs
    .filter((j) => parseMs(j.lastRunAt) !== null)
    .sort(
      (a, b) => (parseMs(b.lastRunAt) ?? 0) - (parseMs(a.lastRunAt) ?? 0),
    );
  const nextRunCandidates = jobs
    .filter((j) => j.enabled && parseMs(j.nextRunAt) !== null)
    .sort((a, b) => (parseMs(a.nextRunAt) ?? 0) - (parseMs(b.nextRunAt) ?? 0));

  const lastRun = lastRunCandidates[0]
    ? {
        id: lastRunCandidates[0].id,
        name: lastRunCandidates[0].name,
        status: lastRunCandidates[0].status ?? null,
        at: lastRunCandidates[0].lastRunAt as string,
        durationMs:
          typeof lastRunCandidates[0].lastDurationMs === "number"
            ? lastRunCandidates[0].lastDurationMs
            : null,
      }
    : null;
  const nextRun = nextRunCandidates[0]
    ? {
        id: nextRunCandidates[0].id,
        name: nextRunCandidates[0].name,
        at: nextRunCandidates[0].nextRunAt as string,
      }
    : null;

  // A stored health of "unreachable"/"unknown" is a real observation of a
  // broken host — it is not the same as having no observation at all.
  const storedHealth = snapshot.health;
  const stale =
    age === null ? true : age > STALE_AFTER_MS || storedHealth === "stale";
  const unusable =
    storedHealth === "unreachable" || storedHealth === "unknown";

  const availability: AgentAvailability = unusable
    ? "unavailable"
    : stale
      ? "stale"
      : "fresh";

  let activity: AgentActivity;
  let headline: string;
  let detail: string;

  if (availability === "unavailable") {
    activity = "unavailable";
    headline = "Unavailable";
    detail = storedHealth === "unreachable"
      ? "Last observation reported the host as unreachable — data unavailable."
      : "Last observation was not usable — data unavailable.";
  } else if (availability === "stale") {
    activity = "stale";
    headline = "Stale";
    detail = `Last observation ${formatDuration(age)} ago — snapshot is stale.`;
  } else if (running.length > 0) {
    activity = "running";
    headline = "Running";
    const names = running.map((j) => j.name).join(" · ");
    const elapsed = running
      .map((j) => formatDuration(j.activeDurationMs))
      .join(" / ");
    detail = `${running.length} job${running.length === 1 ? "" : "s"} running — ${names}${
      elapsed && elapsed !== "—" ? ` (${elapsed})` : ""
    }.`;
  } else {
    activity = "idle";
    headline = "Idle";
    detail = lastRun
      ? `No scheduled job running. Last run: ${lastRun.name}${
          lastRun.status ? ` (${lastRun.status})` : ""
        }.`
      : "No scheduled job running. No completed run observed yet.";
  }

  return {
    ...base,
    agentId: snapshot.agentId,
    name: snapshot.name,
    availability,
    activity,
    headline,
    detail,
    gateway: gatewayState(snapshot),
    gatewayStatus: snapshot.gateway?.status ?? null,
    runningJobs: running.map((j) => ({
      id: j.id,
      name: j.name,
      activeDurationMs:
        typeof j.activeDurationMs === "number" ? j.activeDurationMs : null,
    })),
    runningCount: running.length,
    observedJobCount: jobs.length,
    enabledJobCount: jobs.filter((j) => j.enabled).length,
    failedRunCount: jobs.filter((j) => isFailureStatus(j.status)).length,
    lastRun,
    nextRun,
    lastObservedAt: snapshot.collectedAt,
    observedAgeMs: age,
    snapshotStatus: snapshot.status ?? null,
    errorReason: snapshot.errorReason ?? null,
    hasData: true,
  };
}

/** Newest stored snapshot per agent (input order does not matter). */
export function latestSnapshotByAgent(
  snapshots: SnapshotRecord[],
): Map<string, SnapshotRecord> {
  const latest = new Map<string, SnapshotRecord>();
  for (const snapshot of snapshots) {
    if (!snapshot?.agentId) continue;
    const current = latest.get(snapshot.agentId);
    if (!current) {
      latest.set(snapshot.agentId, snapshot);
      continue;
    }
    const a = parseMs(snapshot.collectedAt) ?? 0;
    const b = parseMs(current.collectedAt) ?? 0;
    if (a >= b) latest.set(snapshot.agentId, snapshot);
  }
  return latest;
}

/** Live state per agent, derived from the newest snapshot of each agent. */
export function deriveLiveAgentStates(
  snapshots: SnapshotRecord[],
  nowMs: number | null,
): Map<string, LiveAgentState> {
  const states = new Map<string, LiveAgentState>();
  for (const [agentId, snapshot] of latestSnapshotByAgent(snapshots)) {
    states.set(agentId, deriveLiveAgentState(snapshot, nowMs));
  }
  return states;
}

function jobsById(snapshot: SnapshotRecord): Map<string, SnapshotRecord["jobs"][number]> {
  const map = new Map<string, SnapshotRecord["jobs"][number]>();
  for (const job of Array.isArray(snapshot.jobs) ? snapshot.jobs : []) {
    if (job?.id) map.set(job.id, job);
  }
  return map;
}

/**
 * Derive real activity entries from stored snapshots.
 *
 * An entry exists only where two consecutive real observations differ:
 * a job that was not running and now is, a job that was running and now
 * is not, a status that changed, a gateway that changed, a health that
 * changed. Two identical observations produce nothing — the feed shows
 * motion only where motion was observed.
 *
 * The newest observation of an agent that has no predecessor yields a
 * single "observed" entry, which is how the feed shows a host that has
 * just come into view.
 */
export function deriveActivityEntries(
  snapshots: SnapshotRecord[],
  limit = 40,
): ActivityEntry[] {
  const byAgent = new Map<string, SnapshotRecord[]>();
  for (const snapshot of snapshots) {
    if (!snapshot?.agentId) continue;
    const list = byAgent.get(snapshot.agentId) ?? [];
    list.push(snapshot);
    byAgent.set(snapshot.agentId, list);
  }

  const entries: ActivityEntry[] = [];

  for (const [agentId, list] of byAgent) {
    const ordered = list
      .slice()
      .sort((a, b) => (parseMs(a.collectedAt) ?? 0) - (parseMs(b.collectedAt) ?? 0));
    const newest = ordered[ordered.length - 1];

    for (let i = 1; i < ordered.length; i++) {
      const older = ordered[i - 1];
      const newer = ordered[i];
      const at = newer.collectedAt;
      const agentName = newer.name ?? older.name ?? agentId;

      const olderJobs = jobsById(older);
      const newerJobs = jobsById(newer);

      for (const [jobId, job] of newerJobs) {
        const before = olderJobs.get(jobId);
        if (job.running && !before?.running) {
          entries.push({
            id: `${agentId}|${at}|job_started|${jobId}`,
            agentId,
            agentName,
            kind: "job_started",
            label: "job started",
            detail: `${job.name} is running.`,
            at,
            status: newer.status ?? null,
          });
        }
        // Short jobs may start and finish between passive polls. The
        // scheduler's lastRunAt changes on a completed run, even when both
        // snapshots say idle/ok. Do not infer a completion merely because
        // an active flag disappeared (e.g. after an unavailable probe).
        const previousRun = parseMs(before?.lastRunAt);
        const observedRun = parseMs(job.lastRunAt);
        const newCompletedRun = !job.running && !!before &&
          observedRun !== null &&
          (previousRun === null || observedRun > previousRun);
        if (newCompletedRun) {
          entries.push({
            id: `${agentId}|${job.lastRunAt}|job_finished|${jobId}`,
            agentId,
            agentName,
            kind: "job_finished",
            label: "job finished",
            detail: `${job.name}: completed run recorded${job.status ? ` (${job.status})` : ""}.`,
            at,
            status: newer.status ?? null,
          });
        } else if (
          !job.running &&
          before &&
          (before.running || (before.status ?? null) !== (job.status ?? null))
        ) {
          entries.push({
            id: `${agentId}|${at}|job_status|${jobId}`,
            agentId,
            agentName,
            kind: "job_status",
            label: "job status",
            detail: before.running
              ? `${job.name}: no longer observed running; no new completed run recorded.`
              : `${job.name}: ${before.status ?? "unknown"} → ${job.status ?? "unknown"}.`,
            at,
            status: newer.status ?? null,
          });
        }
      }

      if ((older.status ?? null) !== (newer.status ?? null)) {
        entries.push({
          id: `${agentId}|${at}|status_changed|status`,
          agentId,
          agentName,
          kind: "status_changed",
          label: "status",
          detail: `Status ${older.status ?? "unknown"} → ${
            newer.status ?? "unknown"
          }.`,
          at,
          status: newer.status ?? null,
        });
      }

      const olderGateway = gatewayState(older);
      const newerGateway = gatewayState(newer);
      if (olderGateway !== newerGateway) {
        entries.push({
          id: `${agentId}|${at}|gateway_changed|gateway`,
          agentId,
          agentName,
          kind: "gateway_changed",
          label: "gateway",
          detail: `Gateway ${olderGateway} → ${newerGateway}.`,
          at,
          status: newer.status ?? null,
        });
      }

      if ((older.health ?? null) !== (newer.health ?? null)) {
        entries.push({
          id: `${agentId}|${at}|health_changed|health`,
          agentId,
          agentName,
          kind: "health_changed",
          label: "health",
          detail: `Snapshot health ${older.health} → ${newer.health}.`,
          at,
          status: newer.status ?? null,
        });
      }
    }

    if (ordered.length >= 1 && newest) {
      entries.push({
        id: `${agentId}|${newest.collectedAt}|observed|observed`,
        agentId,
        agentName: newest.name ?? agentId,
        kind: "observed",
        label: "observed",
        detail:
          ordered.length === 1
            ? "First observation recorded for this agent."
            : `Observation recorded (${newest.status ?? "unknown"}).`,
        at: newest.collectedAt,
        status: newest.status ?? null,
      });
    }
  }

  entries.sort((a, b) => (parseMs(b.at) ?? 0) - (parseMs(a.at) ?? 0));
  return entries.slice(0, Math.max(0, limit));
}
