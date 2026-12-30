/**
 * Contract mirror test.
 *
 * The API validates inbound snapshots with zod; the collector builds them
 * against the TypeScript types in `@openclaw-mc/shared/snapshot`. If the
 * two ever drift, this test fails — that is the whole point.
 */

import { describe, expect, it } from "vitest";
import type { AgentSnapshot } from "@openclaw-mc/shared";
import { snapshotSchema, snapshotBatchSchema, MAX_SNAPSHOT_BATCH } from "./snapshot-schema.js";

const VALID: AgentSnapshot = {
  agentId: "quinn-local",
  name: "Quinn",
  hostname: "vps-quinn",
  platform: "linux/x64",
  openclawVersion: "2026.12.29",
  status: "IDLE",
  task: null,
  activity: null,
  tool: null,
  jobs: [
    {
      id: "job-1",
      name: "Watcher",
      enabled: true,
      status: "ok",
      running: false,
      lastRunAt: "2026-12-29T16:00:00.000Z",
      nextRunAt: "2026-12-29T16:05:00.000Z",
      lastDurationMs: 120,
      activeDurationMs: null,
      errorReason: null,
    },
  ],
  gateway: {
    status: "ready",
    ready: true, coreReady: true, failing: [], source: "readyz", eventLoopDelayP99Ms: null, eventLoopDelayMaxMs: null, cpuCoreRatio: null, mainThreadCoreRatio: null, workerCoreRatio: null, hostCpuUtilization: null, unitState: "active", recentCrashCount: null,
    lastSuccessAt: "2026-12-29T16:04:00.000Z",
    version: "2026.12.29",
    uptimeSeconds: 3600,
  },
  resources: {
    cpuPercent: 4.2,
    load1: 0.3,
    load5: 0.4,
    load15: 0.5,
    ramUsedBytes: 1000000000,
    ramTotalBytes: 2000000000,
    diskUsedBytes: 3000000000,
    diskTotalBytes: 4000000000,
  },
  tokens: { totalTokens: null, costUsd: null, source: "unavailable" },
  logs: [
    {
      level: "ERROR",
      category: "auth",
      count: 2,
      firstAt: "2026-12-29T15:00:00.000Z",
      lastAt: "2026-12-29T15:30:00.000Z",
      fingerprint: "abc123def456",
    },
  ],
  collectedAt: "2026-12-29T16:05:00.000Z",
  health: "ok",
  origin: "local",
  errorReason: null,
};

