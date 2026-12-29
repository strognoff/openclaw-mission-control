/**
 * Regression tests for the live-state derivation.
 *
 * The bug these lock down: the office and the agent detail view rendered the
 * cached `Agent.currentStatus` column, which is written once per ingest and
 * never refreshed on its own — so every agent showed "Waiting" regardless of
 * what the collector had actually observed, and "no job running" was
 * indistinguishable from "we have no data".
 *
 * The tests use the real stored snapshot shape (see
 * tests/support/fixture-data.mjs, which mirrors packages/shared/src/snapshot.ts)
 * and assert:
 *
 *   - a fresh observation with nothing running is "Idle" (not "Waiting"),
 *   - an old observation is "Stale" and carries its real age,
 *   - an agent with no observation at all is "Unavailable" and says so,
 *   - "no running jobs" and "data unavailable" are different states with
 *     different wording,
 *   - activity entries exist only where two consecutive real observations
 *     actually differ.
 */

import { describe, expect, it } from "vitest";
import type { SnapshotRecord } from "@openclaw-mc/shared";
import {
  deriveActivityEntries,
  deriveLiveAgentState,
  deriveLiveAgentStates,
  formatDuration,
  gatewayState,
  latestSnapshotByAgent,
  snapshotAgeMs,
  STALE_AFTER_MS,
} from "@/lib/live-state";
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM fixture shared with the browser harness
import { buildFixtureData } from "./support/fixture-data.mjs";

const NOW = Date.parse("2026-12-29T22:00:00.000Z");

function fixture() {
  return buildFixtureData(NOW) as unknown as {
    agents: { id: string; currentStatus: string }[];
    snapshots: SnapshotRecord[];
  };
}

describe("deriveLiveAgentState", () => {
  it("reports an agent with no observation as unavailable, not idle", () => {
    const state = deriveLiveAgentState(undefined, NOW);

    expect(state.availability).toBe("unavailable");
    expect(state.activity).toBe("unavailable");
    expect(state.headline).toBe("Unavailable");
    expect(state.hasData).toBe(false);
    expect(state.detail).toMatch(/data unavailable/i);
    expect(state.detail).not.toMatch(/no scheduled job running/i);
  });

  it("reports a fresh observation with nothing running as idle", () => {
    const { snapshots } = fixture();
    const bravo = snapshots.filter((s) => s.agentId === "bravo");
    const state = deriveLiveAgentState(bravo[0], NOW);

    expect(state.availability).toBe("fresh");
    expect(state.activity).toBe("idle");
    expect(state.headline).toBe("Idle");
    expect(state.detail).toMatch(/no scheduled job running/i);
    expect(state.detail).not.toMatch(/data unavailable/i);
    expect(state.runningCount).toBe(0);
    expect(state.hasData).toBe(true);
  });

  it("reports a running job from the stored job list", () => {
    const { snapshots } = fixture();
    const alpha = snapshots.filter((s) => s.agentId === "alpha");
    const state = deriveLiveAgentState(alpha[alpha.length - 1], NOW);

    expect(state.activity).toBe("running");
    expect(state.headline).toBe("Running");
    expect(state.runningCount).toBe(1);
    expect(state.runningJobs[0].name).toBe("Fixture Alpha Job");
    expect(state.detail).toContain("Fixture Alpha Job");
  });

  it("reports an old observation as stale and carries its real age", () => {
    const { snapshots } = fixture();
    const charlie = snapshots.filter((s) => s.agentId === "charlie");
    const state = deriveLiveAgentState(charlie[0], NOW);

    expect(state.availability).toBe("stale");
    expect(state.activity).toBe("stale");
    expect(state.headline).toBe("Stale");
    expect(state.observedAgeMs).toBe(600_000);
    expect(state.detail).toContain("10m 00s");
    expect(state.detail).not.toMatch(/no scheduled job running/i);
  });

  it("keeps 'stale' and 'unavailable' apart when the collector saw a broken host", () => {
    const { snapshots } = fixture();
    const broken = {
      ...snapshots[0],
      agentId: "echo",
      health: "unreachable" as const,
      collectedAt: new Date(NOW - 1_000).toISOString(),
    };

    const state = deriveLiveAgentState(broken, NOW);

    expect(state.availability).toBe("unavailable");
    expect(state.detail).toMatch(/unreachable/i);
    expect(state.detail).toMatch(/data unavailable/i);
  });

  it("carries the real gateway verdict, job run and next run", () => {
    const { snapshots } = fixture();
    const bravo = snapshots.filter((s) => s.agentId === "bravo");
    const state = deriveLiveAgentState(bravo[0], NOW);

    expect(state.gateway).toBe("ready");
    expect(state.gatewayStatus).toBe("ready");
    expect(state.lastRun?.name).toBe("Fixture Bravo Job");
    expect(state.lastRun?.durationMs).toBe(12_000);
    expect(state.nextRun?.name).toBe("Fixture Bravo Job");
    expect(state.lastObservedAt).toBe(bravo[0].collectedAt);
    expect(state.observedJobCount).toBe(1);
  });
});

