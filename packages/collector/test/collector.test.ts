import { describe, it, expect, vi, afterEach } from "vitest";
import { Collector } from "../src/collector.js";
import type { SourceAdapter } from "../src/types.js";

afterEach(() => {
  vi.useRealTimers();
});

function snapshot(now: number) {
  return {
    agentId: "quinn",
    name: "Quinn",
    hostname: "test-host",
    platform: "linux/x64",
    openclawVersion: "2026.12.29",
    status: "IDLE",
    task: null,
    activity: null,
    tool: null,
    jobs: [],
    gateway: null,
    resources: null,
    tokens: null,
    logs: [],
    collectedAt: new Date(now).toISOString(),
    health: "ok" as const,
    origin: "local" as const,
    errorReason: null,
  };
}

describe("Collector", () => {
  it("never polls a source twice while a poll is still running", async () => {
    vi.useFakeTimers();
    let polls = 0;
    const source: SourceAdapter = {
      id: "hangs",
      name: "Hangs",
      origin: "local",
      poll: () => {
        polls += 1;
        return new Promise(() => {});
      },
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 1,
      jitterMs: 0,
      timeoutMs: 100,
      random: () => 0,
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(polls).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(polls).toBe(1);
    collector.stop();
  });

  it("times out a hanging poll and marks the source unreachable", async () => {
    vi.useFakeTimers();
    const source: SourceAdapter = {
      id: "hangs",
      name: "Hangs",
      origin: "local",
      poll: () => new Promise(() => {}),
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 1,
      jitterMs: 0,
      timeoutMs: 250,
      random: () => 0,
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(300);
    const status = collector.status()[0]!;
    expect(status.health).toBe("unreachable");
    expect(status.consecutiveFailures).toBe(1);
    expect(status.lastError).toContain("timed out");
    collector.stop();
  });

  it("backs off exponentially up to the ceiling after failures", async () => {
    vi.useFakeTimers();
    let clock = 1000000;
    const now = () => clock;
    const source: SourceAdapter = {
      id: "fails",
      name: "Fails",
      origin: "remote",
      poll: async () => {
        throw new Error("connection refused");
      },
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 1,
      jitterMs: 0,
      timeoutMs: 500,
      backoffBaseMs: 1000,
      maxBackoffMs: 4000,
      now,
      random: () => 0,
    });
    collector.start();

    await vi.advanceTimersByTimeAsync(1);
    let status = collector.status()[0]!;
    expect(status.consecutiveFailures).toBe(1);
    expect(status.nextRunAt! - now()).toBe(1000);

    clock += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    status = collector.status()[0]!;
    expect(status.consecutiveFailures).toBe(2);
    expect(status.nextRunAt! - now()).toBe(2000);

    clock += 2000;
    await vi.advanceTimersByTimeAsync(2000);
    status = collector.status()[0]!;
    expect(status.consecutiveFailures).toBe(3);
    expect(status.nextRunAt! - now()).toBe(4000);

    clock += 4000;
    await vi.advanceTimersByTimeAsync(4000);
    status = collector.status()[0]!;
    expect(status.consecutiveFailures).toBe(4);
    expect(status.nextRunAt! - now()).toBe(4000);
    collector.stop();
  });

  it("adds jitter inside the configured window", async () => {
    vi.useFakeTimers();
    const source: SourceAdapter = {
      id: "ok",
      name: "Ok",
      origin: "local",
      poll: async (ctx) => snapshot(ctx.now),
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 10,
      jitterMs: 5000,
      random: () => 0.5,
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(3000);
    const status = collector.status()[0]!;
    const delay = status.nextRunAt! - Date.now();
    expect(delay).toBeGreaterThanOrEqual(10000);
    expect(delay).toBeLessThanOrEqual(15000);
    collector.stop();
  });

  it("marks a source ok after a good poll and stale once the budget expires", async () => {
    vi.useFakeTimers();
    let clock = 1000000;
    const source: SourceAdapter = {
      id: "ok",
      name: "Ok",
      origin: "local",
      poll: async (ctx) => snapshot(ctx.now),
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 10,
      jitterMs: 0,
      staleAfterMs: 60000,
      now: () => clock,
      random: () => 0,
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(collector.status()[0]!.health).toBe("ok");

    clock += 61000;
    expect(collector.status()[0]!.health).toBe("stale");
    collector.stop();
  });

  it("reports unknown until a source has been polled once", async () => {
    const source: SourceAdapter = {
      id: "never",
      name: "Never",
      origin: "remote",
      poll: async () => snapshot(0),
    };
    const collector = new Collector({ sources: [source] });
    expect(collector.status()[0]!.health).toBe("unknown");
  });

  it("keeps secrets out of the recorded error text", async () => {
    vi.useFakeTimers();
    const source: SourceAdapter = {
      id: "leaky",
      name: "Leaky",
      origin: "remote",
      poll: async () => {
        throw new Error("failed with token sk-proj-abcdefghijklmnopqrs");
      },
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 1,
      jitterMs: 0,
      random: () => 0,
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(1);
    const status = collector.status()[0]!;
    expect(status.lastError).not.toContain("sk-proj-abcdefghijklmnopqrs");
    expect(status.lastError).toContain("redacted");
    collector.stop();
  });

  it("reports a successful poll through the snapshot callback", async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const source: SourceAdapter = {
      id: "ok",
      name: "Ok",
      origin: "local",
      poll: async (ctx) => snapshot(ctx.now),
    };
    const collector = new Collector({
      sources: [source],
      intervalSeconds: 1,
      jitterMs: 0,
      random: () => 0,
      onSnapshot: (snap) => {
        seen.push(snap.agentId);
      },
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(["quinn"]);
    collector.stop();
  });
});
