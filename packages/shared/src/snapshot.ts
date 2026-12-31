import type { AdhocRuns } from "./adhoc.js";
import type { RecoverySummary } from "./recovery.js";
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
  /**
   * Duration of the last completed run in milliseconds, if known.
   *
   * This always describes the PREVIOUS completed run, even while a new
   * run is in flight — the in-flight run has its own field below.
   */
  lastDurationMs: number | null;
  /**
   * How long the in-flight run has been going, measured at collection
   * time. Null when no run was in flight.
   *
   * Kept separate from `lastDurationMs` so the previous run's duration
   * is never overwritten by the current run's elapsed time.
   */
  activeDurationMs: number | null;
  /** Short redacted failure label, if any. */
  errorReason: string | null;
}

/** Which interface produced a gateway summary. */
export type GatewaySource = "readyz" | "health" | "systemd" | "unavailable";

/** Gateway-level health. */
export interface GatewaySummary {
  /**
   * Coarse status word.
   *
   * "ready"      — the gateway answered and reported itself ready;
   * "degraded"   — it answered, but something is wrong (not ready, a
   *                failing subsystem, a degraded event loop, or a unit
   *                that is not active);
   * "unreachable"— loopback did not answer at all;
   * "unknown"    — nothing usable was learned.
   *
   * It is never "ready" unless the gateway itself said so.
   */
  status: string | null;
  /** ISO timestamp of the last known successful operation. */
  lastSuccessAt: string | null;
  /** Version string, if the host reports one. */
  version: string | null;
  /** Wall-clock uptime in seconds, if known. */
  uptimeSeconds: number | null;
  /** Readiness verdict reported by the gateway, when known. */
  ready: boolean | null;
  /** Core readiness reported by the gateway, when known. */
  coreReady: boolean | null;
  /** Names of the failing subsystems, bounded and sanitised. */
  failing: string[];
  /** Which interface produced this summary. */
  source: GatewaySource;
  /** Event-loop delay p99 in ms, as reported by the gateway. */
  eventLoopDelayP99Ms: number | null;
  /** Event-loop delay max in ms, as reported by the gateway. */
  eventLoopDelayMaxMs: number | null;
  /** Gateway CPU as a fraction of one core (0..n), as reported. */
  cpuCoreRatio: number | null;
  /** Main-thread CPU share, as reported. */
  mainThreadCoreRatio: number | null;
  /** Worker-thread CPU share, as reported. */
  workerCoreRatio: number | null;
  /** Host CPU utilisation, as reported by the gateway. */
  hostCpuUtilization: number | null;
  /** Passive systemd unit state, when it was readable. */
  unitState: string | null;
  /** Number of crashes the gateway has recorded since boot. */
  recentCrashCount: number | null;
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
 *
 * `totalTokens` and `costUsd` are the legacy single-number view and now
 * carry the current UTC day's totals. The `usage` block below carries the
 * full picture (day and month, split by token kind, with cost basis and
 * coverage). It is optional so that snapshots stored before the usage
 * feature existed still satisfy the contract.
 */
export interface TokenSummary {
  totalTokens: number | null;
  costUsd: number | null;
  source: "reported" | "unavailable";
  /** Detailed usage. Null when the host exposes no usage store. */
  usage?: UsageSummary | null;
}

/**
 * Measured token counts, split by kind.
 *
 * Every field is nullable and a null means "not measured", never zero. A
 * zero here is a real, measured zero (the host used no tokens of that kind).
 */
export interface UsageTokenCounts {
  /** Prompt/input tokens. */
  input: number | null;
  /** Generated/output tokens. */
  output: number | null;
  /** Tokens served from the provider's cache. */
  cacheRead: number | null;
  /** Tokens written to the provider's cache. */
  cacheWrite: number | null;
  /** The runtime's own total for the window. */
  total: number | null;
}

/**
 * How well a window's cost could be priced.
 *
 * "complete" — every usage entry in the window had a resolved cost.
 * "partial"  — some entries could not be priced; the amount is a lower bound.
 * "unknown"  — the coverage counters were not available.
 */
export type UsageCoverageStatus = "complete" | "partial" | "unknown";

/**
 * The cost of a window.
 *
 * `amount` is null when it could not be determined — it is never coerced to
 * zero. `basis` is always "runtime-estimated": OpenClaw prices usage from
 * its own per-model price table and never reports provider invoicing, so a
 * cost here is an estimate even when every entry had a recorded price.
 */
export interface UsageCost {
  /** The amount in `currency`. Null when unknown. */
  amount: number | null;
  /** The currency of `amount`. The OpenClaw runtime records USD. */
  currency: "USD";
  /** How the amount was produced. */
  basis: "runtime-estimated";
  /** Whether every usage entry in the window could be priced. */
  coverage: UsageCoverageStatus;
  /** Usage entries whose cost could not be resolved. Null when unknown. */
  missingCostEntries: number | null;
  /** Input tokens whose cost could not be measured. Null when unknown. */
  cacheUnmeasuredInputTokens: number | null;
}

/**
 * One bounded usage window.
 *
 * Windows are half-open and aligned to the UTC calendar, so `startAt` is
 * inclusive and `endAt` exclusive. The day and month windows are "so far" —
 * they cover the elapsed part of the current UTC day and month.
 */
export interface UsageWindow {
  /** Which window this is. */
  period: "day" | "month";
  /** Inclusive ISO start of the window (UTC). */
  startAt: string;
  /** Exclusive ISO end of the window (UTC). */
  endAt: string;
  /** Measured token counts for the window. */
  tokens: UsageTokenCounts;
  /** The window's cost. */
  cost: UsageCost;
  /** Model calls observed in the window. Null when unknown. */
  calls: number | null;
}

/** One model's contribution to the day window. */
export interface ModelUsage {
  /** The provider as recorded by the runtime. Null when missing. */
  provider: string | null;
  /** The model as recorded by the runtime. Null when missing. */
  model: string | null;
  /** Measured token counts for this model. */
  tokens: UsageTokenCounts;
  /** This model's cost. */
  cost: UsageCost;
  /** Calls to this model. Null when unknown. */
  calls: number | null;
}

/**
 * A host's usage, as read from the OpenClaw runtime's own session usage
 * store.
 *
 * `source` is always "session-usage": the numbers come from the runtime's
 * per-agent usage tables, read through the collector's bounded read-only
 * helper. A host with no usage store reports no usage at all (the whole
 * `tokens` block is unavailable) rather than reporting zeros.
 */
export interface UsageSummary {
  /** Where the numbers came from. */
  source: "session-usage";
  /** ISO timestamp the underlying rows were read. */
  asOf: string;
  /** The timezone the windows are aligned to. */
  timezone: "UTC";
  /** The current UTC calendar day, so far. */
  day: UsageWindow;
  /** The current UTC calendar month, so far. */
  month: UsageWindow;
  /** Per-model breakdown of the day window, largest first. */
  models: ModelUsage[];
  /** True when a cap dropped model rows. */
  truncated: boolean;
  /**
   * How many per-agent usage stores were summed into this summary.
   *
   * Null when the count was not available. A host that runs more than one
   * agent store is visible here, so a combined figure is never mistaken for
   * a single agent's figure.
   */
  agentDatabases: number | null;
  /** Discovered stores unavailable or lacking usage tables, excluded from totals. */
  agentDatabasesMissing?: number | null;
  /**
   * Usage rows that carry no timestamp and are therefore excluded from
   * both windows. Null when the count was not available.
   */
  untimedRows: number | null;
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
  /** Optional bounded native ad hoc receipts; null means unavailable. */
  adhocRuns?: AdhocRuns | null;
  /**
   * Optional bounded recovery progress.
   *
   * Null means "this host reports no recovery activity" — which is
   * different from "recovery activity exists but we cannot see it".
   */
  recovery?: RecoverySummary | null;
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
  /** Optional bounded native ad hoc receipts; null means unavailable. */
  adhocRuns?: AdhocRuns | null;
  /** Optional bounded recovery progress; null means unavailable. */
  recovery?: RecoverySummary | null;
  gateway: GatewaySummary | null;
  resources: ResourceSummary | null;
  tokens: TokenSummary | null;
  logs: LogSummary[];
  errorReason: string | null;
}
