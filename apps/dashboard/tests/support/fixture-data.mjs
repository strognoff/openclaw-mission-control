/**
 * Synthetic fixture data for the Mission Control dashboard tests.
 *
 * The shape is the REAL one — captured from the V2 API's stored snapshot
 * rows and agent records (see packages/shared/src/snapshot.ts and
 * packages/shared/src/types.ts) — but every value is synthetic. This
 * repository is public, so no real hostname, job name, agent name or
 * timestamp from a live fleet is committed here.
 *
 * The fixture deliberately reproduces the situation that made the dashboard
 * useless:
 *
 *   - "bravo", "charlie" and "delta" carry the legacy cached
 *     `currentStatus: "WAITING"` value that the old UI rendered verbatim,
 *     which is why every agent looked like "Waiting";
 *   - "bravo" has a *fresh* observation with nothing running, so it must
 *     render as Idle — "no running jobs" is not the same as "unknown";
 *   - "charlie" has an observation that is ten minutes old, so it must
 *     render as Stale with its age;
 *   - "delta" has no observation at all, so it must render as
 *     unavailable and must never say "Waiting" or "Idle";
 *   - "alpha" has three observations with a real difference between two
 *     consecutive ones (a job that started), so the activity feed has one
 *     genuinely observed row to show.
 */

/** Fixture admin key — matches the dashboard's test build. */
export const FIXTURE_ADMIN_KEY =
  process.env.MC_ADMIN_KEY || "00000000000000000000000000000000";

function iso(ms) {
  return new Date(ms).toISOString();
}

function job(overrides = {}) {
  return {
    id: "fixture-job-0000-0000-0000-000000000000",
    name: "Fixture Scheduled Job",
    enabled: true,
    status: "ok",
    running: false,
    lastRunAt: null,
    nextRunAt: null,
    lastDurationMs: null,
    activeDurationMs: null,
    errorReason: null,
    ...overrides,
  };
}

function gateway(overrides = {}) {
  return {
    status: "ready",
    lastSuccessAt: null,
    version: null,
    uptimeSeconds: 3600,
    ready: true,
    coreReady: true,
    failing: [],
    source: "readyz",
    eventLoopDelayP99Ms: 12.5,
    eventLoopDelayMaxMs: 18.2,
    cpuCoreRatio: 0.12,
    mainThreadCoreRatio: 0.08,
    workerCoreRatio: 0.04,
    hostCpuUtilization: 0.05,
    unitState: "active",
    recentCrashCount: 0,
    ...overrides,
  };
}

function resources(overrides = {}) {
  return {
    cpuPercent: null,
    load1: 0.5,
    load5: 0.4,
    load15: 0.3,
    ramUsedBytes: 2147483648,
    ramTotalBytes: 8589934592,
    diskUsedBytes: 53687091200,
    diskTotalBytes: 268435456000,
    ...overrides,
  };
}

function tokens(overrides = {}) {
  return { totalTokens: null, costUsd: null, source: "unavailable", ...overrides };
}

/**
 * A usage block, shaped like the real one (packages/shared/src/snapshot.ts).
 *
 * The fixture deliberately covers the three states the dashboard has to
 * tell apart:
 *
 *   alpha   — a complete, fully priced report
 *   bravo   — priced only in part, so the amount is a lower bound
 *   charlie — the cost could not be determined at all: the amount is null
 *             and the coverage is "unknown". It must render as an em dash,
 *             never as "$0.00"
 *   delta   — no observation at all, so no usage block exists
 */
function usage({
  asOf,
  dayTotal,
  monthTotal,
  dayCost,
  monthCost,
  coverage = "complete",
  monthCoverage = coverage,
  dayCostAmount = dayCost,
  monthCostAmount = monthCost,
  agentDatabases = 1,
} = {}) {
  const window = (period, total, cost, costCoverage, costAmount) => ({
    period,
    startAt: period === "day"
      ? "2026-12-29T00:00:00.000Z"
      : "2026-12-01T00:00:00.000Z",
    endAt: period === "day"
      ? "2026-12-30T00:00:00.000Z"
      : "2027-01-01T00:00:00.000Z",
    tokens: {
      input: Math.round(total * 0.25),
      output: Math.round(total * 0.1),
      cacheRead: Math.round(total * 0.6),
      cacheWrite: Math.round(total * 0.05),
      total,
    },
    cost: {
      amount: costAmount,
      currency: "USD",
      basis: "runtime-estimated",
      coverage: costCoverage,
      missingCostEntries: costCoverage === "partial" ? 3 : 0,
      cacheUnmeasuredInputTokens: 0,
    },
    calls: 12,
  });

  return {
    source: "session-usage",
    asOf,
    timezone: "UTC",
    day: window("day", dayTotal, dayCost, coverage, dayCostAmount),
    month: window("month", monthTotal, monthCost, monthCoverage, monthCostAmount),
    models: [
      {
        provider: "openai",
        model: "gpt-fixture",
        tokens: {
          input: Math.round(dayTotal * 0.25),
          output: Math.round(dayTotal * 0.1),
          cacheRead: Math.round(dayTotal * 0.6),
          cacheWrite: Math.round(dayTotal * 0.05),
          total: dayTotal,
        },
        cost: {
          amount: dayCostAmount,
          currency: "USD",
          basis: "runtime-estimated",
          coverage,
          missingCostEntries: coverage === "partial" ? 3 : 0,
          cacheUnmeasuredInputTokens: 0,
        },
        calls: 12,
      },
    ],
    truncated: false,
    agentDatabases,
    untimedRows: 0,
  };
}

