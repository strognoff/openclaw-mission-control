/**
 * OpenClaw Mission Control — snapshot contract.
 *
 * A "snapshot" is one bounded, read-only observation of an agent host,
 * produced by the pull collector. It is deliberately *not* an event log:
 * a snapshot is a fixed-shape summary of the present, replaced wholesale on
 * every poll. That is what keeps the collector cheap and the dashboard
 * simple (cards + time series over the latest N snapshots).
 *
 * Contract rules (enforced by the allowlist projector, not by convention):
 *  - Every field is optional or nullable. A missing measurement is null,
 *    never a guess and never a zero.
 *  - No free-form strings carry raw host text. Log content is reduced to
 *    level + category + fingerprint (see log-summary).
 *  - Unknown fields in an inbound payload are dropped, never forwarded.
 */

/** Freshness of a snapshot relative to the collector staleness budget. */
export type SnapshotHealth = "ok" | "stale" | "unreachable" | "unknown";

/** How the snapshot was obtained. */
export type SnapshotOrigin = "local" | "remote";

/**
 * One scheduled job observable state.
 *
 * errorReason is a short, already-redacted label — never a raw stderr
 * blob. The collector truncates it hard and the API stores it as-is.
 */
export interface JobSummary {
  /** Stable job id (UUID). */
  id: string;
  /** Human label, truncated. */
  name: string;
  /** Whether the job is scheduled to run at all. */
  enabled: boolean;
  /** Runtime status of the job as last observed ("ok", "error", ...). */
  status: string | null;
  /** Whether a run was in flight at collection time. */
  running: boolean;
  /** ISO timestamp of the last run, if any. */
  lastRunAt: string | null;
  /** ISO timestamp of the next scheduled run, if known. */
  nextRunAt: string | null;
  /** Duration of the last run in milliseconds, if known. */
  lastDurationMs: number | null;
  /** Short redacted failure label, if any. */
  errorReason: string | null;
}

/** Gateway-level health. */
export interface GatewaySummary {
  /** Coarse status word ("running", "stopped", ...). */
  status: string | null;
  /** ISO timestamp of the last known successful operation. */
  lastSuccessAt: string | null;
  /** Version string, if the host reports one. */
  version: string | null;
  /** Wall-clock uptime in seconds, if known. */
  uptimeSeconds: number | null;
}

/** Host resource usage. */
export interface ResourceSummary {
  cpuPercent: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  ramUsedBytes: number | null;
  ramTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
}

/**
 * Token/cost accounting.
 *
 * Only populated when the host exposes a real aggregate. When it does not,
 * source is "unavailable" and every number is null — we never derive a
 * fake number from an unrelated signal.
 */
export interface TokenSummary {
  totalTokens: number | null;
  costUsd: number | null;
  source: "reported" | "unavailable";
}

/**
 * A reduced log observation.
 *
 * Deliberately contains no message text. fingerprint is a stable hash
 * prefix of the normalised message so the dashboard can group repeated
 * failures without ever rendering what was written.
 */
export interface LogSummary {
  /** Severity word, upper-cased ("ERROR", "WARN", "INFO"). */
  level: string;
  /** Coarse bucket from a fixed allowlist ("auth", "timeout", ...). */
  category: string;
  /** Number of matching lines in this window. */
  count: number;
  /** ISO timestamp of the earliest matching line. */
  firstAt: string | null;
  /** ISO timestamp of the latest matching line. */
  lastAt: string | null;
  /** Stable 12-hex fingerprint of the normalised message. */
  fingerprint: string;
}

/**
 * The full bounded observation of one agent host.
 *
 * This is the only shape the API accepts from the collector.
 */
export interface AgentSnapshot {
  /** Agent id (matches the Agent row id). */
  agentId: string;
  /** Display name. */
  name: string;
  /** Hostname of the observed machine. */
  hostname: string;
  /** Platform descriptor, e.g. "linux/x64". */
  platform: string;
  /** Agent runtime version, if known. */
  openclawVersion: string | null;
  /** Coarse lifecycle status of the agent itself. */
  status: string;
  /** Short current task label. */
  task: string | null;
  /** Short current activity label. */
  activity: string | null;
  /** Current tool name, if any. */
  tool: string | null;
  /** Scheduled jobs visible on this host. */
  jobs: JobSummary[];
  /** Gateway health. */
  gateway: GatewaySummary | null;
  /** Host resources. */
  resources: ResourceSummary | null;
  /** Token/cost aggregate, when the host exposes one. */
  tokens: TokenSummary | null;
  /** Reduced log observations. */
  logs: LogSummary[];
  /** ISO timestamp the snapshot was taken. */
  collectedAt: string;
  /** Freshness classification at collection time. */
  health: SnapshotHealth;
  /** Where the snapshot came from. */
  origin: SnapshotOrigin;
  /** Short redacted failure label if collection partially failed. */
  errorReason: string | null;
}

/** Batch envelope accepted by the API snapshot ingest endpoint. */
export interface SnapshotBatch {
  snapshots: AgentSnapshot[];
}

/** SSE envelope for snapshot updates. */
export interface SnapshotUpdatedMessage {
  type: "snapshot_updated";
  agentId: string;
  collectedAt: string;
  health: SnapshotHealth;
}

/**
 * A stored snapshot row, as returned by the API read routes.
 *
 * Same shape as AgentSnapshot plus the storage identity (id). Nested
 * sections are parsed out of their JSON columns before they leave the
 * API.
 */
export interface SnapshotRecord {
  id: string;
  agentId: string;
  collectedAt: string;
  health: SnapshotHealth;
  origin: SnapshotOrigin;
  status: string;
  name: string;
  hostname: string;
  platform: string;
  openclawVersion: string | null;
  task: string | null;
  activity: string | null;
  tool: string | null;
  jobs: JobSummary[];
  gateway: GatewaySummary | null;
  resources: ResourceSummary | null;
  tokens: TokenSummary | null;
  logs: LogSummary[];
  errorReason: string | null;
}
