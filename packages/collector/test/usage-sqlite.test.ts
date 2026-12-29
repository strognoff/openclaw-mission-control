import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseUsageEnvelope,
  readUsage,
  usageHelperArgs,
  normaliseUsage,
  defaultUsageScriptPath,
  USAGE_MAX_MODELS,
  USAGE_MAX_BYTES,
} from "../src/sources/usage-sqlite.js";

/**
 * Tests for the bounded token/cost reader.
 *
 * The rules these lock down:
 *
 *   - the helper only ever selects aggregate columns: a session id, a
 *     transcript, a prompt or a tool payload can never be read, because
 *     the query itself does not name those columns (proved with a SQLite
 *     authorizer that denies them);
 *   - an unknown figure stays unknown: a null cost is never coerced to
 *     zero, and a host with no usage store reports no usage at all;
 *   - the day and month windows are half-open and aligned to UTC;
 *   - untimestamped usage rows are excluded from both windows and counted
 *     separately rather than folded into a total;
 *   - the cost basis is always "runtime-estimated" and the currency is
 *     always USD, because that is what the source is;
 *   - a broken, oversized or unusable envelope is a failure, never a
 *     crash and never a silently repaired number.
 */

const NOW = Date.parse("2026-12-29T12:00:00.000Z");

/**
 * A fixture agent store with the real column layout of
 * `session_usage_quarters` and `session_usage_models`, plus decoy text
 * columns and a decoy table that nothing may read.
 *
 * The fixture computes its own window boundaries from the injected clock,
 * exactly the way the helper does, so the rows land where the test means
 * them to land.
 */
const FIXTURE_PY = `
import datetime
import sqlite3
import sys

db = sys.argv[1]
state_db = sys.argv[2]
now_ms = int(sys.argv[3])

now = datetime.datetime.fromtimestamp(now_ms / 1000.0, datetime.timezone.utc)
day_start = int(
    now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000
)
month_start = int(
    now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000
)

con = sqlite3.connect(db)
con.execute("""CREATE TABLE session_usage_quarters (
  source_id INTEGER, quarter_time INTEGER, input REAL, output REAL,
  cache_read REAL, cache_write REAL, total_tokens REAL, total_cost REAL,
  input_cost REAL, output_cost REAL, cache_read_cost REAL,
  cache_write_cost REAL, missing_cost_entries INTEGER,
  cache_unmeasured_input REAL, messages_total INTEGER,
  messages_user INTEGER, messages_assistant INTEGER,
  session_body TEXT)""")

con.execute("""CREATE TABLE session_usage_models (
  source_id INTEGER, quarter_time INTEGER, provider TEXT, model TEXT,
  calls INTEGER, input REAL, output REAL, cache_read REAL,
  cache_write REAL, total_tokens REAL, total_cost REAL,
  missing_cost_entries INTEGER, cache_unmeasured_input REAL,
  session_body TEXT)""")

con.execute("CREATE TABLE session_transcripts (id INTEGER, body TEXT)")
con.execute("INSERT INTO session_transcripts (id, body) VALUES (1, 'TRANSCRIPT_SECRET')")

rows = [
  # today, priced
  (1, day_start + 1000, 100.0, 50.0, 200.0, 10.0, 360.0, 1.25, 0, 0, 5, 3, 2),
  # today, priced
  (2, day_start + 2000, 20.0, 10.0, 30.0, 0.0, 60.0, 0.25, 0, 0, 2, 1, 1),
  # earlier this month, priced
  (3, month_start + 1000, 5.0, 1.0, 0.0, 0.0, 6.0, 0.05, 0, 0, 1, 1, 0),
  # last month: outside both windows
  (4, month_start - 1000, 999.0, 999.0, 0.0, 0.0, 1998.0, 9.99, 0, 0, 9, 9, 9),
  # untimestamped: excluded from both windows, counted separately
  (5, -1, 7.0, 7.0, 0.0, 0.0, 14.0, 0.07, 0, 0, 1, 1, 1),
]
con.executemany(
    "INSERT INTO session_usage_quarters (source_id, quarter_time, input, output,"
    " cache_read, cache_write, total_tokens, total_cost, missing_cost_entries,"
    " cache_unmeasured_input, messages_total, messages_user, messages_assistant,"
    " session_body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12],
      "TRANSCRIPT_SECRET") for r in rows],
)

model_rows = [
    (1, day_start + 1000, "openai", "gpt-fixture", 4, 120.0, 60.0, 230.0, 10.0,
     420.0, 1.50, 0, 0),
    (2, day_start + 1000, "minimax", "MiniMax-M3", 1, 0.0, 0.0, 0.0, 0.0, 0.0,
     0.0, 0, 0),
]
con.executemany(
    "INSERT INTO session_usage_models (source_id, quarter_time, provider, model,"
    " calls, input, output, cache_read, cache_write, total_tokens, total_cost,"
    " missing_cost_entries, cache_unmeasured_input, session_body)"
    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [tuple(list(r) + ["TRANSCRIPT_SECRET"]) for r in model_rows],
)

con.commit()
con.close()

# The state database is where the runtime records where its per-agent
# stores live. The helper discovers the store through it.
state = sqlite3.connect(state_db)
state.execute("CREATE TABLE agent_databases (agent_id TEXT, path TEXT)")
state.execute("INSERT INTO agent_databases (agent_id, path) VALUES (?, ?)",
              ("main", db))
state.commit()
state.close()
`;

