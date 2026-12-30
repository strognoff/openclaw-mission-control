/**
 * Tests for the live Kanban derivation.
 *
 * The board answers "what is every bot's work doing right now?". The rules
 * it has to obey, and what these tests lock down:
 *
 *   - a status is only claimed when the stored evidence supports it
 *     (running / failed / completed / queued), and a stale or unavailable
 *     observation produces an explicit "unknown", never a guess;
 *   - a retired job is left off the board unless its last run failed, so a
 *     blocked job stays visible while a dead one does not clutter the view;
 *   - a card keeps one identity across lane moves (agentId|jobId) and one
 *     run identity per run, so the same card is never duplicated and the
 *     same run is never shown twice;
 *   - a transition exists only where two consecutive REAL observations
 *     disagree — identical observations produce nothing;
 *   - the card and transition history are bounded.
 */

import { describe, expect, it } from "vitest";
import type { JobSummary, SnapshotRecord } from "@openclaw-mc/shared";
import {
  deriveJobStatus,
  deriveKanbanBoard,
  isBoardJob,
  KANBAN_LANES,
  MAX_TRANSITIONS,
} from "@/lib/kanban";
import { STALE_AFTER_MS } from "@/lib/live-state";

const NOW = Date.parse("2026-12-30T00:00:00.000Z");

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id: "job-1",
    name: "Job One",
    enabled: true,
    status: "ok",
    running: false,
    lastRunAt: null,
    nextRunAt: null,
    lastDurationMs: null,
    activeDurationMs: null,
    errorReason: null,
    ...overrides,
  } as JobSummary;
}

function snapshot(
  overrides: Partial<SnapshotRecord> & { agentId: string; collectedAt: string },
): SnapshotRecord {
  return {
    id: `snapshot-${overrides.agentId}-${overrides.collectedAt}`,
    health: "ok",
    origin: "local",
    status: "IDLE",
    name: overrides.agentId.toUpperCase(),
    hostname: `host-${overrides.agentId}`,
    platform: "linux/x64",
    openclawVersion: "2026.12.21",
    task: null,
    activity: null,
    tool: null,
    jobs: [],
    gateway: null,
    resources: null,
    tokens: null,
    logs: [],
    errorReason: null,
    ...overrides,
  } as SnapshotRecord;
}

describe("deriveJobStatus", () => {
  it("claims Running only when the stored record says a run is in flight", () => {
    expect(
      deriveJobStatus(job({ running: true, status: "ok" }), "fresh"),
    ).toBe("running");
  });

  it("claims Blocked when the stored last-run status is a failure", () => {
    for (const status of ["error", "failed", "failure", "timeout", "aborted"]) {
      expect(deriveJobStatus(job({ status }), "fresh")).toBe("failed");
    }
  });

  it("claims Blocked when the collector stored a failure label", () => {
    expect(
      deriveJobStatus(
        job({ status: "ok", errorReason: "boom" }),
        "fresh",
      ),
    ).toBe("failed");
  });

  it("claims Completed only when a completion time is known", () => {
    expect(
      deriveJobStatus(job({ status: "ok", lastRunAt: iso(-60_000) }), "fresh"),
    ).toBe("completed");
    // Enabled and never run: queued, not completed.
    expect(
      deriveJobStatus(job({ status: "ok", lastRunAt: null }), "fresh"),
    ).toBe("queued");
    // Disabled and never run: nothing can be claimed.
    expect(
      deriveJobStatus(
        job({ status: "ok", lastRunAt: null, enabled: false }),
        "fresh",
      ),
    ).toBe("unknown");
  });

  it("claims Queued only for an enabled job that has not run yet", () => {
    expect(
      deriveJobStatus(job({ enabled: true, lastRunAt: null }), "fresh"),
    ).toBe("queued");
    expect(
      deriveJobStatus(job({ enabled: false, lastRunAt: null }), "fresh"),
    ).toBe("unknown");
  });

  it("never claims a status from a stale or unavailable observation", () => {
    const running = job({ running: true, status: "ok" });
    expect(deriveJobStatus(running, "stale")).toBe("unknown");
    expect(deriveJobStatus(running, "unavailable")).toBe("unknown");
  });

  it("prefers Running over a stale failure label on the same record", () => {
    // A run in flight outranks the previous run's failure label.
    expect(
      deriveJobStatus(job({ running: true, errorReason: "boom" }), "fresh"),
    ).toBe("running");
  });
});

describe("isBoardJob", () => {
  it("keeps a job that is running or still enabled", () => {
    expect(isBoardJob(job({ running: true }))).toBe(true);
    expect(isBoardJob(job({ enabled: true }))).toBe(true);
  });

  it("keeps a retired job whose last run failed, so a block stays visible", () => {
    expect(isBoardJob(job({ enabled: false, status: "error" }))).toBe(true);
    expect(
      isBoardJob(job({ enabled: false, status: "ok", errorReason: "boom" })),
    ).toBe(true);
  });

  it("drops a retired job with nothing to report", () => {
    expect(isBoardJob(job({ enabled: false, status: "ok" }))).toBe(false);
  });
});

