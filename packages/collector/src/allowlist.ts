/**
 * OpenClaw Mission Control — collector: allowlist projector.
 *
 * Every value that leaves a source passes through this module. It is a
 * strict, fixed allowlist: a field that is not named here is dropped, not
 * forwarded. This is the single place where "what may leave the host" is
 * decided, and it is deliberately boring so it can be unit-tested hard.
 *
 * Rules:
 *  - Strings are passed through the shared sanitiser (drops token-shaped
 *    content), then truncated to a per-field maximum.
 *  - Numbers must be finite; anything else becomes null.
 *  - Timestamps must parse as a date; anything else becomes null.
 *  - Booleans are strict.
 *  - Arrays are bounded in length; the excess is dropped.
 *  - Unknown keys never appear in the output.
 */

import { sanitise, AGENT_STATUSES, normaliseAdhocRuns, normaliseRecoverySummary } from "@openclaw-mc/shared";
import type {
  AgentSnapshot,
  GatewaySource,
  GatewaySummary,
  JobSummary,
  LogSummary,
  ModelUsage,
  ResourceSummary,
  SnapshotHealth,
  SnapshotOrigin,
  TokenSummary,
  UsageCost,
  UsageCoverageStatus,
  UsageSummary,
  UsageTokenCounts,
  UsageWindow,
} from "@openclaw-mc/shared";

export const MAX_NAME = 120;
export const MAX_LABEL = 200;
export const MAX_ERROR = 160;
export const MAX_JOBS = 200;
export const MAX_LOGS = 40;
export const MAX_ID = 128;
/** Maximum number of per-model usage rows carried into a snapshot. */
export const MAX_USAGE_MODELS = 20;

const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const HEALTH_VALUES: readonly SnapshotHealth[] = ["ok", "stale", "unreachable", "unknown"];
const ORIGIN_VALUES: readonly SnapshotOrigin[] = ["local", "remote"];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Sanitise + truncate a string field. Returns null for absent values. */
export function safeString(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value).slice(0, max);
    }
    if (typeof value === "boolean") return String(value);
    return null;
  }
  const cleaned = sanitise(value);
  if (typeof cleaned !== "string") return null;
  if (cleaned === "[redacted]") return null;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

/** Finite number or null. */
export function safeNumber(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isFinite(value) ? value : null;
}

/** Strict boolean; anything else is false. */
export function safeBoolean(value: unknown): boolean {
  return value === true;
}

/** Parseable date to an ISO string, else null. */
export function safeIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/** Required agent id. Throws when missing or malformed. */
export function safeAgentId(value: unknown): string {
  if (typeof value !== "string") throw new Error("snapshot.agentId must be a string");
  const id = value.trim();
  if (!AGENT_ID_RE.test(id)) {
    throw new Error("snapshot.agentId contains characters that are not allowed");
  }
  return id;
}

function projectJob(raw: unknown): JobSummary | null {
  if (!isPlainObject(raw)) return null;
  const id = safeString(raw.id, MAX_ID);
  if (!id) return null;
  return {
    id,
    name: safeString(raw.name, MAX_NAME) ?? id,
    enabled: safeBoolean(raw.enabled),
    status: safeString(raw.status, MAX_LABEL),
    running: safeBoolean(raw.running),
    lastRunAt: safeIso(raw.lastRunAt),
    nextRunAt: safeIso(raw.nextRunAt),
    lastDurationMs: safeNumber(raw.lastDurationMs),
    activeDurationMs: safeNumber(raw.activeDurationMs),
    errorReason: safeString(raw.errorReason, MAX_ERROR),
  };
}

function projectJobs(raw: unknown): JobSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: JobSummary[] = [];
  for (const item of raw) {
    if (out.length >= MAX_JOBS) break;
    const job = projectJob(item);
    if (job) out.push(job);
  }
  return out;
}

/** Bounded list of short, sanitised labels. */
function projectLabels(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= max) break;
    const label = safeString(item, 80);
    if (label) out.push(label);
  }
  return out;
}

const GATEWAY_SOURCES: readonly GatewaySource[] = [
  "readyz",
  "health",
  "systemd",
  "unavailable",
];

