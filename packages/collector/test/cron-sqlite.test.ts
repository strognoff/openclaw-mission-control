import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cronHelperArgs,
  defaultCronScriptPath,
  parseCronEnvelope,
  readCronJobs,
} from "../src/sources/cron-sqlite.js";
import { LinuxProbe } from "../src/sources/linux-probe.js";
import { LocalSource, mapCronJob } from "../src/sources/local-source.js";
import type { LocalProbe } from "../src/sources/local-source.js";

const NOW = 1798562106295;
const RUNNING_AT = 1798562100000;

const SCHEMA = `
CREATE TABLE cron_jobs (
  store_key TEXT PRIMARY KEY,
  job_id TEXT,
  declaration_key TEXT,
  owner_agent_id TEXT,
  name TEXT,
  description TEXT,
  enabled INTEGER,
  agent_id TEXT,
  payload_kind TEXT,
  job_json TEXT,
  state_json TEXT,
  runtime_updated_at_ms INTEGER,
  schedule_identity TEXT,
  sort_order INTEGER,
  updated_at TEXT,
  grant_definition_revision INTEGER,
  grant_definition_generation INTEGER,
  grant_definition_updated_at TEXT
)`;

const FIXTURE_PY = `
import sqlite3, sys
db = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else "normal"
con = sqlite3.connect(db)
con.execute("""${SCHEMA}""")
if mode == "many":
    blob = "JOB_JSON_SECRET" + ("x" * 1000000)
    rows = []
    for i in range(30):
        rows.append(("s%d" % i, "job-%02d" % i, "n" * 120, "DESCRIPTION_SECRET", 1,
                     blob, '{"lastRunStatus":"ok","lastRunAtMs":1798500000000}'))
else:
    rows = [
        ("s1", "job-ok", "Alpha", "DESCRIPTION_SECRET", 1, '{"secret":"JOB_JSON_SECRET"}',
         '{"lastRunStatus":"ok","lastRunAtMs":1798500000000,"lastDurationMs":42,"nextRunAtMs":1798600000000}'),
        ("s2", "job-running", "Beta", "DESCRIPTION_SECRET", 1, '{"secret":"JOB_JSON_SECRET"}',
         '{"runningAtMs":${RUNNING_AT},"lastRunStatus":"ok","lastRunAtMs":1798500000000,"lastDurationMs":42,"nextRunAtMs":1798600000000}'),
        ("s3", "job-error", "Gamma", "DESCRIPTION_SECRET", 1, '{"secret":"JOB_JSON_SECRET"}',
         '{"lastRunStatus":"error","lastRunAtMs":1798500000000,"lastDurationMs":99,"nextRunAtMs":1798600000000}'),
        ("s4", "job-empty", "Delta", "DESCRIPTION_SECRET", 1, '{"secret":"JOB_JSON_SECRET"}', '{}'),
        ("s5", "job-disabled", "Epsilon", "DESCRIPTION_SECRET", 0, '{"secret":"JOB_JSON_SECRET"}',
         '{"lastRunStatus":"ok","lastRunAtMs":1798500000000,"lastDurationMs":7}'),
    ]
con.executemany(
    "INSERT INTO cron_jobs (store_key, job_id, name, description, enabled, job_json, state_json)"
    " VALUES (?,?,?,?,?,?,?)", rows)
con.commit()
con.close()
`;

// The same SELECT the helper runs, but with an authorizer that refuses to
// read job_json or description. If the helper needed those columns, this
// query would fail.
const AUTHORIZER_PY = `
import sqlite3, sys
db = sys.argv[1]
con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=0.2)
def auth(action, arg1, arg2, dbname, source):
    if action == sqlite3.SQLITE_READ and arg2 in ("job_json", "description"):
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK
con.set_authorizer(auth)
con.execute("PRAGMA query_only=ON")
rows = con.execute(
    "SELECT job_id, name, enabled, json_extract(state_json, '$.runningAtMs'),"
    " json_extract(state_json, '$.lastRunAtMs'), json_extract(state_json, '$.lastRunStatus'),"
    " json_extract(state_json, '$.lastDurationMs'), json_extract(state_json, '$.nextRunAtMs')"
    " FROM cron_jobs WHERE enabled=1").fetchall()
print(len(rows))
con.close()
`;