describe("snapshot schema", () => {
  it("accepts a snapshot built against the shared contract", () => {
    const parsed = snapshotSchema.safeParse(VALID);
    expect(parsed.success).toBe(true);
  });

  it("strips unknown fields instead of forwarding them", () => {
    const parsed = snapshotSchema.safeParse({
      ...VALID,
      secret: "super-secret-token",
      nested: { a: 1 },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).not.toHaveProperty("secret");
    expect(parsed.data).not.toHaveProperty("nested");
  });

  it("rejects a snapshot missing required fields", () => {
    const { collectedAt, ...withoutStamp } = VALID;
    expect(collectedAt).toBeTruthy();
    expect(snapshotSchema.safeParse(withoutStamp).success).toBe(false);
  });

  it("rejects an unknown health value", () => {
    const parsed = snapshotSchema.safeParse({ ...VALID, health: "sortof-ok" });
    expect(parsed.success).toBe(false);
  });

  it("rejects an unknown origin value", () => {
    const parsed = snapshotSchema.safeParse({ ...VALID, origin: "somewhere-else" });
    expect(parsed.success).toBe(false);
  });

  it("rejects a non-ISO collectedAt", () => {
    const parsed = snapshotSchema.safeParse({ ...VALID, collectedAt: "yesterday" });
    expect(parsed.success).toBe(false);
  });

  it("bounds the batch size", () => {
    const many = Array.from({ length: MAX_SNAPSHOT_BATCH + 1 }, () => VALID);
    expect(snapshotBatchSchema.safeParse({ snapshots: many }).success).toBe(false);
  });

  it("accepts a batch at the limit", () => {
    const many = Array.from({ length: MAX_SNAPSHOT_BATCH }, () => VALID);
    expect(snapshotBatchSchema.safeParse({ snapshots: many }).success).toBe(true);
  });
});

/**
 * The usage block.
 *
 * The API stores the token summary as opaque JSON, so the detailed usage
 * block rides in the same column with no database migration. That only
 * works if the schema accepts both the new shape and the legacy one that
 * was stored before the usage feature existed.
 */
const USAGE_WINDOW = {
  period: "day",
  startAt: "2026-12-29T00:00:00.000Z",
  endAt: "2026-12-30T00:00:00.000Z",
  tokens: { input: 120, output: 60, cacheRead: 230, cacheWrite: 10, total: 420 },
  cost: {
    amount: 1.5,
    currency: "USD",
    basis: "runtime-estimated",
    coverage: "complete",
    missingCostEntries: 0,
    cacheUnmeasuredInputTokens: 0,
  },
  calls: 5,
};

const USAGE = {
  source: "session-usage",
  asOf: "2026-12-29T12:00:00.000Z",
  timezone: "UTC",
  day: USAGE_WINDOW,
  month: { ...USAGE_WINDOW, period: "month", startAt: "2026-12-01T00:00:00.000Z", endAt: "2027-01-01T00:00:00.000Z" },
  models: [
    {
      provider: "openai",
      model: "gpt-fixture",
      tokens: { input: 120, output: 60, cacheRead: 230, cacheWrite: 10, total: 420 },
      cost: {
        amount: 1.5,
        currency: "USD",
        basis: "runtime-estimated",
        coverage: "complete",
        missingCostEntries: 0,
        cacheUnmeasuredInputTokens: 0,
      },
      calls: 5,
    },
  ],
  truncated: false,
  agentDatabases: 1,
  untimedRows: 0,
};

describe("usage block in the snapshot schema", () => {
  it("accepts a snapshot carrying the detailed usage block", () => {
    const parsed = snapshotSchema.safeParse({
      ...VALID,
      tokens: { totalTokens: 420, costUsd: 1.5, source: "reported", usage: USAGE },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.tokens?.usage?.day.tokens.total).toBe(420);
    expect(parsed.data.tokens?.usage?.day.cost.basis).toBe("runtime-estimated");
    expect(parsed.data.tokens?.usage?.day.cost.currency).toBe("USD");
    expect(parsed.data.tokens?.usage?.models).toHaveLength(1);
  });

  it("still accepts a legacy snapshot that has no usage block", () => {
    const legacy = {
      ...VALID,
      tokens: { totalTokens: 1234, costUsd: 0.5, source: "reported" },
    };
    const parsed = snapshotSchema.safeParse(legacy);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.tokens?.usage).toBeUndefined();
  });

  it("accepts a usage block whose cost is unknown", () => {
    const parsed = snapshotSchema.safeParse({
      ...VALID,
      tokens: {
        totalTokens: null,
        costUsd: null,
        source: "unavailable",
        usage: {
          ...USAGE,
          day: {
            ...USAGE_WINDOW,
            tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, total: null },
            cost: {
              amount: null,
              currency: "USD",
              basis: "runtime-estimated",
              coverage: "unknown",
              missingCostEntries: null,
              cacheUnmeasuredInputTokens: null,
            },
            calls: null,
          },
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.tokens?.usage?.day.cost.amount).toBeNull();
    expect(parsed.data.tokens?.usage?.day.cost.coverage).toBe("unknown");
  });

  it("rejects a usage block with a currency or a basis it cannot vouch for", () => {
    const wrongCurrency = snapshotSchema.safeParse({
      ...VALID,
      tokens: {
        totalTokens: null,
        costUsd: null,
        source: "unavailable",
        usage: { ...USAGE, day: { ...USAGE_WINDOW, cost: { ...USAGE_WINDOW.cost, currency: "EUR" } } },
      },
    });
    expect(wrongCurrency.success).toBe(false);

    const wrongBasis = snapshotSchema.safeParse({
      ...VALID,
      tokens: {
        totalTokens: null,
        costUsd: null,
        source: "unavailable",
        usage: { ...USAGE, day: { ...USAGE_WINDOW, cost: { ...USAGE_WINDOW.cost, basis: "provider-invoiced" } } },
      },
    });
    expect(wrongBasis.success).toBe(false);
  });

  it("rejects a usage block that is missing a window", () => {
    const { month, ...withoutMonth } = USAGE;
    expect(month).toBeTruthy();
    const parsed = snapshotSchema.safeParse({
      ...VALID,
      tokens: { totalTokens: null, costUsd: null, source: "unavailable", usage: withoutMonth },
    });
    expect(parsed.success).toBe(false);
  });

  it("bounds the per-model list", () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ ...USAGE.models[0], model: "m" + i }));
    const parsed = snapshotSchema.safeParse({
      ...VALID,
      tokens: { totalTokens: null, costUsd: null, source: "unavailable", usage: { ...USAGE, models: many } },
    });
    expect(parsed.success).toBe(false);
  });
});

describe("ad hoc receipt section", () => {
  it("preserves only the fixed allowlisted receipt metadata", async () => {
    const { normaliseAdhocRuns } = await import("@openclaw-mc/shared");
    const t=Date.parse("2026-12-30T12:00:00Z");
    const payload=normaliseAdhocRuns({source:"agent-run-receipts",readAtMs:t,windowHours:24,truncated:false,runs:[
      {id:"abcdef0123456789",label:"secret-token-123",state:"completed",outcome:"timed_out",startedAtMs:t-2000,endedAtMs:t-1000,sessionKey:"private",prompt:"private"},
    ]});
    expect(payload?.runs[0]).toEqual({id:"abcdef0123456789",label:"Orion ad hoc task",state:"blocked",outcome:"timed_out",startedAtMs:t-2000,endedAtMs:t-1000});
    expect(JSON.stringify(payload)).not.toContain("private");
  });
});
