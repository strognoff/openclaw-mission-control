import { describe, it, expect } from "vitest";
import {
  projectSnapshot,
  safeIso,
  safeNumber,
  safeString,
  MAX_JOBS,
  MAX_LOGS,
} from "../src/allowlist.js";

const CONTRACT_KEYS = [
  "activity",
  "agentId",
  "collectedAt",
  "errorReason",
  "gateway",
  "health",
  "hostname",
  "jobs",
  "logs",
  "name",
  "openclawVersion",
  "origin",
  "platform",
  "resources",
  "status",
  "task",
  "tokens",
  "tool",
].sort();

describe("projectSnapshot", () => {
  it("emits exactly the contract keys and nothing else", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      name: "Quinn",
      secretThing: "must not survive",
      payload: { msg: "raw text" },
      state: { lastMeaningfulResult: { summary: "internal heartbeat prose" } },
    });
    expect(Object.keys(out).sort()).toEqual(CONTRACT_KEYS);
    expect(JSON.stringify(out)).not.toContain("must not survive");
    expect(JSON.stringify(out)).not.toContain("internal heartbeat prose");
  });

  it("rejects an agent id with characters outside the allowlist", () => {
    expect(() => projectSnapshot({ agentId: "quinn/../root" })).toThrow();
    expect(() => projectSnapshot({ agentId: "" })).toThrow();
    expect(() => projectSnapshot({})).toThrow();
    expect(() => projectSnapshot("not an object")).toThrow();
  });

  it("nulls out token-shaped strings instead of forwarding them", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      name: "sk-proj-abc123def456ghi789",
      errorReason: "Bearer eyJabcdefghijklmnop.eyJabcdefghijkl.sig",
    });
    expect(out.name).toBe("quinn");
    expect(out.errorReason).toBeNull();
  });

  it("nulls out invalid timestamps and keeps valid ones as ISO strings", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      collectedAt: "not-a-date",
      jobs: [
        { id: "j1", lastRunAt: "2026-12-29T10:00:00.000Z" },
        { id: "j2", lastRunAt: "nonsense" },
        { id: "j3", lastRunAt: 1798562106295 },
      ],
    });
    expect(out.collectedAt).toBe(new Date(0).toISOString());
    expect(out.jobs[0]?.lastRunAt).toBe("2026-12-29T10:00:00.000Z");
    expect(out.jobs[1]?.lastRunAt).toBeNull();
    expect(out.jobs[2]?.lastRunAt).toBe("2026-12-29T16:35:06.295Z");
  });

  it("maps an unrecognised agent status to UNKNOWN", () => {
    const out = projectSnapshot({ agentId: "quinn", status: "BANANA" });
    expect(out.status).toBe("UNKNOWN");
    expect(projectSnapshot({ agentId: "q", status: "IDLE" }).status).toBe("IDLE");
  });

  it("falls back to unknown health and local origin for invalid values", () => {
    const out = projectSnapshot({ agentId: "quinn", health: "weird", origin: "martian" });
    expect(out.health).toBe("unknown");
    expect(out.origin).toBe("local");
  });

  it("only reports token totals when a real source is claimed", () => {
    const reported = projectSnapshot({
      agentId: "quinn",
      tokens: { totalTokens: 1234, costUsd: 0.5, source: "reported" },
    });
    expect(reported.tokens?.totalTokens).toBe(1234);
    expect(reported.tokens?.source).toBe("reported");

    const unavailable = projectSnapshot({
      agentId: "quinn",
      tokens: { totalTokens: 9999, costUsd: 9, source: "unavailable" },
    });
    expect(unavailable.tokens?.totalTokens).toBeNull();
    expect(unavailable.tokens?.costUsd).toBeNull();
    expect(unavailable.tokens?.source).toBe("unavailable");

    const unlabelled = projectSnapshot({
      agentId: "quinn",
      tokens: { totalTokens: 42, costUsd: 1, source: "made-up" },
    });
    expect(unlabelled.tokens?.totalTokens).toBeNull();
  });

  it("keeps only allowlisted log fields and drops entries without a fingerprint", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      logs: [
        { level: "error", category: "auth", count: 3, fingerprint: "abc123abc123", message: "raw" },
        { level: "WARN", count: 1 },
        "not an object",
      ],
    });
    expect(out.logs).toHaveLength(1);
    const entry = out.logs[0]!;
    expect(entry.level).toBe("ERROR");
    expect(entry.category).toBe("auth");
    expect(entry.count).toBe(3);
    expect(entry).not.toHaveProperty("message");
  });

  it("bounds the job and log lists", () => {
    const jobs = Array.from({ length: MAX_JOBS + 50 }, (_, i) => ({
      id: "job-" + i,
      name: "job " + i,
    }));
    const logs = Array.from({ length: MAX_LOGS + 50 }, (_, i) => ({
      level: "INFO",
      category: "other",
      count: 1,
      fingerprint: "f" + String(i).padStart(11, "0"),
    }));
    const out = projectSnapshot({ agentId: "quinn", jobs, logs });
    expect(out.jobs.length).toBe(MAX_JOBS);
    expect(out.logs.length).toBe(MAX_LOGS);
  });

  it("drops jobs without an id", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      jobs: [{ name: "no id" }, null, { id: "keep", name: "kept" }],
    });
    expect(out.jobs).toHaveLength(1);
    expect(out.jobs[0]?.id).toBe("keep");
  });

  it("nulls non-numeric resource values", () => {
    const out = projectSnapshot({
      agentId: "quinn",
      resources: { cpuPercent: "high", load1: 1.5, ramUsedBytes: Number.NaN },
    });
    expect(out.resources?.cpuPercent).toBeNull();
    expect(out.resources?.load1).toBe(1.5);
    expect(out.resources?.ramUsedBytes).toBeNull();
  });
});

describe("scalar helpers", () => {
  it("safeString truncates and drops redacted values", () => {
    expect(safeString("x".repeat(500), 10)).toHaveLength(10);
    expect(safeString("sk-proj-abcdefghijklmnop", 100)).toBeNull();
    expect(safeString(undefined, 10)).toBeNull();
    expect(safeString(null, 10)).toBeNull();
  });

  it("safeNumber keeps only finite numbers", () => {
    expect(safeNumber(3)).toBe(3);
    expect(safeNumber(Number.NaN)).toBeNull();
    expect(safeNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeNumber("3")).toBeNull();
  });

  it("safeIso accepts epoch millis and ISO strings only", () => {
    expect(safeIso(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(safeIso("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00.000Z");
    expect(safeIso("nope")).toBeNull();
    expect(safeIso({})).toBeNull();
  });
});
