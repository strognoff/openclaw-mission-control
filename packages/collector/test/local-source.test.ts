import { describe, it, expect } from "vitest";
import { LocalSource, mapCronJob } from "../src/sources/local-source.js";
import type { LocalProbe } from "../src/sources/local-source.js";

const RAW_JOB = {
  id: "job-1",
  name: "Daily Prediction Report",
  enabled: true,
  status: "ok",
  description: "internal prose that must never be copied",
  payload: { message: "raw prompt text" },
  state: {
    lastRunStatus: "ok",
    lastRunAtMs: 1798562106295,
    nextRunAtMs: 1798562286295,
    lastDurationMs: 20452,
    lastMeaningfulResult: { summary: "internal heartbeat summary prose" },
  },
};

describe("mapCronJob", () => {
  it("keeps only the allowlisted fields", () => {
    const mapped = mapCronJob(RAW_JOB)!;
    expect(Object.keys(mapped).sort()).toEqual([
      "activeDurationMs",
      "enabled",
      "errorReason",
      "id",
      "lastDurationMs",
      "lastRunAt",
      "name",
      "nextRunAt",
      "running",
      "status",
    ].sort());
    expect(mapped).not.toHaveProperty("payload");
    expect(mapped).not.toHaveProperty("description");
    expect(JSON.stringify(mapped)).not.toContain("internal prose");
    expect(JSON.stringify(mapped)).not.toContain("internal heartbeat summary prose");
  });

  it("maps status, running flag and timings", () => {
    const mapped = mapCronJob(RAW_JOB)!;
    expect(mapped.status).toBe("ok");
    expect(mapped.running).toBe(false);
    expect(mapped.lastRunAt).toBe(1798562106295);
    expect(mapped.nextRunAt).toBe(1798562286295);
    expect(mapped.lastDurationMs).toBe(20452);
    expect(mapped.errorReason).toBeNull();
  });

  it("marks a running job and surfaces a short failure label", () => {
    const mapped = mapCronJob({
      id: "job-2",
      name: "Broken",
      enabled: true,
      status: "running",
      state: { lastRunStatus: "error" },
    })!;
    expect(mapped.running).toBe(true);
    expect(mapped.errorReason).toBe("error");
  });

  it("returns null for entries without an id", () => {
    expect(mapCronJob(null)).toBeNull();
    expect(mapCronJob("string")).toBeNull();
    expect(mapCronJob([])).toBeNull();
    expect(mapCronJob({ name: "no id" })).toBeNull();
  });
});

function probe(overrides: Partial<LocalProbe> = {}): LocalProbe {
  return {
    hostname: () => "test-host",
    platform: () => "linux/x64",
    openclawVersion: async () => "2026.12.29",
    cronJobs: async () => ({rows: [RAW_JOB], truncated: false}),
    gateway: async () => ({
      status: "ready",
      ready: true, coreReady: true, failing: [], source: "readyz", eventLoopDelayP99Ms: null, eventLoopDelayMaxMs: null, cpuCoreRatio: null, mainThreadCoreRatio: null, workerCoreRatio: null, hostCpuUtilization: null, unitState: "active", recentCrashCount: null,
      lastSuccessAt: "2026-12-29T10:00:00.000Z",
      version: "2026.12.29",
      uptimeSeconds: 3600,
    }),
    resources: async () => ({
      cpuPercent: 12.5,
      load1: 0.5,
      load5: 0.4,
      load15: 0.3,
      ramUsedBytes: 1000,
      ramTotalBytes: 2000,
      diskUsedBytes: 3000,
      diskTotalBytes: 4000,
    }),
    tokens: async () => null,
    logLines: async () => [],
    ...overrides,
  };
}

describe("LocalSource", () => {
  it("builds a snapshot from the local probe", async () => {
    const source = new LocalSource({ id: "quinn", name: "Quinn", probe: probe() });
    const snap = await source.poll({ signal: new AbortController().signal, now: 1798562106295 });
    expect(snap.agentId).toBe("quinn");
    expect(snap.origin).toBe("local");
    expect(snap.hostname).toBe("test-host");
    expect(snap.openclawVersion).toBe("2026.12.29");
    expect(snap.jobs).toHaveLength(1);
    expect(snap.gateway?.status).toBe("ready");
    expect(snap.resources?.cpuPercent).toBe(12.5);
    expect(snap.collectedAt).toBe("2026-12-29T16:35:06.295Z");
  });

  it("isolates a failing section instead of losing the whole snapshot", async () => {
    const source = new LocalSource({
      id: "quinn",
      name: "Quinn",
      probe: probe({
        cronJobs: async () => {
          throw new Error("cron listing failed");
        },
        logLines: async () => {
          throw new Error("log read failed");
        },
      }),
    });
    const snap = await source.poll({ signal: new AbortController().signal, now: 0 });
    expect(snap.jobs).toEqual([]);
    expect(snap.logs).toEqual([]);
    expect(snap.gateway?.status).toBe("ready");
    expect(snap.resources?.cpuPercent).toBe(12.5);
  });

  it("never leaks probe internals into the snapshot", async () => {
    const source = new LocalSource({ id: "quinn", name: "Quinn", probe: probe() });
    const snap = await source.poll({ signal: new AbortController().signal, now: 0 });
    const serialised = JSON.stringify(snap);
    expect(serialised).not.toContain("raw prompt text");
    expect(serialised).not.toContain("internal prose");
    expect(Object.keys(snap)).not.toContain("probe");
  });
});