/**
 * Runs the helper's own SQL constants under a SQLite authorizer that
 * refuses to read the decoy table and the decoy column. If the aggregate
 * queries needed a transcript or a session body, this would fail.
 */
const AUTHORIZER_PY = `
import importlib.util
import sqlite3
import sys

helper_path, db, state_db = sys.argv[1], sys.argv[2], sys.argv[3]

spec = importlib.util.spec_from_file_location("usage_readonly", helper_path)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=0.2)

def auth(action, arg1, arg2, dbname, source):
    if action == sqlite3.SQLITE_READ:
        if arg1 == "session_transcripts" or arg2 == "session_body":
            return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK

con.set_authorizer(auth)
con.execute("PRAGMA query_only=ON")

now_ms = 1798564800000
day_start, day_end, month_start, month_end = helper.window_bounds(
    helper.utc_now(now_ms))
row = con.execute(helper.USAGE_QUARTER_AGGREGATE, (day_start, day_end)).fetchone()
calls = con.execute(helper.USAGE_CALL_AGGREGATE, (day_start, day_end)).fetchone()[0]
models = con.execute(helper.USAGE_MODEL_AGGREGATE, (day_start, day_end, 21)).fetchall()
untimed = con.execute(helper.USAGE_UNTIMED_COUNT).fetchone()[0]
print(row[0], row[4], calls, len(models), untimed)
con.close()
`;

let dir: string;
let db: string;
let stateDb: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-usage-sqlite-"));
  db = join(dir, "openclaw-agent.sqlite");
  stateDb = join(dir, "openclaw.sqlite");
  execFileSync("python3", ["-c", FIXTURE_PY, db, stateDb, String(NOW)], {
    encoding: "utf8",
  });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("usage helper arguments", () => {
  it("passes the paths, the caps and the clock to the helper", () => {
    const args = usageHelperArgs(
      {
        stateDbPath: "/tmp/state.sqlite",
        agentsRoot: "/tmp/agents",
        scriptPath: "/tmp/helper.py",
        maxModels: 5,
        maxBytes: 2048,
      },
      NOW,
    );
    expect(args[0]).toBe("/tmp/helper.py");
    expect(args).toContain("--state-db");
    expect(args[args.indexOf("--state-db") + 1]).toBe("/tmp/state.sqlite");
    expect(args[args.indexOf("--agents-root") + 1]).toBe("/tmp/agents");
    expect(args[args.indexOf("--max-models") + 1]).toBe("5");
    expect(args[args.indexOf("--max-bytes") + 1]).toBe("2048");
    expect(args[args.indexOf("--now-ms") + 1]).toBe(String(NOW));
  });

  it("bounds the model list and the output by default", () => {
    expect(USAGE_MAX_MODELS).toBe(20);
    expect(USAGE_MAX_BYTES).toBe(64 * 1024);
    const args = usageHelperArgs({}, NOW);
    expect(args[args.indexOf("--max-models") + 1]).toBe(String(USAGE_MAX_MODELS));
    expect(args[args.indexOf("--max-bytes") + 1]).toBe(String(USAGE_MAX_BYTES));
  });
});