describe("deriveKanbanBoard — status mapping", () => {
  it("places each job in the lane its own evidence supports", () => {
    const snapshots = [
      snapshot({
        agentId: "alpha",
        collectedAt: iso(-10_000),
        jobs: [
          job({ id: "j-run", name: "Running job", running: true, activeDurationMs: 45_000, lastRunAt: iso(-3_600_000) }),
          job({ id: "j-ok", name: "Completed job", lastRunAt: iso(-120_000) }),
          job({ id: "j-fail", name: "Failed job", status: "error", errorReason: "boom", lastRunAt: iso(-90_000) }),
          job({ id: "j-wait", name: "Waiting job", lastRunAt: null, nextRunAt: iso(600_000) }),
        ],
      }),
    ];

    const board = deriveKanbanBoard(snapshots, { nowMs: NOW });

    const statusOf = (id: string) =>
      board.cards.find((c) => c.jobId === id)?.status;

    expect(statusOf("j-run")).toBe("running");
    expect(statusOf("j-ok")).toBe("completed");
    expect(statusOf("j-fail")).toBe("failed");
    expect(statusOf("j-wait")).toBe("queued");
  });

  it("puts a stale agent's jobs in the explicit unknown lane", () => {
    const snapshots = [
      snapshot({
        agentId: "charlie",
        collectedAt: iso(-(STALE_AFTER_MS + 60_000)),
        jobs: [job({ id: "j-1", running: true })],
      }),
    ];

    const board = deriveKanbanBoard(snapshots, { nowMs: NOW });
    const card = board.cards[0];

    expect(card.status).toBe("unknown");
    expect(card.stale).toBe(true);
    expect(card.unavailable).toBe(false);
    expect(board.lanes.find((l) => l.id === "unknown")?.cards).toHaveLength(1);
    expect(board.lanes.find((l) => l.id === "running")?.cards).toHaveLength(0);
  });

  it("puts an unreachable host's jobs in the explicit unknown lane", () => {
    const snapshots = [
      snapshot({
        agentId: "delta",
        collectedAt: iso(-10_000),
        health: "unreachable",
        jobs: [job({ id: "j-1", running: true })],
      }),
    ];

    const board = deriveKanbanBoard(snapshots, { nowMs: NOW });
    expect(board.cards[0].status).toBe("unknown");
    expect(board.cards[0].unavailable).toBe(true);
  });

  it("reports an agent with no observation at all as having no cards", () => {
    const board = deriveKanbanBoard([], {
      nowMs: NOW,
      knownAgents: [{ id: "delta", name: "Delta" }],
    });

    expect(board.cards).toHaveLength(0);
    const delta = board.agents.find((a) => a.agentId === "delta");
    expect(delta?.noObservation).toBe(true);
    expect(delta?.availability).toBe("unavailable");
  });

  it("leaves retired jobs off the board and says how many were left off", () => {
    const snapshots = [
      snapshot({
        agentId: "alpha",
        collectedAt: iso(-10_000),
        jobs: [
          job({ id: "j-live", name: "Live job" }),
          job({ id: "j-dead", name: "Retired job", enabled: false, status: "ok" }),
        ],
      }),
    ];

    const board = deriveKanbanBoard(snapshots, { nowMs: NOW });

    expect(board.cards.map((c) => c.jobId)).toEqual(["j-live"]);
    expect(board.notScheduledCount).toBe(1);
    expect(board.notScheduledNames).toContain("Retired job");
  });
});