function projectGateway(raw: unknown): GatewaySummary | null {
  if (!isPlainObject(raw)) return null;
  const source = safeString(raw.source, 16);
  return {
    status: safeString(raw.status, MAX_LABEL),
    lastSuccessAt: safeIso(raw.lastSuccessAt),
    version: safeString(raw.version, MAX_LABEL),
    uptimeSeconds: safeNumber(raw.uptimeSeconds),
    ready: typeof raw.ready === "boolean" ? raw.ready : null,
    coreReady: typeof raw.coreReady === "boolean" ? raw.coreReady : null,
    failing: projectLabels(raw.failing, 10),
    source:
      source && (GATEWAY_SOURCES as readonly string[]).includes(source)
        ? (source as GatewaySource)
        : "unavailable",
    eventLoopDelayP99Ms: safeNumber(raw.eventLoopDelayP99Ms),
    eventLoopDelayMaxMs: safeNumber(raw.eventLoopDelayMaxMs),
    cpuCoreRatio: safeNumber(raw.cpuCoreRatio),
    mainThreadCoreRatio: safeNumber(raw.mainThreadCoreRatio),
    workerCoreRatio: safeNumber(raw.workerCoreRatio),
    hostCpuUtilization: safeNumber(raw.hostCpuUtilization),
    unitState: safeString(raw.unitState, 32),
    recentCrashCount: safeNumber(raw.recentCrashCount),
  };
}

function projectResources(raw: unknown): ResourceSummary | null {
  if (!isPlainObject(raw)) return null;
  return {
    cpuPercent: safeNumber(raw.cpuPercent),
    load1: safeNumber(raw.load1),
    load5: safeNumber(raw.load5),
    load15: safeNumber(raw.load15),
    ramUsedBytes: safeNumber(raw.ramUsedBytes),
    ramTotalBytes: safeNumber(raw.ramTotalBytes),
    diskUsedBytes: safeNumber(raw.diskUsedBytes),
    diskTotalBytes: safeNumber(raw.diskTotalBytes),
  };
}

function projectTokens(raw: unknown): TokenSummary | null {
  if (!isPlainObject(raw)) return null;
  const totalTokens = safeNumber(raw.totalTokens);
  const costUsd = safeNumber(raw.costUsd);
  const usage = projectUsage(raw.usage);
  const reported = raw.source === "reported" && (totalTokens !== null || costUsd !== null);
  return {
    totalTokens: reported ? totalTokens : null,
    costUsd: reported ? costUsd : null,
    source: reported || usage !== null ? "reported" : "unavailable",
    usage,
  };
}

/**
 * Project the detailed usage block.
 *
 * A block that does not satisfy the contract is dropped whole rather than
 * repaired: a half-understood usage block would be worse than none. Every
 * number stays nullable, so "not measured" never becomes zero.
 */
function projectUsageTokens(raw: unknown): UsageTokenCounts | null {
  if (!isPlainObject(raw)) return null;
  return {
    input: safeNumber(raw.input),
    output: safeNumber(raw.output),
    cacheRead: safeNumber(raw.cacheRead),
    cacheWrite: safeNumber(raw.cacheWrite),
    total: safeNumber(raw.total),
  };
}

function projectUsageCost(raw: unknown): UsageCost | null {
  if (!isPlainObject(raw)) return null;
  const coverage: UsageCoverageStatus =
    raw.coverage === "complete" || raw.coverage === "partial" ? raw.coverage : "unknown";
  return {
    amount: safeNumber(raw.amount),
    // The runtime records its cost counters in USD and never reports
    // provider invoicing, so the currency and the basis are fixed facts
    // about the source rather than per-value claims.
    currency: "USD",
    basis: "runtime-estimated",
    coverage,
    missingCostEntries: safeNumber(raw.missingCostEntries),
    cacheUnmeasuredInputTokens: safeNumber(raw.cacheUnmeasuredInputTokens),
  };
}

function projectUsageWindow(raw: unknown, period: "day" | "month"): UsageWindow | null {
  if (!isPlainObject(raw)) return null;
  const startAt = safeIso(raw.startAt);
  const endAt = safeIso(raw.endAt);
  if (!startAt || !endAt) return null;
  const tokens = projectUsageTokens(raw.tokens);
  const cost = projectUsageCost(raw.cost);
  if (!tokens || !cost) return null;
  return { period, startAt, endAt, tokens, cost, calls: safeNumber(raw.calls) };
}