describe("usage helper against a real sqlite fixture", () => {
  it("reads the day and month windows as half-open UTC ranges", async () => {
    const result = await readUsage(
      { stateDbPath: stateDb, agentsRoot: dir },
      NOW,
    );
    expect(result.ok).toBe(true);
    const usage = result.usage!;
    expect(usage.source).toBe("session-usage");
    expect(usage.timezone).toBe("UTC");
    expect(usage.asOf).toBe("2026-12-29T12:00:00.000Z");
    expect(usage.day.startAt).toBe("2026-12-29T00:00:00.000Z");
    expect(usage.day.endAt).toBe("2026-12-30T00:00:00.000Z");
    expect(usage.month.startAt).toBe("2026-12-01T00:00:00.000Z");
    expect(usage.month.endAt).toBe("2027-01-01T00:00:00.000Z");
  });

  it("counts only the rows inside the window", async () => {
    const result = await readUsage({ stateDbPath: stateDb, agentsRoot: dir }, NOW);
    const usage = result.usage!;
    // Today: 100+20 input, 50+10 output, 200+30 cache read, 10 cache write.
    expect(usage.day.tokens.input).toBe(120);
    expect(usage.day.tokens.output).toBe(60);
    expect(usage.day.tokens.cacheRead).toBe(230);
    expect(usage.day.tokens.cacheWrite).toBe(10);
    expect(usage.day.tokens.total).toBe(420);
    // The month adds the 5/1/6 tokens of the earlier row.
    expect(usage.month.tokens.total).toBe(426);
    // Last month is in neither window.
    expect(usage.day.tokens.total).not.toBe(1998);
    expect(usage.month.tokens.total).not.toBe(1998);
  });

  it("excludes untimestamped rows and counts them separately", async () => {
    const result = await readUsage({ stateDbPath: stateDb, agentsRoot: dir }, NOW);
    expect(result.usage!.untimedRows).toBe(1);
    expect(result.usage!.day.tokens.total).toBe(420);
  });

  it("reports the runtime's own cost as an estimate in USD", async () => {
    const result = await readUsage({ stateDbPath: stateDb, agentsRoot: dir }, NOW);
    const day = result.usage!.day;
    expect(day.cost.amount).toBeCloseTo(1.5, 10);
    expect(day.cost.currency).toBe("USD");
    expect(day.cost.basis).toBe("runtime-estimated");
    expect(day.cost.coverage).toBe("complete");
    expect(day.cost.missingCostEntries).toBe(0);
    expect(day.cost.cacheUnmeasuredInputTokens).toBe(0);
  });

  it("breaks the day down by model, largest first", async () => {
    const result = await readUsage({ stateDbPath: stateDb, agentsRoot: dir }, NOW);
    const models = result.usage!.models;
    expect(models).toHaveLength(2);
    expect(models[0].model).toBe("gpt-fixture");
    expect(models[0].provider).toBe("openai");
    expect(models[0].calls).toBe(4);
    expect(models[0].tokens.total).toBe(420);
    expect(models[0].cost.amount).toBeCloseTo(1.5, 10);
    expect(models[1].model).toBe("MiniMax-M3");
    expect(models[1].tokens.total).toBe(0);
  });

  it("never reads a transcript or a prompt", async () => {
    const result = await readUsage({ stateDbPath: stateDb, agentsRoot: dir }, NOW);
    expect(JSON.stringify(result)).not.toContain("TRANSCRIPT_SECRET");
  });

  it("reads the same aggregates when transcripts and session bodies are denied", () => {
    const out = execFileSync(
      "python3",
      ["-c", AUTHORIZER_PY, defaultUsageScriptPath(), db, stateDb],
      { encoding: "utf8" },
    );
    // input, total, calls, model rows, untimed rows
    expect(out.trim()).toBe("120.0 420.0 5 2 1");
  });

  it("reports a partial subtotal when one of multiple native agent stores lacks usage tables", async () => {
    const partialState = join(dir, "partial-state.sqlite");
    const unavailable = join(dir, "unavailable.sqlite");
    execFileSync("python3", ["-c", "import sqlite3,sys; sqlite3.connect(sys.argv[2]).close(); c=sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE agent_databases (agent_id TEXT,path TEXT)'); c.executemany('INSERT INTO agent_databases VALUES (?,?)',[('a',sys.argv[2]),('b',sys.argv[3])]); c.commit()", partialState, unavailable, db], {encoding:"utf8"});
    const result = await readUsage({stateDbPath:partialState, agentsRoot:dir}, NOW);
    expect(result.ok).toBe(true);
    expect(result.usage?.agentDatabases).toBe(1);
    expect(result.usage?.agentDatabasesMissing).toBe(1);
    expect(result.usage?.day.tokens.total).toBe(420);
    expect(result.usage?.day.cost.coverage).toBe("partial");
  });

  it("does not follow a discovered database outside the configured agent directory", async () => {
    const empty = mkdtempSync(join(tmpdir(), "mc-usage-scope-"));
    try {
      const result = await readUsage({ stateDbPath: stateDb, agentsRoot: empty }, NOW);
      expect(result.ok).toBe(false);
      expect(result.usage).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("reports no usage at all when the store cannot be read", async () => {
    const empty = mkdtempSync(join(tmpdir(), "mc-usage-empty-"));
    try {
      const result = await readUsage(
        {
          stateDbPath: join(empty, "no-such-state.sqlite"),
          agentsRoot: join(empty, "no-such-agents"),
        },
        NOW,
      );
      expect(result.ok).toBe(false);
      expect(result.usage).toBeNull();
      expect(result.error).toBeTruthy();
      expect(result.error).not.toContain("/");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("usage envelope parsing", () => {
  const window = (period: "day" | "month", startAt: string, endAt: string) => ({
    period,
    startAt,
    endAt,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
    cost: {
      amount: 0.25,
      currency: "USD",
      basis: "runtime-estimated",
      coverage: "complete",
      missingCostEntries: 0,
      cacheUnmeasuredInputTokens: 0,
    },
    calls: 3,
  });

  const okEnvelope = {
    ok: true,
    readAtMs: NOW,
    error: null,
    usage: {
      source: "session-usage",
      asOf: "2026-12-29T12:00:00.000Z",
      timezone: "UTC",
      day: window("day", "2026-12-29T00:00:00.000Z", "2026-12-30T00:00:00.000Z"),
      month: window("month", "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"),
      models: [],
      truncated: false,
      agentDatabases: 1,
      untimedRows: 0,
    },
  };

  it("accepts a well formed envelope", () => {
    const result = parseUsageEnvelope(JSON.stringify(okEnvelope), USAGE_MAX_BYTES, NOW);
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.usage!.day.tokens.total).toBe(6);
    expect(result.usage!.day.cost.basis).toBe("runtime-estimated");
  });

  it("rejects malformed json instead of throwing", () => {
    const result = parseUsageEnvelope("not json", USAGE_MAX_BYTES, NOW);
    expect(result.ok).toBe(false);
    expect(result.usage).toBeNull();
    expect(result.error).toContain("malformed");
  });

  it("rejects output over the byte cap", () => {
    const result = parseUsageEnvelope(JSON.stringify(okEnvelope), 128, NOW);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("byte cap");
  });

  it("keeps a null cost null instead of turning it into a zero", () => {
    const envelope = JSON.parse(JSON.stringify(okEnvelope));
    envelope.usage.day.cost.amount = null;
    envelope.usage.day.cost.coverage = "unknown";
    const result = parseUsageEnvelope(JSON.stringify(envelope), USAGE_MAX_BYTES, NOW);
    expect(result.ok).toBe(true);
    expect(result.usage!.day.cost.amount).toBeNull();
    expect(result.usage!.day.cost.coverage).toBe("unknown");
  });

  it("drops a usage block that does not satisfy the contract", () => {
    const envelope = JSON.parse(JSON.stringify(okEnvelope));
    delete envelope.usage.day;
    const result = parseUsageEnvelope(JSON.stringify(envelope), USAGE_MAX_BYTES, NOW);
    expect(result.ok).toBe(false);
    expect(result.usage).toBeNull();
    expect(result.error).toContain("unusable");
  });

  it("reports the helper's own failure label", () => {
    const result = parseUsageEnvelope(
      JSON.stringify({
        ok: false,
        readAtMs: NOW,
        usage: null,
        error: "agent usage store not found",
      }),
      USAGE_MAX_BYTES,
      NOW,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe("agent usage store not found");
  });

  it("keeps a path out of the failure label", () => {
    const result = parseUsageEnvelope(
      JSON.stringify({
        ok: false,
        readAtMs: NOW,
        usage: null,
        error: "unable to open database file",
      }),
      USAGE_MAX_BYTES,
      NOW,
    );
    expect(result.error).not.toContain("/");
  });
});

describe("usage normalisation", () => {
  it("caps the model list", () => {
    const models = Array.from({ length: 40 }, (_, i) => ({
      provider: "p",
      model: "m" + i,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
      cost: {
        amount: 0.1,
        currency: "USD",
        basis: "runtime-estimated",
        coverage: "complete",
        missingCostEntries: 0,
        cacheUnmeasuredInputTokens: 0,
      },
      calls: 1,
    }));
    const base = {
      source: "session-usage",
      asOf: "2026-12-29T12:00:00.000Z",
      timezone: "UTC",
      day: {
        period: "day",
        startAt: "2026-12-29T00:00:00.000Z",
        endAt: "2026-12-30T00:00:00.000Z",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
        cost: {
          amount: 0.1,
          currency: "USD",
          basis: "runtime-estimated",
          coverage: "complete",
          missingCostEntries: 0,
          cacheUnmeasuredInputTokens: 0,
        },
        calls: 1,
      },
      month: {
        period: "month",
        startAt: "2026-12-01T00:00:00.000Z",
        endAt: "2027-01-01T00:00:00.000Z",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
        cost: {
          amount: 0.1,
          currency: "USD",
          basis: "runtime-estimated",
          coverage: "complete",
          missingCostEntries: 0,
          cacheUnmeasuredInputTokens: 0,
        },
        calls: 1,
      },
      models,
      truncated: false,
      agentDatabases: 1,
      untimedRows: 0,
    };
    const usage = normaliseUsage(base, 5)!;
    expect(usage.models).toHaveLength(5);
  });
});