/**
 * Build the whole fixture, relative to `nowMs`.
 *
 * @param {number} [nowMs] wall clock the fixture is anchored to
 */
export function buildFixtureData(nowMs = Date.now()) {
  const t = (offset) => iso(nowMs + offset);

  const alphaJobs = (running, activeDurationMs) => [
    job({
      id: "fixture-alpha-job",
      name: "Fixture Alpha Job",
      enabled: true,
      status: "ok",
      running,
      lastRunAt: t(-3_600_000),
      nextRunAt: t(600_000),
      lastDurationMs: 42_000,
      activeDurationMs,
    }),
    job({
      id: "fixture-alpha-idle-job",
      name: "Fixture Alpha Idle Job",
      enabled: true,
      status: "error",
      running: false,
      lastRunAt: t(-7_200_000),
      nextRunAt: t(3_600_000),
      lastDurationMs: 1_200,
      activeDurationMs: null,
      errorReason: "fixture failure label",
    }),
    // Enabled, with a known next run, but no outcome recorded yet. The
    // board may call it Scheduled — it may NOT call it Completed, and it
    // may not call it Blocked.
    job({
      id: "fixture-alpha-waiting-job",
      name: "Fixture Alpha Waiting Job",
      enabled: true,
      status: "unknown",
      running: false,
      lastRunAt: null,
      nextRunAt: t(900_000),
      lastDurationMs: null,
      activeDurationMs: null,
      errorReason: null,
    }),
    // The last run was skipped. That is neither a success nor a failure:
    // the board must not show it as Completed, and must not show it as
    // Blocked either.
    job({
      id: "fixture-alpha-skipped-job",
      name: "Fixture Alpha Skipped Job",
      enabled: true,
      status: "skipped",
      running: false,
      lastRunAt: t(-600_000),
      nextRunAt: t(1_200_000),
      lastDurationMs: null,
      activeDurationMs: null,
      errorReason: "skipped",
    }),
  ];

  const snapshots = [
    // alpha — three observations, the middle one shows a job starting.
    {
      id: "snapshot-alpha-1",
      agentId: "alpha",
      collectedAt: t(-180_000),
      health: "ok",
      origin: "local",
      status: "IDLE",
      name: "Alpha",
      hostname: "fixture-host-alpha",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: alphaJobs(false, null),
      gateway: gateway({ lastSuccessAt: t(-180_000) }),
      resources: resources(),
      tokens: tokens({
        totalTokens: 310931104,
        costUsd: 15.18203822,
        source: "reported",
        usage: usage({
          asOf: t(-30_000),
          dayTotal: 310931104,
          monthTotal: 1840468890,
          dayCost: 15.18203822,
          monthCost: 67.6431,
        }),
      }),
      logs: [],
      errorReason: null,
    },
    {
      id: "snapshot-alpha-2",
      agentId: "alpha",
      collectedAt: t(-120_000),
      health: "ok",
      origin: "local",
      status: "WORKING",
      name: "Alpha",
      hostname: "fixture-host-alpha",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: alphaJobs(true, 45_000),
      gateway: gateway({ lastSuccessAt: t(-120_000) }),
      resources: resources(),
      tokens: tokens({
        totalTokens: 122018213,
        costUsd: 5.52737526,
        source: "reported",
        usage: usage({
          asOf: t(-120_000),
          dayTotal: 122018213,
          monthTotal: 122018213,
          dayCost: 5.52737526,
          monthCost: 5.52737526,
          coverage: "partial",
          monthCoverage: "partial",
        }),
      }),
      logs: [],
      errorReason: null,
    },
    {
      id: "snapshot-alpha-3",
      agentId: "alpha",
      collectedAt: t(-30_000),
      health: "ok",
      origin: "local",
      status: "WORKING",
      name: "Alpha",
      hostname: "fixture-host-alpha",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: alphaJobs(true, 90_000),
      gateway: gateway({ lastSuccessAt: t(-30_000) }),
      resources: resources(),
      tokens: tokens({
        totalTokens: 310931104,
        costUsd: 15.18203822,
        source: "reported",
        usage: usage({
          asOf: t(-30_000),
          dayTotal: 310931104,
          monthTotal: 1840468890,
          dayCost: 15.18203822,
          monthCost: 67.6431,
        }),
      }),
      logs: [],
      errorReason: null,
    },
    // bravo — fresh observation, nothing running: "Idle", not "Waiting".
    {
      id: "snapshot-bravo-1",
      agentId: "bravo",
      collectedAt: t(-10_000),
      health: "ok",
      origin: "remote",
      status: "IDLE",
      name: "Bravo",
      hostname: "fixture-host-bravo",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: [
        job({
          id: "fixture-bravo-job",
          name: "Fixture Bravo Job",
          enabled: true,
          status: "ok",
          running: false,
          lastRunAt: t(-3_600_000),
          nextRunAt: t(1_800_000),
          lastDurationMs: 12_000,
          activeDurationMs: null,
        }),
      ],
      gateway: gateway({ lastSuccessAt: t(-10_000) }),
      resources: resources(),
      tokens: tokens({
        totalTokens: 84000000,
        costUsd: 3.25,
        source: "reported",
        usage: usage({
          asOf: t(-10_000),
          dayTotal: 84000000,
          monthTotal: 402000000,
          dayCost: 3.25,
          monthCost: 14.5,
          coverage: "partial",
          monthCoverage: "partial",
        }),
      }),
      logs: [],
      errorReason: null,
    },
    // charlie — observation is ten minutes old: "Stale" with its age.
    {
      id: "snapshot-charlie-1",
      agentId: "charlie",
      collectedAt: t(-600_000),
      health: "ok",
      origin: "remote",
      status: "IDLE",
      name: "Charlie",
      hostname: "fixture-host-charlie",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: [
        job({
          id: "fixture-charlie-job",
          name: "Fixture Charlie Job",
          enabled: true,
          status: "ok",
          running: false,
          lastRunAt: t(-7_200_000),
          nextRunAt: t(600_000),
          lastDurationMs: 3_000,
          activeDurationMs: null,
        }),
      ],
      gateway: gateway({ lastSuccessAt: t(-600_000) }),
      resources: resources(),
      tokens: tokens({
        totalTokens: 45000000,
        costUsd: null,
        source: "reported",
        usage: usage({
          asOf: t(-600_000),
          dayTotal: 45000000,
          monthTotal: 210000000,
          dayCost: 0,
          monthCost: 0,
          coverage: "unknown",
          monthCoverage: "unknown",
          dayCostAmount: null,
          monthCostAmount: null,
        }),
      }),
      logs: [],
      errorReason: null,
    },
    // delta — deliberately absent: no observation at all.
  ];

  const agent = (id, name, hostname, currentStatus) => ({
    id,
    name,
    hostname,
    platform: "linux/x64",
    openclawVersion: "2026.12.21",
    currentStatus,
    currentTask: null,
    currentActivity: null,
    currentTool: null,
    provider: null,
    model: null,
    lastHeartbeat: t(-15_000),
    lastSeen: t(-15_000),
    createdAt: t(-86_400_000),
    updatedAt: t(-15_000),
  });

  const agents = [
    agent("alpha", "Alpha", "fixture-host-alpha", "WORKING"),
    agent("bravo", "Bravo", "fixture-host-bravo", "WAITING"),
    agent("charlie", "Charlie", "fixture-host-charlie", "WAITING"),
    agent("delta", "Delta", "fixture-host-delta", "WAITING"),
  ];

  const events = [
    {
      id: "fixture-event-1",
      agentId: "alpha",
      runId: "fixture-run-1",
      type: "run_completed",
      status: "COMPLETE",
      activity: "fixture run completed",
      tool: null,
      timestamp: t(-45_000),
      metadata: null,
    },
    {
      id: "fixture-event-2",
      agentId: "bravo",
      runId: null,
      type: "heartbeat",
      status: null,
      activity: null,
      tool: null,
      timestamp: t(-20_000),
      metadata: null,
    },
  ];

  const runs = [
    {
      id: "fixture-run-1",
      agentId: "alpha",
      sessionId: null,
      task: "fixture task",
      status: "COMPLETE",
      provider: null,
      model: null,
      startedAt: t(-120_000),
      completedAt: t(-45_000),
      durationMs: 75_000,
      toolCallCount: 3,
      errorSummary: null,
    },
  ];

  // Synthetic explicit Orion receipt observations, independent of cron jobs.
  for (const [agentId,id,outcome,label] of [
    ["alpha","aaaabbbbccccdddd","started","Mission Control · review"],
    ["alpha","bbbbaaaaddddcccc","succeeded","Mission Control · Fix Jarvis ad hoc compatibility"],
    ["bravo","1111222233334444","timed_out","LinkedIn · delivery"],
    ["charlie","eeeeffffaaaabbbb","succeeded","Finance · audit"],
  ]) {
    const latest=snapshots.filter(x=>x.agentId===agentId).sort((a,b)=>b.collectedAt.localeCompare(a.collectedAt))[0];
    if (!latest) continue;
    const readAtMs=Date.parse(latest.collectedAt);
    latest.adhocRuns??={source:"agent-run-receipts",readAtMs,windowHours:24,truncated:false,runs:[]};
    latest.adhocRuns.runs.push({id,label,outcome,state:outcome==="started"?"running":outcome==="succeeded"?"completed":"blocked",
       startedAtMs:readAtMs-1000,endedAtMs:outcome==="started"?null:readAtMs-500});
  }
  return { agents, snapshots, events, runs };
}

