/**
 * OpenClaw Mission Control — API snapshot schema.
 *
 * The wire contract for the pull collector. This mirrors the
 * `AgentSnapshot` type in `@openclaw-mc/shared/snapshot` exactly: zod
 * strips unknown keys, so a collector that invents extra fields cannot
 * get them stored.
 *
 * `snapshot-schema.test.ts` asserts the mirror holds by round-tripping a
 * typed `AgentSnapshot` through this schema.
 */

import { z } from "zod";
import { AGENT_STATUSES, normaliseAdhocRuns, RECOVERY_STATUSES, RECOVERY_PHASES, RECOVERY_CLASSES, RECOVERY_CAUSES } from "@openclaw-mc/shared";

/** Maximum snapshots accepted in one ingest call. */
export const MAX_SNAPSHOT_BATCH = 20;

const nullableNumber = z.number().finite().nullable();
const nullableIso = z.string().datetime().nullable();

export const snapshotHealthSchema = z.enum(["ok", "stale", "unreachable", "unknown"]);
export const snapshotOriginSchema = z.enum(["local", "remote"]);

export const jobSummarySchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(200),
  enabled: z.boolean(),
  status: z.string().max(64).nullable(),
  running: z.boolean(),
  lastRunAt: nullableIso,
  nextRunAt: nullableIso,
  lastDurationMs: nullableNumber,
  activeDurationMs: nullableNumber,
  errorReason: z.string().max(200).nullable(),
});

export const gatewaySummarySchema = z.object({
  status: z.string().max(64).nullable(),
  lastSuccessAt: nullableIso,
  version: z.string().max(64).nullable(),
  uptimeSeconds: nullableNumber,
  ready: z.boolean().nullable(),
  coreReady: z.boolean().nullable(),
  failing: z.array(z.string().max(80)).max(10),
  source: z.enum(["readyz", "health", "systemd", "unavailable"]),
  eventLoopDelayP99Ms: nullableNumber,
  eventLoopDelayMaxMs: nullableNumber,
  cpuCoreRatio: nullableNumber,
  mainThreadCoreRatio: nullableNumber,
  workerCoreRatio: nullableNumber,
  hostCpuUtilization: nullableNumber,
  unitState: z.string().max(32).nullable(),
  recentCrashCount: nullableNumber,
});

export const resourceSummarySchema = z.object({
  cpuPercent: nullableNumber,
  load1: nullableNumber,
  load5: nullableNumber,
  load15: nullableNumber,
  ramUsedBytes: nullableNumber,
  ramTotalBytes: nullableNumber,
  diskUsedBytes: nullableNumber,
  diskTotalBytes: nullableNumber,
});

const usageTokenCountsSchema = z.object({
  input: nullableNumber,
  output: nullableNumber,
  cacheRead: nullableNumber,
  cacheWrite: nullableNumber,
  total: nullableNumber,
});

export const usageCostSchema = z.object({
  amount: nullableNumber,
  currency: z.literal("USD"),
  basis: z.literal("runtime-estimated"),
  coverage: z.enum(["complete", "partial", "unknown"]),
  missingCostEntries: nullableNumber,
  cacheUnmeasuredInputTokens: nullableNumber,
});

export const usageWindowSchema = z.object({
  period: z.enum(["day", "month"]),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  tokens: usageTokenCountsSchema,
  cost: usageCostSchema,
  calls: nullableNumber,
});

export const modelUsageSchema = z.object({
  provider: z.string().max(120).nullable(),
  model: z.string().max(120).nullable(),
  tokens: usageTokenCountsSchema,
  cost: usageCostSchema,
  calls: nullableNumber,
});

/**
 * The detailed usage block.
 *
 * Optional and nullable so that snapshots stored before the usage feature
 * existed still validate against this schema.
 */
export const usageSummarySchema = z.object({
  source: z.literal("session-usage"),
  asOf: z.string().datetime(),
  timezone: z.literal("UTC"),
  day: usageWindowSchema,
  month: usageWindowSchema,
  models: z.array(modelUsageSchema).max(20),
  truncated: z.boolean(),
  agentDatabases: nullableNumber,
  agentDatabasesMissing: nullableNumber.optional(),
  untimedRows: nullableNumber,
});

export const tokenSummarySchema = z.object({
  totalTokens: nullableNumber,
  costUsd: nullableNumber,
  source: z.enum(["reported", "unavailable"]),
  usage: usageSummarySchema.nullable().optional(),
});

export const logSummarySchema = z.object({
  level: z.string().min(1).max(16),
  category: z.string().min(1).max(32),
  count: z.number().int().min(0),
  firstAt: nullableIso,
  lastAt: nullableIso,
  fingerprint: z.string().min(1).max(64),
});

const recoveryProgressSchema = z.object({
  incidentKey: z.string().min(1).max(96),
  jobId: z.string().max(128).nullable().optional(),
  jobLabel: z.string().max(120).nullable().optional(),
  phase: z.enum(RECOVERY_PHASES as readonly [string, ...string[]]),
  status: z.enum(RECOVERY_STATUSES as readonly [string, ...string[]]),
  classifiedAs: z.enum(RECOVERY_CLASSES as readonly [string, ...string[]]),
  safeCause: z.enum(RECOVERY_CAUSES as readonly [string, ...string[]]),
  attempt: nullableNumber,
  maxAttempts: nullableNumber,
  detectedAt: nullableIso,
  updatedAt: nullableIso,
  nextCheckAt: nullableIso,
  autoRecoverAllowed: z.boolean(),
  verified: z.boolean(),
});

const recoverySummarySchema = z.object({
  active: z.array(recoveryProgressSchema).max(20),
  recent: z.array(recoveryProgressSchema).max(20),
});

export const snapshotSchema = z.object({
  agentId: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  hostname: z.string().min(1).max(256),
  platform: z.string().min(1).max(64),
  openclawVersion: z.string().max(64).nullable(),
  status: z.enum(AGENT_STATUSES as readonly [string, ...string[]]),
  task: z.string().max(200).nullable(),
  activity: z.string().max(200).nullable(),
  tool: z.string().max(64).nullable(),
  jobs: z.array(jobSummarySchema).max(200),
  adhocRuns: z.unknown().transform(normaliseAdhocRuns).optional(),
  recovery: recoverySummarySchema.nullable().optional(),
  gateway: gatewaySummarySchema.nullable(),
  resources: resourceSummarySchema.nullable(),
  tokens: tokenSummarySchema.nullable(),
  logs: z.array(logSummarySchema).max(100),
  collectedAt: z.string().datetime(),
  health: snapshotHealthSchema,
  origin: snapshotOriginSchema,
  errorReason: z.string().max(200).nullable(),
});

export const snapshotBatchSchema = z.object({
  snapshots: z.array(snapshotSchema).max(MAX_SNAPSHOT_BATCH),
});

export type SnapshotInput = z.infer<typeof snapshotSchema>;