/**
 * OpenClaw Mission Control — collector: local (same-host) source.
 *
 * Builds a snapshot from the host the collector runs on: scheduled jobs,
 * gateway health, host resources and a bounded tail of the gateway log.
 *
 * The probe is injected so the source logic is testable without a real
 * OpenClaw install, and so each section can fail independently — a broken
 * log tail degrades the log section, it does not lose the whole snapshot.
 */

import { projectSnapshot } from "../allowlist.js";
import type { PollContext, SourceAdapter } from "../types.js";
import type {
  AgentSnapshot,
  GatewaySummary,
  ResourceSummary,
  TokenSummary,
} from "@openclaw-mc/shared";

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
  cronJobs(nowMs?: number): Promise<unknown[]>;
  gateway(): Promise<GatewaySummary | null>;
  resources(): Promise<ResourceSummary>;
  tokens(): Promise<TokenSummary | null>;
  /** New log lines since the previous call (already bounded). */
  logLines(): Promise<string[]>;
}

export interface LocalSourceOptions {
  id: string;
  name: string;
  probe: LocalProbe;
}

/**
 * Map one raw cron job onto the summary shape.
 *
 * Only the allowlisted fields are read. The job description, payload and
 * state.lastMeaningfulResult carry free-form host text (in the heartbeat
 * job, the full internal summary) — they are never copied.
 */
export function mapCronJob(raw: unknown): Record<string, unknown> | null {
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
  return {
    id,
    name: typeof job.name === "string" ? job.name : id,
    enabled: job.enabled === true,
    status,
    running: status === "running",
    lastRunAt: state.lastRunAtMs ?? job.lastRunAtMs ?? null,
    nextRunAt: state.nextRunAtMs ?? job.nextRunAtMs ?? null,
    lastDurationMs: state.lastDurationMs ?? null,
    errorReason:
      lastRunStatus && lastRunStatus !== "ok" && lastRunStatus !== "success"
        ? lastRunStatus
        : null,
  };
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

    const [version, gateway, resources, tokens, logs] = await Promise.all([
      safe(() => this.probe.openclawVersion(), null),
      safe(() => this.probe.gateway(), null),
      safe(() => this.probe.resources(), emptyResources),
      safe(() => this.probe.tokens(), null),
      safe(() => this.probe.logLines(), [] as string[]),
    ]);

    // The cron read is tracked separately: when it fails the snapshot has to
    // say the job state is unknown, not present an empty job list as fact.
    let jobs: unknown[] = [];
    let cronError: string | null = null;
    try {
      jobs = await this.probe.cronJobs(ctx.now);
    } catch (err) {
      cronError = err instanceof Error ? err.message : "cron read failed";
    }

    const raw = {
      agentId: this.id,
      name: this.name,
      hostname: this.probe.hostname(),
      platform: this.probe.platform(),
      openclawVersion: version,
      status: "IDLE",
      task: null,
      activity: null,
      tool: null,
      jobs: jobs.map(mapCronJob).filter((j): j is Record<string, unknown> => j !== null),
      gateway,
      resources,
      tokens,
      logs,
      collectedAt,
      health: cronError ? "unknown" : "ok",
      origin: this.origin,
      errorReason: cronError,
    };

    return projectSnapshot(raw);
  }
}