/**
 * A deliberately bulky fixture: a fleet-sized board.
 *
 * It reproduces the situation a board has to survive when a fleet is bigger
 * than the per-lane cap:
 *
 *   alpha — 61 completed jobs. Every one of them has to be rendered, and
 *           the lane's count has to read 61 rather than the number of
 *           cards that happened to fit;
 *   bravo — 105 scheduled jobs, which is over the per-lane cap, so the
 *           lane has to say how many of them it is showing and offer to
 *           show the rest.
 *
 * Every name, host and timestamp here is synthetic.
 */
export function buildVolumeFixtureData(nowMs = Date.now()) {
  const t = (offset) => iso(nowMs + offset);

  const completedJobs = Array.from({ length: 61 }, (_, i) =>
    job({
      id: `fixture-volume-completed-${i}`,
      name: `Fixture Volume Completed ${i}`,
      enabled: true,
      status: "ok",
      running: false,
      lastRunAt: t(-3_600_000 - i * 1_000),
      nextRunAt: t(600_000 + i * 1_000),
      lastDurationMs: 12_000,
      activeDurationMs: null,
    }),
  );

  const scheduledJobs = Array.from({ length: 105 }, (_, i) =>
    job({
      id: `fixture-volume-scheduled-${i}`,
      name: `Fixture Volume Scheduled ${i}`,
      enabled: true,
      // No outcome recorded: these jobs are waiting, not finished.
      status: "unknown",
      running: false,
      lastRunAt: null,
      nextRunAt: t(600_000 + i * 1_000),
      lastDurationMs: null,
      activeDurationMs: null,
    }),
  );

  const agent = (id, name, hostname, currentStatus) => ({
    id,
    name,
    hostname,
    platform: "linux/x64",
    openclawVersion: "2026.12.21",
    currentStatus,
    currentTask: null,
    currentActivity: null,
    currentTool: null,
    provider: null,
    model: null,
    lastHeartbeat: t(-15_000),
    lastSeen: t(-15_000),
    createdAt: t(-86_400_000),
    updatedAt: t(-15_000),
  });

  const agents = [
    agent("alpha", "Alpha", "fixture-host-alpha", "WORKING"),
    agent("bravo", "Bravo", "fixture-host-bravo", "WAITING"),
  ];

  const snapshots = [
    {
      id: "snapshot-volume-alpha-1",
      agentId: "alpha",
      collectedAt: t(-10_000),
      health: "ok",
      origin: "local",
      status: "IDLE",
      name: "Alpha",
      hostname: "fixture-host-alpha",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: completedJobs,
      gateway: gateway({ lastSuccessAt: t(-10_000) }),
      resources: resources(),
      tokens: tokens(),
      logs: [],
      errorReason: null,
    },
    {
      id: "snapshot-volume-bravo-1",
      agentId: "bravo",
      collectedAt: t(-10_000),
      health: "ok",
      origin: "remote",
      status: "IDLE",
      name: "Bravo",
      hostname: "fixture-host-bravo",
      platform: "linux/x64",
      openclawVersion: "2026.12.21",
      task: null,
      activity: null,
      tool: null,
      jobs: scheduledJobs,
      gateway: gateway({ lastSuccessAt: t(-10_000) }),
      resources: resources(),
      tokens: tokens(),
      logs: [],
      errorReason: null,
    },
  ];

  return { agents, snapshots, events: [], runs: [] };
}