function projectUsage(raw: unknown): UsageSummary | null {
  if (!isPlainObject(raw)) return null;
  const asOf = safeIso(raw.asOf);
  if (!asOf) return null;
  const day = projectUsageWindow(raw.day, "day");
  const month = projectUsageWindow(raw.month, "month");
  if (!day || !month) return null;
  const models: ModelUsage[] = [];
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (models.length >= MAX_USAGE_MODELS) break;
      if (!isPlainObject(item)) continue;
      const tokens = projectUsageTokens(item.tokens);
      const cost = projectUsageCost(item.cost);
      if (!tokens || !cost) continue;
      models.push({
        provider: safeString(item.provider, 120),
        model: safeString(item.model, 120),
        tokens,
        cost,
        calls: safeNumber(item.calls),
      });
    }
  }
  return {
    source: "session-usage",
    asOf,
    timezone: "UTC",
    day,
    month,
    models,
    truncated: raw.truncated === true,
    agentDatabases: safeNumber(raw.agentDatabases),
    ...(raw.agentDatabasesMissing !== undefined ? { agentDatabasesMissing: safeNumber(raw.agentDatabasesMissing) } : {}),
    untimedRows: safeNumber(raw.untimedRows),
  };
}

function projectLogs(raw: unknown): LogSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: LogSummary[] = [];
  for (const item of raw) {
    if (out.length >= MAX_LOGS) break;
    if (!isPlainObject(item)) continue;
    const level = (safeString(item.level, 16) ?? "INFO").toUpperCase();
    const category = safeString(item.category, 32) ?? "other";
    const fingerprint = safeString(item.fingerprint, 32);
    if (!fingerprint) continue;
    out.push({
      level,
      category,
      count: safeNumber(item.count) ?? 0,
      firstAt: safeIso(item.firstAt),
      lastAt: safeIso(item.lastAt),
      fingerprint,
    });
  }
  return out;
}

/**
 * Project an arbitrary payload onto the snapshot contract.
 *
 * Throws only when agentId is missing or malformed — everything else is
 * degraded to null/empty rather than failing the poll.
 */
export function projectSnapshot(raw: unknown): AgentSnapshot {
  if (!isPlainObject(raw)) throw new Error("snapshot payload must be an object");
  const agentId = safeAgentId(raw.agentId);
  const status = safeString(raw.status, 32);
  const health = safeString(raw.health, 32) as SnapshotHealth | null;
  const origin = safeString(raw.origin, 32) as SnapshotOrigin | null;
  return {
    agentId,
    name: safeString(raw.name, MAX_NAME) ?? agentId,
    hostname: safeString(raw.hostname, MAX_NAME) ?? "unknown",
    platform: safeString(raw.platform, MAX_LABEL) ?? "unknown",
    openclawVersion: safeString(raw.openclawVersion, MAX_LABEL),
    status:
      status && (AGENT_STATUSES as readonly string[]).includes(status)
        ? status
        : "UNKNOWN",
    task: safeString(raw.task, MAX_LABEL),
    activity: safeString(raw.activity, MAX_LABEL),
    tool: safeString(raw.tool, 64),
    jobs: projectJobs(raw.jobs),
    ...(raw.adhocRuns === undefined ? {} : { adhocRuns: normaliseAdhocRuns(raw.adhocRuns) }),
    // The recovery block goes through the shared normaliser, which is
    // the same implementation the API uses when it reads the stored
    // column. A peer cannot smuggle an extra field through it, and a
    // recovery entry that cannot be identified is dropped rather than
    // displayed.
    ...(raw.recovery === undefined
      ? {}
      : { recovery: normaliseRecoverySummary(raw.recovery) }),
    gateway: projectGateway(raw.gateway),
    resources: projectResources(raw.resources),
    tokens: projectTokens(raw.tokens),
    logs: projectLogs(raw.logs),
    collectedAt: safeIso(raw.collectedAt) ?? new Date(0).toISOString(),
    health: health && HEALTH_VALUES.includes(health) ? health : "unknown",
    origin: origin && ORIGIN_VALUES.includes(origin) ? origin : "local",
    errorReason: safeString(raw.errorReason, MAX_ERROR),
  };
}
