/**
 * OpenClaw Mission Control — collector: local (same-host) source.
 *
 * Builds a snapshot from the host the collector runs on: scheduled jobs,
 * gateway health, host resources and a bounded tail of the gateway log.
 *
 * The probe is injected so the source logic is testable without a real
 * OpenClaw install, and so each section can fail independently — a broken
 * log tail degrades the log section, it does not lose the whole snapshot.
 *
 * Status honesty
 * --------------
 * The snapshot's status used to be a hard-coded "IDLE", which reported a
 * green agent for a host that could be unreachable, mid-job or unreadable.
 * It is now derived from what was actually observed, and the rules are
 * deliberately conservative:
 *
 *   - a job in flight        -> WORKING  (with the job name and its
 *                                        active duration)
 *   - the gateway unreachable -> OFFLINE
 *   - anything not established (cron read failed, cron rows truncated,
 *     gateway state unknown or degraded) -> UNKNOWN
 *   - everything established and the gateway ready -> IDLE
 *
 * There is no path that yields a green "IDLE" on an unverified host.
 * Failure labels are fixed words: a raw error message can carry a path,
 * a host name or a command line, so it is never forwarded.
 */

import { projectSnapshot } from "../allowlist.js";
import type { PollContext, SourceAdapter } from "../types.js";
import type {
  AgentSnapshot,
  GatewaySummary,
  ResourceSummary,
  SnapshotHealth,
  TokenSummary,
} from "@openclaw-mc/shared";

/**
 * What the cron read returned.
 *
 * `truncated` matters: a capped read means the job list is incomplete,
 * so a job that was not seen cannot be reported as "nothing running".
 */
export interface CronObservation {
  adhocRuns?: import("@openclaw-mc/shared").AdhocRuns | null;
  rows: unknown[];
  truncated: boolean;
}

export interface LocalProbe {
  hostname(): string;
  platform(): string;
  openclawVersion(): Promise<string | null>;
  /**
   * Raw job objects, as read from the OpenClaw cron listing.
   *
   * `nowMs` is the collection time, used to measure a running job's
   * duration from now rather than from a stored value.
   */
  cronJobs(nowMs?: number): Promise<CronObservation>;
  /**
   * Gateway health. A null result means the gateway could not be observed
   * at all; the source then treats the gateway as unknown, never as up.
   */
  gateway(): Promise<GatewaySummary | null>;
  resources(): Promise<ResourceSummary>;
  tokens(): Promise<TokenSummary | null>;
  /** New log lines since the previous call (already bounded). */
  logLines(): Promise<string[]>;
  /**
   * Recovery progress, read from the lane's own recovery journal.
   *
   * Optional on purpose: a host with no recovery journal simply has no
   * recovery block. The read happens inside the poll that already
   * happens - it is not a second poll, and it never calls a model.
   */
  recovery?(): Promise<import("@openclaw-mc/shared").RecoverySummary | null>;
}

export interface LocalSourceOptions {
  id: string;
  name: string;
  probe: LocalProbe;
}

/** How the gateway section was judged. */
export type GatewayVerdict = "ready" | "degraded" | "unreachable" | "unknown";

/**
 * Judge the gateway section.
 *
 * The verdict comes from the gateway's own readiness document, never from
 * the absence of an error.
 */
export function gatewayVerdict(gateway: GatewaySummary | null): GatewayVerdict {
  if (!gateway) return "unknown";
  const status = typeof gateway.status === "string" ? gateway.status : "";
  if (status === "ready") return "ready";
  if (status === "degraded") return "degraded";
  if (status === "unreachable") return "unreachable";
  return "unknown";
}

/**
 * Map one raw cron job onto the summary shape.
 *
 * Only the allowlisted fields are read. The job description, payload and
 * state.lastMeaningfulResult carry free-form host text (in the heartbeat
 * job, the full internal summary) — they are never copied.
 *
 * `nowMs` is used to measure how long an in-flight run has been going.
 * The previous run's duration stays in `lastDurationMs` either way: the
 * two facts are never collapsed into one.
 */
export function mapCronJob(
  raw: unknown,
  nowMs?: number,
): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const job = raw as Record<string, unknown>;
  const id = typeof job.id === "string" ? job.id : null;
  if (!id) return null;
  const state =
    job.state !== null && typeof job.state === "object" && !Array.isArray(job.state)
      ? (job.state as Record<string, unknown>)
      : {};
  const lastRunStatus =
    typeof state.lastRunStatus === "string"
      ? state.lastRunStatus
      : typeof job.lastRunStatus === "string"
        ? job.lastRunStatus
        : null;
  const status = typeof job.status === "string" ? job.status : lastRunStatus;
  const runningAtMs =
    typeof state.runningAtMs === "number" && Number.isFinite(state.runningAtMs)
      ? state.runningAtMs
      : null;
  const running = status === "running" || runningAtMs !== null;
  const activeDurationMs =
    runningAtMs !== null && typeof nowMs === "number" && Number.isFinite(nowMs)
      ? Math.max(0, nowMs - runningAtMs)
      : null;
  return {
    id,
    name: typeof job.name === "string" ? job.name : id,
    enabled: job.enabled === true,
    status,
    running,
    lastRunAt: state.lastRunAtMs ?? job.lastRunAtMs ?? null,
    nextRunAt: state.nextRunAtMs ?? job.nextRunAtMs ?? null,
    lastDurationMs: state.lastDurationMs ?? null,
    activeDurationMs,
    errorReason:
      lastRunStatus && lastRunStatus !== "ok" && lastRunStatus !== "success"
        ? lastRunStatus
        : null,
  };
}