describe("deriveKanbanBoard — card and run identity", () => {
  it("gives a card a stable id that survives a lane move", () => {
    const before = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );
    const after = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    const cardBefore = before.cards[0];
    const cardAfter = after.cards[0];

    expect(cardAfter.id).toBe(cardBefore.id);
    expect(cardAfter.id).toBe("alpha|j-1");
    expect(cardAfter.status).toBe("running");
  });

  it("keeps the same run id across refreshes of the same run", () => {
    const runOne = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );
    const runTwo = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(runTwo.cards[0].runId).toBe(runOne.cards[0].runId);
    expect(runTwo.cards[0].runId).toContain("alpha|j-1|");
  });

  it("gives a new run a new run id", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
        // A previous run finished and a new one started: lastRunAt advanced.
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-60_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.cards[0].runId).toContain("prev:2026");
    // The marker tracks the previous completion, which advanced with the run.
    expect(board.cards[0].runId).not.toBe("alpha|j-1|none");
  });

  it("does not duplicate a card when the same job appears twice in one observation", () => {
    const duplicated = job({ id: "j-1", name: "Job One" });
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [duplicated, { ...duplicated }],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.cards).toHaveLength(1);
    expect(board.cards[0].id).toBe("alpha|j-1");
  });

  it("does not duplicate transitions when the same change is observed twice", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    const ids = board.transitions.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("deriveKanbanBoard — transitions", () => {
  it("records a transition only where two consecutive observations disagree", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.transitions).toHaveLength(1);
    expect(board.transitions[0].from).toBe("completed");
    expect(board.transitions[0].to).toBe("running");
    expect(board.transitions[0].jobId).toBe("j-1");
  });

  it("records nothing when two consecutive observations agree", () => {
    const same = [job({ id: "j-1", lastRunAt: iso(-3_600_000) })];
    const board = deriveKanbanBoard(
      [
        snapshot({ agentId: "alpha", collectedAt: iso(-120_000), jobs: same }),
        snapshot({ agentId: "alpha", collectedAt: iso(-10_000), jobs: same }),
      ],
      { nowMs: NOW },
    );

    expect(board.transitions).toHaveLength(0);
  });

  it("records nothing for a job that only appears in the newest observation", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({ agentId: "alpha", collectedAt: iso(-120_000), jobs: [] }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-new" })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.transitions).toHaveLength(0);
  });

  it("uses a deterministic transition id", () => {
    const build = () =>
      deriveKanbanBoard(
        [
          snapshot({
            agentId: "alpha",
            collectedAt: iso(-120_000),
            jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
          }),
          snapshot({
            agentId: "alpha",
            collectedAt: iso(-10_000),
            jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
          }),
        ],
        { nowMs: NOW },
      );

    expect(build().transitions[0].id).toBe(build().transitions[0].id);
    expect(build().transitions[0].id).toContain("completed>running");
  });

  it("lists the newest transition first", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-180_000),
          jobs: [job({ id: "j-1", lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) })],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [job({ id: "j-1", running: false, lastRunAt: iso(-60_000) })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.transitions.length).toBeGreaterThanOrEqual(2);
    const times = board.transitions.map((t) => Date.parse(t.at));
    const sorted = [...times].sort((a, b) => b - a);
    expect(times).toEqual(sorted);
  });
});

describe("deriveKanbanBoard — bounded output", () => {
  it("caps the number of cards per lane", () => {
    const jobs = Array.from({ length: 12 }, (_, i) =>
      job({ id: `j-${i}`, name: `Job ${i}`, lastRunAt: iso(-60_000) }),
    );
    const board = deriveKanbanBoard(
      [snapshot({ agentId: "alpha", collectedAt: iso(-10_000), jobs })],
      { nowMs: NOW, maxCardsPerLane: 5 },
    );

    expect(board.lanes.find((l) => l.id === "completed")?.cards).toHaveLength(5);
    // The full card list is not silently truncated by the lane cap.
    expect(board.cards).toHaveLength(12);
  });

  it("caps the retained transition history", () => {
    const snapshots = [];
    for (let i = 0; i < 12; i++) {
      snapshots.push(
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-(20_000 * (12 - i))),
          jobs: [
            job({
              id: "j-1",
              running: i % 2 === 0,
              lastRunAt: iso(-3_600_000),
            }),
          ],
        }),
      );
    }

    const board = deriveKanbanBoard(snapshots, {
      nowMs: NOW,
      maxTransitions: 4,
    });

    expect(board.transitions).toHaveLength(4);
    expect(MAX_TRANSITIONS).toBeGreaterThan(0);
  });
});

describe("deriveKanbanBoard — shape", () => {
  it("always returns every lane, in board order", () => {
    const board = deriveKanbanBoard([], { nowMs: NOW });

    expect(board.lanes.map((l) => l.id)).toEqual(KANBAN_LANES.map((l) => l.id));
  });

  it("counts the cards each agent owns in the legend", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [
            job({ id: "j-1", running: true, lastRunAt: iso(-3_600_000) }),
            job({ id: "j-2", lastRunAt: iso(-60_000) }),
          ],
        }),
      ],
      { nowMs: NOW, knownAgents: [{ id: "alpha", name: "Alpha" }] },
    );

    const alpha = board.agents.find((a) => a.agentId === "alpha");
    expect(alpha?.cardCount).toBe(2);
    expect(alpha?.runningCount).toBe(1);
    expect(alpha?.noObservation).toBe(false);
  });

  it("reports the observation age so a stale card can say how old it is", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "charlie",
          collectedAt: iso(-600_000),
          jobs: [job({ id: "j-1" })],
        }),
      ],
      { nowMs: NOW },
    );

    expect(board.cards[0].observedAgeMs).toBe(600_000);
    expect(board.cards[0].observedAt).toBe(iso(-600_000));
  });
});