let dir: string;
let db: string;
let bigDb: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-cron-sqlite-"));
  db = join(dir, "fixture.sqlite");
  bigDb = join(dir, "big.sqlite");
  execFileSync("python3", ["-c", FIXTURE_PY, db], { encoding: "utf8" });
  execFileSync("python3", ["-c", FIXTURE_PY, bigDb, "many"], { encoding: "utf8" });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cron sqlite reader", () => {
  it("reads enabled jobs only, and never the payload or description columns", async () => {
    const result = await readCronJobs({ dbPath: db }, NOW);
    expect(result.ok).toBe(true);
    expect(result.rows).toHaveLength(4);
    expect(result.rows.map((r) => r.id).sort()).toEqual([
      "job-empty",
      "job-error",
      "job-ok",
      "job-running",
    ]);
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain("JOB_JSON_SECRET");
    expect(serialised).not.toContain("DESCRIPTION_SECRET");
  });

  it("passes the same SELECT even when job_json and description are denied", () => {
    const out = execFileSync("python3", ["-c", AUTHORIZER_PY, db], { encoding: "utf8" });
    expect(out.trim()).toBe("4");
  });

  it("lets a running job dominate its previous ok status and measures it from now", async () => {
    const result = await readCronJobs({ dbPath: db }, NOW);
    const running = result.rows.find((r) => r.id === "job-running")!;
    expect(running.status).toBe("running");
    const state = running.state as Record<string, unknown>;
    expect(state.lastDurationMs).toBe(42);
    expect(state.lastRunAtMs).toBe(1798500000000);
    expect(state.runningAtMs).toBe(RUNNING_AT);
    const mapped = mapCronJob(running,NOW)!;
    expect(mapped.running).toBe(true);
    expect(mapped.status).toBe("running");
    expect(mapped.errorReason).toBeNull();
    expect(mapped.lastDurationMs).toBe(42);
    expect(mapped.activeDurationMs).toBe(NOW - RUNNING_AT);
  });

  it("keeps an idle job's own status, duration and failure label", async () => {
    const result = await readCronJobs({ dbPath: db }, NOW);
    const ok = mapCronJob(result.rows.find((r) => r.id === "job-ok")!)!;
    expect(ok.status).toBe("ok");
    expect(ok.running).toBe(false);
    expect(ok.lastDurationMs).toBe(42);
    expect(ok.errorReason).toBeNull();

    const failed = mapCronJob(result.rows.find((r) => r.id === "job-error")!)!;
    expect(failed.status).toBe("error");
    expect(failed.errorReason).toBe("error");
  });

  it("reports unknown rather than guessing when the state is missing", async () => {
    const result = await readCronJobs({ dbPath: db }, NOW);
    const empty = result.rows.find((r) => r.id === "job-empty")!;
    expect(empty.status).toBe("unknown");
    const mapped = mapCronJob(empty)!;
    expect(mapped.status).toBe("unknown");
    expect(mapped.lastDurationMs).toBeNull();
    expect(mapped.lastRunAt).toBeNull();
    expect(mapped.errorReason).toBeNull();
  });

  it("caps the rows it returns", async () => {
    const result = await readCronJobs({ dbPath: db, maxRows: 2 }, NOW);
    expect(result.ok).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it("caps the bytes it returns", async () => {
    const result = await readCronJobs({ dbPath: bigDb, maxBytes: 1024 }, NOW);
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(4096);
  });

  it("fails closed when the database cannot be read", async () => {
    const result = await readCronJobs({ dbPath: join(dir, "missing.sqlite") }, NOW);
    expect(result.ok).toBe(false);
    expect(result.rows).toEqual([]);
    expect(result.error).toBeTruthy();
  });

  it("rejects helper output that is oversized or malformed", () => {
    const oversized = parseCronEnvelope("x".repeat(5000), 1024, NOW);
    expect(oversized.ok).toBe(false);
    expect(oversized.error).toContain("byte cap");

    const malformed = parseCronEnvelope("not json", 1024, NOW);
    expect(malformed.ok).toBe(false);
    expect(malformed.error).toContain("malformed");
  });

  it("builds a bounded, read-only helper command line", () => {
    const args = cronHelperArgs({ dbPath: "/tmp/x.sqlite", scriptPath: "/tmp/s.py" }, NOW);
    expect(args).toEqual([
      "/tmp/s.py",
      "--db",
      "/tmp/x.sqlite",
      "--max-rows",
      "200",
      "--max-bytes",
      String(256 * 1024),
      "--timeout",
      "0.2",
      "--now-ms",
      String(NOW),
    ]);
  });
});

describe("LinuxProbe cron read", () => {
  it("reads the cron jobs from the state database", async () => {
    const probe = new LinuxProbe({ cronDbPath: db, cronScriptPath: defaultCronScriptPath() });
    const jobs = await probe.cronJobs(NOW);
    expect(jobs.rows).toHaveLength(4);
    expect(jobs.truncated).toBe(false);
    const mapped = jobs.rows.map(j => mapCronJob(j,NOW)).filter((j) => j !== null);
    expect(mapped).toHaveLength(4);
  });

  it("throws when the state database cannot be read", async () => {
    const probe = new LinuxProbe({
      cronDbPath: join(dir, "missing.sqlite"),
      cronScriptPath: defaultCronScriptPath(),
    });
    await expect(probe.cronJobs(NOW)).rejects.toThrow();
  });
});

describe("LocalSource failure handling", () => {
  it("marks the snapshot unknown when the cron read fails", async () => {
    const failing: LocalProbe = {
      hostname: () => "test-host",
      platform: () => "linux/x64",
      openclawVersion: async () => "2026.12.29",
      cronJobs: async () => {
        throw new Error("cron read failed");
      },
      gateway: async () => null,
      resources: async () => ({
        cpuPercent: null,
        load1: null,
        load5: null,
        load15: null,
        ramUsedBytes: null,
        ramTotalBytes: null,
        diskUsedBytes: null,
        diskTotalBytes: null,
      }),
      tokens: async () => null,
      logLines: async () => [],
    };
    const source = new LocalSource({ id: "quinn", name: "Quinn", probe: failing });
    const snap = await source.poll({
      signal: new AbortController().signal,
      now: NOW,
    });
    expect(snap.jobs).toEqual([]);
    expect(snap.health).toBe("unknown");
    expect(snap.errorReason).toBe("cron read failed");
  });
});