/** The derived status of the observed host. */
export interface AgentStatusDecision {
  /** A member of the AGENT_STATUSES vocabulary. */
  status: string;
  /** Short label of what the host is doing. */
  task: string | null;
  /** Short label of the activity. */
  activity: string | null;
  /** Freshness/health of the snapshot. */
  health: SnapshotHealth;
  /** Short, fixed failure label. Null when nothing failed. */
  errorReason: string | null;
}

/** Fixed failure labels. Never a raw message: it can carry a path. */
export const CRON_READ_FAILED = "cron read failed";
export const CRON_ROWS_TRUNCATED = "cron rows truncated";
export const GATEWAY_UNREACHABLE = "gateway unreachable";
export const GATEWAY_STATE_UNKNOWN = "gateway state unknown";
export const GATEWAY_DEGRADED = "gateway degraded";

function truncateLabel(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Derive the agent status from what was observed.
 *
 * Every branch that cannot be certain returns UNKNOWN. The only way to
 * reach "IDLE" is a complete cron read plus a gateway that reported
 * itself ready.
 */
export function deriveAgentStatus(input: {
  jobs: Record<string, unknown>[];
  cronFailed: boolean;
  cronTruncated: boolean;
  gateway: GatewaySummary | null;
}): AgentStatusDecision {
  const verdict = gatewayVerdict(input.gateway);

  const health: SnapshotHealth =
    verdict === "unreachable"
      ? "unreachable"
      : input.cronFailed || input.cronTruncated || verdict !== "ready"
        ? "unknown"
        : "ok";

  let errorReason: string | null = null;
  if (input.cronFailed) errorReason = CRON_READ_FAILED;
  else if (input.cronTruncated) errorReason = CRON_ROWS_TRUNCATED;
  else if (verdict === "unreachable") errorReason = GATEWAY_UNREACHABLE;
  else if (verdict === "degraded") errorReason = GATEWAY_DEGRADED;
  else if (verdict === "unknown") errorReason = GATEWAY_STATE_UNKNOWN;

  // A hard gateway failure dominates: without the gateway nothing else
  // on this host is serviceable.
  if (verdict === "unreachable") {
    return { status: "OFFLINE", task: null, activity: null, health, errorReason };
  }

  // A job in flight is a positive observation and is reported as such.
  const running = input.jobs.filter((job) => job.running === true);
  if (running.length > 0) {
    let best: Record<string, unknown> | null = null;
    let bestDuration = -1;
    for (const job of running) {
      const duration =
        typeof job.activeDurationMs === "number" ? job.activeDurationMs : 0;
      if (duration > bestDuration) {
        bestDuration = duration;
        best = job;
      }
    }
    const name =
      best && typeof best.name === "string" ? best.name : "scheduled job";
    return {
      status: "WORKING",
      task: truncateLabel(name, 120),
      activity: truncateLabel("cron: " + name, 120),
      health,
      errorReason,
    };
  }

  // Nothing running. Only a fully established host may report IDLE.
  if (
    input.cronFailed ||
    input.cronTruncated ||
    verdict === "unknown" ||
    verdict === "degraded"
  ) {
    return { status: "UNKNOWN", task: null, activity: null, health, errorReason };
  }

  return { status: "IDLE", task: null, activity: null, health, errorReason };
}

export class LocalSource implements SourceAdapter {
  readonly id: string;
  readonly name: string;
  readonly origin = "local" as const;
  private readonly probe: LocalProbe;

  constructor(opts: LocalSourceOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.probe = opts.probe;
  }

  async poll(ctx: PollContext): Promise<AgentSnapshot> {
    const collectedAt = new Date(ctx.now).toISOString();

    // Each section is independent: one failing probe must not lose the rest.
    const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch {
        return fallback;
      }
    };

    const emptyResources: ResourceSummary = {
      cpuPercent: null,
      load1: null,
      load5: null,
      load15: null,
      ramUsedBytes: null,
      ramTotalBytes: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
    };

    const [version, gateway, resources, tokens, logs, recovery] = await Promise.all([
      safe(() => this.probe.openclawVersion(), null),
      safe(() => this.probe.gateway(), null),
      safe(() => this.probe.resources(), emptyResources),
      safe(() => this.probe.tokens(), null),
      safe(() => this.probe.logLines(), [] as string[]),
      safe(
        async () => (this.probe.recovery ? await this.probe.recovery() : null),
        null,
      ),
    ]);

    // The cron read is tracked separately: when it fails the snapshot has to
    // say the job state is unknown, not present an empty job list as fact.
    let cronRows: unknown[] = [];
    let cronTruncated = false;
    let cronFailed = false;
    let adhocRuns: CronObservation["adhocRuns"];
    try {
      const observation = await this.probe.cronJobs(ctx.now);
      cronRows = Array.isArray(observation?.rows) ? observation.rows : [];
      cronTruncated = observation?.truncated === true;
      adhocRuns = observation?.adhocRuns;
    } catch {
      cronFailed = true;
    }

    const jobs = cronRows
      .map((raw) => mapCronJob(raw, ctx.now))
      .filter((j): j is Record<string, unknown> => j !== null);

    const decision = deriveAgentStatus({
      jobs,
      cronFailed,
      cronTruncated,
      gateway,
    });

    const raw = {
      agentId: this.id,
      name: this.name,
      hostname: this.probe.hostname(),
      platform: this.probe.platform(),
      openclawVersion: version,
      status: decision.status,
      task: decision.task,
      activity: decision.activity,
      tool: null,
      jobs,
      adhocRuns,
      ...(recovery === null ? {} : { recovery }),
      gateway,
      resources,
      tokens,
      logs,
      collectedAt,
      health: decision.health,
      origin: this.origin,
      errorReason: decision.errorReason,
    };

    return projectSnapshot(raw);
  }
}
