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