describe("latestSnapshotByAgent / deriveLiveAgentStates", () => {
  it("keeps only the newest snapshot per agent", () => {
    const { snapshots } = fixture();
    const latest = latestSnapshotByAgent(snapshots);

    expect(latest.size).toBe(3);
    expect(latest.get("alpha")?.id).toBe("snapshot-alpha-3");
    expect(latest.get("bravo")?.id).toBe("snapshot-bravo-1");
    expect(latest.has("delta")).toBe(false);
  });

  it("has no state at all for an agent that never reported", () => {
    const { snapshots } = fixture();
    const states = deriveLiveAgentStates(snapshots, NOW);

    expect(states.has("delta")).toBe(false);
    expect(states.get("bravo")?.headline).toBe("Idle");
    expect(states.get("charlie")?.headline).toBe("Stale");
    expect(states.get("alpha")?.headline).toBe("Running");
  });
});

describe("deriveActivityEntries", () => {
  it("creates an entry only where two consecutive observations differ", () => {
    const { snapshots } = fixture();
    const entries = deriveActivityEntries(snapshots, 100);

    const started = entries.filter((e) => e.kind === "job_started");
    expect(started).toHaveLength(1);
    expect(started[0].agentId).toBe("alpha");
    expect(started[0].detail).toContain("Fixture Alpha Job");
    expect(started[0].at).toBe(
      snapshots.find((s) => s.id === "snapshot-alpha-2")?.collectedAt,
    );

    // Bravo and Charlie have a single observation each: nothing changed, so
    // nothing may be invented for them beyond the "observed" marker.
    const bravoMotion = entries.filter(
      (e) => e.agentId === "bravo" && e.kind !== "observed",
    );
    expect(bravoMotion).toHaveLength(0);

    const charlieMotion = entries.filter(
      (e) => e.agentId === "charlie" && e.kind !== "observed",
    );
    expect(charlieMotion).toHaveLength(0);
  });

  it("records the observed status change and marks the first observation", () => {
    const { snapshots } = fixture();
    const entries = deriveActivityEntries(snapshots, 100);

    const statusChange = entries.find((e) => e.kind === "status_changed");
    expect(statusChange?.agentId).toBe("alpha");
    expect(statusChange?.detail).toContain("IDLE");
    expect(statusChange?.detail).toContain("WORKING");

    const observed = entries.filter((e) => e.kind === "observed");
    expect(observed.length).toBe(3);
    expect(
      observed.find((e) => e.agentId === "bravo")?.detail,
    ).toMatch(/first observation/i);
  });

  it("records a short run completed between two idle/ok snapshots", () => {
    const { snapshots } = fixture();
    const first = snapshots.find((s) => s.id === "snapshot-bravo-1")!;
    const second = {
      ...first,
      id: "snapshot-bravo-short-run",
      collectedAt: new Date(Date.parse(first.collectedAt) + 60_000).toISOString(),
      jobs: first.jobs.map((job) => ({
        ...job,
        running: false,
        lastRunAt: new Date(Date.parse(first.collectedAt) + 10_000).toISOString(),
      })),
    };
    const completed = deriveActivityEntries([first, second], 20).filter((e) => e.kind === "job_finished");
    expect(completed).toHaveLength(1);
    expect(completed[0].detail).toContain("completed run recorded");
    expect(deriveActivityEntries([first, {...second, jobs: first.jobs}], 20).filter((e) => e.kind === "job_finished")).toHaveLength(0);
  });
  it("returns the newest entries first and honours the limit", () => {
    const { snapshots } = fixture();
    const entries = deriveActivityEntries(snapshots, 2);

    expect(entries).toHaveLength(2);
    const times = entries.map((e) => Date.parse(e.at));
    expect(times[0]).toBeGreaterThanOrEqual(times[1]);
  });
});

describe("helpers", () => {
  it("formats durations", () => {
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(600_000)).toBe("10m 00s");
    expect(formatDuration(3_600_000)).toBe("1h 00m");
    expect(formatDuration(null)).toBe("—");
  });

  it("measures snapshot age against the supplied clock", () => {
    const { snapshots } = fixture();
    expect(snapshotAgeMs(snapshots[0], NOW)).toBe(180_000);
    expect(snapshotAgeMs(undefined, NOW)).toBeNull();
  });

  it("maps the stored gateway status onto the rendered states", () => {
    const { snapshots } = fixture();
    expect(gatewayState(snapshots[0])).toBe("ready");
    expect(gatewayState({ ...snapshots[0], gateway: null })).toBe("unknown");
  });

  it("uses a three minute staleness budget", () => {
    expect(STALE_AFTER_MS).toBe(180_000);
  });
});