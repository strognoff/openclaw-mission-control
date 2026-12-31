/**
 * The Python reader's side of Orion's three blockers, tested against the
 * REAL production entry point (the read-only payload script, run as a
 * subprocess against a throwaway home directory).
 *
 * 1. FIFO: a real FIFO with no writer at the journal path must be
 *    REFUSED promptly, not hang the collector's poll. Opening a FIFO for
 *    reading blocks until a writer opens it, so the open must be
 *    non-blocking.
 * 2. Counts: the malformed-line budget is separate from the row budget,
 *    and the attempt counters must be coherent with the attempt budget.
 * 3. Allowlist: the peer lanes' ids and fixed labels resolve, and carry
 *    no source personal data.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("../python/remote_snapshot_readonly.py", import.meta.url),
);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A hard ceiling on the reader's runtime. The point of the FIFO test is
 * that the reader RETURNS; a blocking open never returns, so the
 * subprocess would hit this ceiling and the test would fail loudly.
 */
const READ_TIMEOUT_MS = 10_000;

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "mc-recovery-py-home-"));
  tempDirs.push(home);
  mkdirSync(join(home, ".openclaw", "workspace", "state", "recovery"), {
    recursive: true,
  });
  return home;
}

/**
 * Run the reader's recovery function against a journal written to a
 * throwaway home directory.
 */
function readRecovery(journalLines: string[] | null): unknown {
  const home = makeHome();
  if (journalLines !== null) {
    writeFileSync(
      join(home, ".openclaw", "workspace", "state", "recovery", "journal.jsonl"),
      journalLines.join("\n"),
      "utf8",
    );
  }
  const out = execFileSync(
    "python3",
    [
      "-c",
      "import runpy,json,sys,os; d=runpy.run_path(sys.argv[1]); os.environ['HOME']=sys.argv[2]; " +
        "print(json.dumps(d['read_recovery']()))",
      SCRIPT,
      home,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: home }, timeout: READ_TIMEOUT_MS },
  );
  return JSON.parse(out);
}

describe("a FIFO at the journal path cannot hang the reader", () => {
  it("a real FIFO with no writer is refused within a bounded time", () => {
    const home = makeHome();
    const journal = join(
      home,
      ".openclaw",
      "workspace",
      "state",
      "recovery",
      "journal.jsonl",
    );
    // A REAL named pipe, with no process ever opening it for writing.
    execFileSync("mkfifo", [journal]);

    const started = Date.now();
    // execFileSync has its own timeout: if the reader blocked on the
    // FIFO open, this call would throw a timeout error instead of
    // returning null.
    const out = readRecoveryAt(journal, home);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(READ_TIMEOUT_MS);
    expect(out).toBeNull();
  });
});

/**
 * Run the reader against a journal at an EXPLICIT path (used for the
 * FIFO case, where the file must be a FIFO rather than a written file).
 */
function readRecoveryAt(journalPath: string, home: string): unknown {
  const out = execFileSync(
    "python3",
    [
      "-c",
      "import runpy,json,sys,os; d=runpy.run_path(sys.argv[1]); os.environ['HOME']=sys.argv[2]; " +
        "print(json.dumps(d['read_recovery']()))",
      SCRIPT,
      home,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: READ_TIMEOUT_MS,
    },
  );
  return JSON.parse(out);
}

describe("the attempt budget must be coherent", () => {
  it("an attempt beyond its budget refuses the entry", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "classified",
        classifiedAs: "validation",
        safeCause: "hold_for_review",
        attempt: 4,
        maxAttempts: 2,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        autoRecoverAllowed: false,
        verified: false,
      }),
    ]);
    // The whole entry is refused: "attempt 4 of 2" would tell the owner
    // something untrue about their own pipeline.
    expect(out).toBeNull();
  });

  it("an attempt beyond the absolute ceiling refuses the entry", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "classified",
        classifiedAs: "validation",
        safeCause: "hold_for_review",
        attempt: 100000,
        maxAttempts: 100000,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        autoRecoverAllowed: false,
        verified: false,
      }),
    ]);
    // Refused rather than shown with the numbers quietly zeroed.
    expect(out).toBeNull();
  });

  it("a coherent attempt is kept", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "retrying",
        classifiedAs: "admission",
        safeCause: "await_capacity",
        attempt: 2,
        maxAttempts: 3,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        autoRecoverAllowed: true,
        verified: false,
      }),
    ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };
    expect(out.active).toHaveLength(1);
    expect(out.active[0].attempt).toBe(2);
    expect(out.active[0].maxAttempts).toBe(3);
  });

  it("an attempt with no declared budget is kept, with the budget unknown", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        status: "retrying",
        attempt: 1,
      }),
    ]) as { active: Record<string, unknown>[] };
    // A MISSING budget is not a contradiction: the writer did not
    // declare one. The attempt is real and is kept. Refusing the whole
    // entry would drop a genuine incident off the board, which is
    // worse than showing an unknown budget.
    expect(out.active).toHaveLength(1);
    expect(out.active[0].attempt).toBe(1);
    expect(out.active[0].maxAttempts).toBeNull();
  });
});

