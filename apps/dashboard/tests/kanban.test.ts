/**
 * Tests for the live Kanban derivation.
 *
 * The board answers "what is every bot's work doing right now?". The rules
 * it has to obey, and what these tests lock down:
 *
 *   - a status is only claimed when the stored evidence supports it
 *     (running / failed / completed / scheduled), and a stale or
 *     unavailable observation produces an explicit "unknown", never a
 *     guess;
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
  laneCards,
  MAX_CARDS_PER_LANE,
  MAX_CARDS_PER_LANE_EXPANDED,
  MAX_TRANSITIONS,
} from "@/lib/kanban";
import { STALE_AFTER_MS } from "@/lib/live-state";
import { londonLabelWithAbbreviation } from "@/lib/london-time";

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
    // An unclassifiable label on the failure channel is treated as a
    // failure rather than quietly dropped.
    expect(
      deriveJobStatus(
        job({ status: "ok", errorReason: "boom" }),
        "fresh",
      ),
    ).toBe("failed");
    // But a neutral label is not a failure.
    expect(
      deriveJobStatus(
        job({ status: "skipped", errorReason: "skipped" }),
        "fresh",
      ),
    ).not.toBe("failed");
  });

  it("claims Completed only when a success status and a completion time are both present", () => {
    expect(
      deriveJobStatus(job({ status: "ok", lastRunAt: iso(-60_000) }), "fresh"),
    ).toBe("completed");
    // A completion time on its own proves nothing: the same field also
    // carries the time of a run that was skipped, cancelled or unknown.
    for (const status of [null, "unknown", "skipped", "cancelled"]) {
      expect(
        deriveJobStatus(job({ status, lastRunAt: iso(-60_000) }), "fresh"),
      ).not.toBe("completed");
    }
    // A success status with no completion time proves nothing either.
    expect(
      deriveJobStatus(job({ status: "ok", lastRunAt: null }), "fresh"),
    ).not.toBe("completed");
    // Disabled and never run: nothing can be claimed.
    expect(
      deriveJobStatus(
        job({ status: "ok", lastRunAt: null, enabled: false }),
        "fresh",
      ),
    ).toBe("unknown");
  });

  it("claims Scheduled only with a known next run or an explicit queued status", () => {
    // Enabled with a concrete next-run time.
    expect(
      deriveJobStatus(
        job({ enabled: true, status: "unknown", nextRunAt: iso(600_000) }),
        "fresh",
      ),
    ).toBe("scheduled");
    // Enabled with an explicit queued status and no next-run time.
    expect(
      deriveJobStatus(
        job({ enabled: true, status: "queued", nextRunAt: null }),
        "fresh",
      ),
    ).toBe("scheduled");
    // Enabled alone is not proof of a schedule: "not retired" is all it
    // says. Without a next-run time or a queued status, nothing is known.
    expect(
      deriveJobStatus(
        job({ enabled: true, status: "unknown", nextRunAt: null }),
        "fresh",
      ),
    ).toBe("unknown");
    expect(
      deriveJobStatus(
        job({ enabled: true, status: "ok", lastRunAt: null, nextRunAt: null }),
        "fresh",
      ),
    ).toBe("unknown");
    // Disabled: a known next run cannot make a retired job scheduled.
    expect(
      deriveJobStatus(
        job({ enabled: false, status: "unknown", nextRunAt: iso(600_000) }),
        "fresh",
      ),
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

describe("deriveJobStatus — evidence regressions", () => {
  it("does not claim Completed from a completion time alone", () => {
    // The review's named regression: a null status with a last-run time
    // must not become a completed card.
    expect(
      deriveJobStatus(job({ status: null, lastRunAt: iso(-60_000) }), "fresh"),
    ).not.toBe("completed");
  });

  it("does not claim Scheduled from 'enabled' alone", () => {
    expect(
      deriveJobStatus(job({ enabled: true, nextRunAt: null }), "fresh"),
    ).not.toBe("scheduled");
  });

  it("never claims a skipped or cancelled run as completed or blocked", () => {
    for (const status of ["skipped", "cancelled"]) {
      const derived = deriveJobStatus(
        job({ status, errorReason: status, lastRunAt: iso(-60_000) }),
        "fresh",
      );
      expect(derived).not.toBe("completed");
      expect(derived).not.toBe("failed");
    }
  });

  it("claims Completed and Blocked for explicit real outcomes", () => {
    expect(
      deriveJobStatus(job({ status: "ok", lastRunAt: iso(-60_000) }), "fresh"),
    ).toBe("completed");
    expect(
      deriveJobStatus(
        job({ status: "error", lastRunAt: iso(-60_000) }),
        "fresh",
      ),
    ).toBe("failed");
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
    expect(statusOf("j-wait")).toBe("scheduled");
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

describe("deriveKanbanBoard — evidence regressions", () => {
  it("does not fabricate a completion time when the run stops without one", () => {
    // The run was in flight and then stopped — but the collector recorded
    // no completion time for it. The card must not borrow the snapshot
    // time as the moment the run completed.
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [
            job({
              id: "j-1",
              running: true,
              status: "ok",
              lastRunAt: iso(-3_600_000),
            }),
          ],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [
            job({ id: "j-1", running: false, status: "ok", lastRunAt: null }),
          ],
        }),
      ],
      { nowMs: NOW },
    );

    const card = board.cards[0];
    expect(card.status).toBe("unknown");
    expect(card.completedAt).toBeNull();
    expect(card.completedAt).not.toBe(card.observedAt);
  });

  it("reports an active job that lost its evidence as unknown, not completed", () => {
    // The job was running, and then the record says nothing at all.
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [
            job({
              id: "j-1",
              running: true,
              status: "ok",
              lastRunAt: iso(-3_600_000),
            }),
          ],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [
            job({
              id: "j-1",
              running: false,
              status: null,
              lastRunAt: null,
              nextRunAt: null,
            }),
          ],
        }),
      ],
      { nowMs: NOW },
    );

    const card = board.cards[0];
    expect(card.status).toBe("unknown");
    expect(card.completedAt).toBeNull();
  });

  it("attributes a completion time only when it advanced past the run in flight", () => {
    const board = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [
            job({
              id: "j-1",
              running: true,
              status: "ok",
              lastRunAt: iso(-3_600_000),
            }),
          ],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [
            job({
              id: "j-1",
              running: false,
              status: "ok",
              lastRunAt: iso(-30_000),
            }),
          ],
        }),
      ],
      { nowMs: NOW },
    );

    const card = board.cards[0];
    expect(card.status).toBe("completed");
    expect(card.completedAt).toBe(iso(-30_000));
  });

  it("keeps a run id stable when older observations leave the sliding window", () => {
    // The client keeps a bounded number of observations. Dropping the
    // oldest ones must not change which run the card refers to.
    const RUN_START = iso(-150_000);
    const inFlightAt = (collectedAt: string) =>
      job({
        id: "j-1",
        running: true,
        status: "ok",
        lastRunAt: iso(-3_600_000),
        activeDurationMs: Date.parse(collectedAt) - Date.parse(RUN_START),
      });

    const full = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-120_000),
          jobs: [inFlightAt(iso(-120_000))],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [inFlightAt(iso(-60_000))],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [inFlightAt(iso(-10_000))],
        }),
      ],
      { nowMs: NOW },
    );
    const trimmed = deriveKanbanBoard(
      [
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-60_000),
          jobs: [inFlightAt(iso(-60_000))],
        }),
        snapshot({
          agentId: "alpha",
          collectedAt: iso(-10_000),
          jobs: [inFlightAt(iso(-10_000))],
        }),
      ],
      { nowMs: NOW },
    );

    expect(full.cards[0].runId).toContain("|run:");
    expect(trimmed.cards[0].runId).toBe(full.cards[0].runId);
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
    // The lane's own count is the truth, not the capped render size.
    expect(board.lanes.find((l) => l.id === "completed")?.totalCount).toBe(12);
    expect(board.lanes.find((l) => l.id === "completed")?.truncated).toBe(true);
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

describe("deriveKanbanBoard — lane volume and truthful counts", () => {
  /** `count` jobs whose last run succeeded. */
  function completedJobs(count: number) {
    return Array.from({ length: count }, (_, i) =>
      job({
        id: `j-${i}`,
        name: `Job ${i}`,
        status: "ok",
        lastRunAt: iso(-60_000),
      }),
    );
  }

  function boardWith(jobs: JobSummary[], maxCardsPerLane?: number) {
    return deriveKanbanBoard(
      [snapshot({ agentId: "alpha", collectedAt: iso(-10_000), jobs })],
      { nowMs: NOW, ...(maxCardsPerLane === undefined ? {} : { maxCardsPerLane }) },
    );
  }

  it("renders every job of a lane with more than sixty cards", () => {
    const board = boardWith(completedJobs(61));
    const lane = board.lanes.find((l) => l.id === "completed");

    // All of them are on the board and none of them is hidden.
    expect(lane?.totalCount).toBe(61);
    expect(lane?.cards).toHaveLength(61);
    expect(lane?.truncated).toBe(false);
    expect(board.cards).toHaveLength(61);
  });

  it("keeps the default lane cap high enough for a whole fleet", () => {
    expect(MAX_CARDS_PER_LANE).toBeGreaterThanOrEqual(100);
  });

  it("counts the lane truthfully even when the cap hides cards", () => {
    const board = boardWith(completedJobs(150), 3);
    const lane = board.lanes.find((l) => l.id === "completed");

    // The count is the truth about the lane, not the capped render size.
    expect(lane?.totalCount).toBe(150);
    expect(lane?.cards).toHaveLength(3);
    expect(lane?.truncated).toBe(true);
  });

  it("caps a lane at the default limit and says that it is capped", () => {
    const board = boardWith(completedJobs(150));
    const lane = board.lanes.find((l) => l.id === "completed");

    expect(lane?.totalCount).toBe(150);
    expect(lane?.cards).toHaveLength(MAX_CARDS_PER_LANE);
    expect(lane?.truncated).toBe(true);
  });

  it("expands a lane from the cards it already holds", () => {
    const board = boardWith(completedJobs(150));

    const collapsed = laneCards(board, "completed", false);
    const expanded = laneCards(board, "completed", true);

    expect(collapsed).toHaveLength(MAX_CARDS_PER_LANE);
    expect(expanded).toHaveLength(150);

    // The expansion is a view of cards already in memory: nothing is added
    // to the board and nothing is fetched.
    expect(expanded).toHaveLength(board.cards.length);
    const expandedIds = new Set(expanded.map((c) => c.id));
    expect(expandedIds.size).toBe(150);
    for (const card of collapsed) {
      expect(expandedIds.has(card.id)).toBe(true);
    }
  });

  it("keeps the expanded view finite", () => {
    const board = boardWith(completedJobs(600));
    const lane = board.lanes.find((l) => l.id === "completed");

    expect(lane?.totalCount).toBe(600);
    expect(lane?.cards).toHaveLength(MAX_CARDS_PER_LANE);
    // Even expanded, the lane stays bounded.
    expect(laneCards(board, "completed", true)).toHaveLength(
      MAX_CARDS_PER_LANE_EXPANDED,
    );
  });

  it("counts every card in exactly one lane", () => {
    const board = boardWith([
      ...completedJobs(61),
      job({
        id: "s-1",
        name: "Waiting Job",
        status: "unknown",
        lastRunAt: null,
        nextRunAt: iso(600_000),
      }),
    ]);

    const total = board.lanes.reduce((sum, lane) => sum + lane.totalCount, 0);
    expect(total).toBe(board.cards.length);
    expect(board.lanes.find((l) => l.id === "completed")?.totalCount).toBe(61);
    expect(board.lanes.find((l) => l.id === "scheduled")?.totalCount).toBe(1);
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

describe("scheduled executions", () => {
  it("shows future occurrences independently of successful, failed and running outcomes without double-counting jobs", () => {
    const board = deriveKanbanBoard([snapshot({ agentId: "a", collectedAt: iso(-10_000), jobs: [
      job({ id: "ok", status: "ok", lastRunAt: iso(-60_000), nextRunAt: iso(300_000) }),
      job({ id: "failed", status: "error", lastRunAt: iso(-120_000), nextRunAt: iso(100_000) }),
      job({ id: "run", running: true, activeDurationMs: 30_000, lastRunAt: iso(-120_000), nextRunAt: iso(200_000) }),
      job({ id: "ok", status: "ok", nextRunAt: iso(400_000) }),
    ] })], { nowMs: NOW });
    expect(board.uniqueJobCount).toBe(3);
    expect(board.cards).toHaveLength(3);
    expect(board.scheduledExecutions.map(x => x.jobId)).toEqual(["failed","run","ok"]);
    expect(board.nextPerAgent.map(x => x.jobId)).toEqual(["failed"]);
    expect(board.lanes.find(l=>l.id==="completed")?.totalCount).toBe(1);
    expect(board.lanes.find(l=>l.id==="failed")?.totalCount).toBe(1);
    expect(board.lanes.find(l=>l.id==="running")?.totalCount).toBe(1);
    expect(board.lanes.find(l=>l.id==="scheduled")?.totalCount).toBe(1);
    const shown=board.lanes.flatMap(l=>l.cards);
    expect(new Set(shown.map(c=>c.runId)).size).toBe(shown.length);
    expect(laneCards(board,"scheduled",true).map(c=>c.jobId)).toEqual(["failed"]);
  });
  it("rejects missing, timezone-less, overdue, stale, disabled and non-advanced times", () => {
    const board=deriveKanbanBoard([
      snapshot({agentId:"a",collectedAt:iso(-10_000),jobs:[
        job({id:"missing",status:"queued"}),
        job({id:"local",nextRunAt:"2026-12-30T00:05:00"}),
        job({id:"bad-date",nextRunAt:"2027-02-30T09:00:00Z"}),
        job({id:"overdue",nextRunAt:iso(0)}),
        job({id:"old",lastRunAt:iso(100_000),nextRunAt:iso(100_000)}),
        job({id:"running-old",running:true,activeDurationMs:2_000,nextRunAt:iso(-12_000)}),
        job({id:"running-unknown",running:true,nextRunAt:iso(30_000)}),
        job({id:"disabled",enabled:false,status:"error",nextRunAt:iso(30_000)}),
      ]}),
      snapshot({agentId:"b",collectedAt:iso(-STALE_AFTER_MS-1000),jobs:[job({id:"stale",nextRunAt:iso(30_000)})]}),
      snapshot({agentId:"c",collectedAt:iso(-10_000),health:"unreachable",jobs:[job({id:"unavailable",nextRunAt:iso(30_000)})]}),
    ],{nowMs:NOW});
    expect(board.scheduledExecutions).toHaveLength(0);
    const reasons=Object.fromEntries(board.cards.map(c=>[c.jobId,c.scheduleReason]));
    expect(reasons).toMatchObject({missing:"unknown",local:"unknown","bad-date":"unknown",overdue:"overdue",old:"stale-next-run","running-old":"stale-next-run","running-unknown":"unknown",disabled:"disabled",stale:"stale-observation",unavailable:"unavailable"});
    expect(board.cards.find(c=>c.jobId==="missing")?.status).toBe("unknown");
  });
  it("orders next per agent globally and expires an occurrence without inventing a transition", () => {
    const snapshots=[
      snapshot({agentId:"a",collectedAt:iso(-10_000),jobs:[job({id:"a1",nextRunAt:iso(10_000)}),job({id:"a2",nextRunAt:iso(30_000)})]}),
      snapshot({agentId:"b",collectedAt:iso(-10_000),jobs:[job({id:"b1",nextRunAt:iso(5_000)})]}),
    ];
    const board=deriveKanbanBoard(snapshots,{nowMs:NOW});
    expect(board.nextPerAgent.map(x=>x.jobId)).toEqual(["b1","a1"]);
    const after=deriveKanbanBoard(snapshots,{nowMs:NOW+10_000});
    expect(after.nextPerAgent.map(x=>x.jobId)).toEqual(["a2"]);
    expect(after.transitions).toEqual(board.transitions);
    expect(after.noFutureRunJobs.map(x=>x.reason)).toEqual(["overdue","overdue"]);
  });
  it("formats UK's absolute date and GMT/BST using real DST rules", () => {
    expect(londonLabelWithAbbreviation("2026-12-30T09:13:00Z")).toBe("09:13 GMT (Europe/London) · 30 Dec 2026");
    expect(londonLabelWithAbbreviation("2026-07-01T09:13:00Z")).toBe("10:13 BST (Europe/London) · 01 Jul 2026");
    expect(londonLabelWithAbbreviation("2026-07-01T23:30:00Z")).toBe("00:30 BST (Europe/London) · 02 Jul 2026");
  });
});

describe("Scheduled lane next-only", () => {
  it("shows at most four bots' earliest job, never expands every occurrence", () => {
    const snapshots = ["a","b","c","d"].map((agentId,i) => snapshot({
      agentId, collectedAt: iso(-1000),
      jobs: Array.from({length:20},(_,j)=>job({
        id:`${agentId}-${j}`, status:"ok", lastRunAt:iso(-100_000),
        nextRunAt:iso(60_000+j*60_000+i*1000),
      })),
    }));
    const board=deriveKanbanBoard(snapshots,{nowMs:NOW,maxCardsPerLane:1});
    const lane=board.lanes.find(l=>l.id==="scheduled")!;
    expect(board.uniqueJobCount).toBe(80);
    expect(board.scheduledExecutions).toHaveLength(80);
    expect(lane.totalCount).toBe(4);
    expect(lane.truncated).toBe(false);
    expect(lane.cards.map(c=>c.jobId)).toEqual(["a-0","b-0","c-0","d-0"]);
    expect(laneCards(board,"scheduled",true)).toEqual(lane.cards);
    expect(board.lanes.find(l=>l.id==="completed")?.totalCount).toBe(80);
  });
  it("keeps the lane capped at four even if additional bots report",()=>{
    const snapshots=["a","b","c","d","e"].map((agentId,i)=>snapshot({agentId,collectedAt:iso(-1000),jobs:[job({id:agentId,nextRunAt:iso(60_000+i*1000)})]}));
    const board=deriveKanbanBoard(snapshots,{nowMs:NOW});
    expect(board.nextPerAgent).toHaveLength(5);
    expect(board.lanes.find(l=>l.id==="scheduled")?.cards.map(c=>c.agentId)).toEqual(["a","b","c","d"]);
  });
});