describe("the malformed-line budget", () => {
  it("a mostly-garbage journal yields nothing", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        status: "classified",
      }),
      ...Array.from({ length: 400 }, () => "{broken"),
    ]);
    // The reader walks BACKWARD, so it meets the garbage first: the
    // malformed budget stops the walk before it reaches the good row
    // at the other end of the file.
    expect(out).toBeNull();
  });

  it("a good row survives a little garbage", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "retrying",
        classifiedAs: "admission",
        safeCause: "await_capacity",
        attempt: 1,
        maxAttempts: 3,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        autoRecoverAllowed: true,
        verified: false,
      }),
      "{broken",
      "{also broken",
    ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };
    expect(out.active).toHaveLength(1);
    expect(out.active[0].incidentKey).toBe("inc_8803cdc7e2817aa4");
  });
});

describe("the peer lanes are allowlisted", () => {
  const peers: Array<[string, string]> = [
    ["rod-friends-ptbr", "Big Dino · Recover PT-BR friends batch"],
    ["rod-truck-ptbr", "Big Dino · Recover PT-BR truck batch"],
    ["rod-friends-overnight", "Big Dino · Recover overnight friends batch"],
    ["rod-maintenance", "Big Dino · Recover maintenance step"],
    ["jarvis-calendar", "Jarvis · Recover calendar sync"],
    ["nova-local-backup", "Nova · Recover local backup"],
    ["nova-linkedin", "Nova · Recover LinkedIn publish"],
    ["nova-eilik", "Nova · Recover Eilik device sync"],
  ];

  it("each peer lane resolves to its fixed label", () => {
    for (const [jobId, label] of peers) {
      const out = readRecovery([
        JSON.stringify({
          incidentKey: "inc_8803cdc7e2817aa4",
          jobId,
          phase: "media",
          status: "retrying",
          classifiedAs: "transient",
          safeCause: "retry_same_stage",
          attempt: 1,
          maxAttempts: 3,
          detectedAt: "2026-12-31T10:00:00Z",
          updatedAt: "2026-12-31T10:05:00Z",
          autoRecoverAllowed: true,
          verified: false,
        }),
      ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };
      expect(out.active).toHaveLength(1);
      expect(out.active[0].jobLabel).toBe(label);
    }
  });

  it("the new phases are accepted", () => {
    for (const phase of ["maintenance", "calendar", "backup", "verify", "thumbnail"]) {
      const out = readRecovery([
        JSON.stringify({
          incidentKey: "inc_8803cdc7e2817aa4",
          jobId: "jarvis-calendar",
          phase,
          status: "retrying",
          classifiedAs: "transient",
          safeCause: "retry_same_stage",
          attempt: 1,
          maxAttempts: 3,
          detectedAt: "2026-12-31T10:00:00Z",
          updatedAt: "2026-12-31T10:05:00Z",
          autoRecoverAllowed: true,
          verified: false,
        }),
      ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };
      expect(out.active).toHaveLength(1);
      expect(out.active[0].phase).toBe(phase);
    }
  });

  it("an unknown phase stays unknown rather than being invented", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "research",
        status: "retrying",
        classifiedAs: "transient",
        safeCause: "retry_same_stage",
        attempt: 1,
        maxAttempts: 3,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        autoRecoverAllowed: true,
        verified: false,
      }),
    ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };
    expect(out.active[0].phase).toBe("unknown");
  });
});
