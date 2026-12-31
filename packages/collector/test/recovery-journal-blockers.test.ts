/**
 * Blockers raised by Orion on 2026-12-31, in the order they were raised.
 *
 * 1. The FIFO blocker: opening a FIFO for reading BLOCKS until a writer
 *    opens it. A FIFO planted at the journal path would hang the
 *    collector's poll forever - and the poll is the thing that must
 *    always come back. The reader now opens non-blocking, so the open
 *    fails immediately (no writer -> ENXIO) and the fstat refuses the
 *    handle anyway.
 *
 *    The test uses a REAL FIFO with NO WRITER and a BOUNDED TIMEOUT. The
 *    earlier "a FIFO is refused" test used a symlink to /dev/null, which
 *    never exercised the blocking open at all.
 *
 * 2. The counts blocker: the malformed-line budget is separate from the
 *    row budget, and the attempt counters must be COHERENT with the
 *    attempt budget (you cannot be on attempt 4 of a budget of 2).
 *
 * 3. The allowlist blocker: the peer lanes' fixed ids, fixed labels and
 *    the non-video phases are now in the contract, on BOTH sides.
 */

import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  MAX_JOURNAL_MALFORMED,
  MAX_JOURNAL_ROWS,
  parseRecoveryJournal,
  readRecoverySummary,
} from "../src/recovery-journal.js";
import { RECOVERY_JOB_IDS, RECOVERY_JOB_LABELS } from "@openclaw-mc/shared";

const execFileAsync = promisify(execFile);
const KEY = "inc_0123456789abcdef";

/**
 * A hard ceiling on how long a read may take. The point of the test is
 * that the read returns PROMPTLY; a generous ceiling still fails the
 * test (by timeout) if the open blocks.
 */
const READ_TIMEOUT_MS = 5000;

function row(over: Record<string, unknown> = {}) {
  return {
    incidentKey: KEY,
    jobId: "df-pm",
    phase: "media",
    status: "classified",
    classifiedAs: "validation",
    safeCause: "hold_for_review",
    attempt: 0,
    maxAttempts: 3,
    detectedAt: "2026-12-30T19:25:11Z",
    updatedAt: "2026-12-30T19:25:11Z",
    nextCheckAt: null,
    autoRecoverAllowed: true,
    verified: false,
    ...over,
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "mc-recovery-fifo-"));
}

/**
 * Create a REAL FIFO (a named pipe) with no writer attached.
 *
 * A FIFO is created with mkfifo(1). No process ever opens it for
 * writing, so an ordinary blocking read-open would wait forever.
 */
async function makeFifo(path: string): Promise<void> {
  await execFileAsync("mkfifo", [path]);
}

/**
 * Run a promise against a wall-clock ceiling.
 *
 * Returns "timeout" when the promise did not settle in time, so the test
 * can FAIL LOUDLY instead of hanging the whole suite.
 */
async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ timedOut: boolean; value?: T }> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  try {
    const winner = await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      deadline,
    ]);
    return winner as { timedOut: boolean; value?: T };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("a FIFO at the journal path cannot hang the poll", () => {
  it("a real FIFO with no writer is refused within a bounded time", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await makeFifo(p);

      const started = Date.now();
      const result = await withDeadline(
        parseRecoveryJournal({ path: p }),
        READ_TIMEOUT_MS,
      );
      const elapsed = Date.now() - started;

      // The read must SETTLE. A blocking open never settles.
      expect(result.timedOut).toBe(false);
      expect(elapsed).toBeLessThan(READ_TIMEOUT_MS);
      // And it must be refused: no rows, because a FIFO is not a journal.
      expect(result.value?.rows ?? []).toEqual([]);
      expect(result.value?.skipped ?? 0).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a real FIFO with no writer yields no summary at all", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await makeFifo(p);
      const result = await withDeadline(
        readRecoverySummary({ path: p }),
        READ_TIMEOUT_MS,
      );
      expect(result.timedOut).toBe(false);
      expect(result.value ?? null).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the counts bounds", () => {
  it("the malformed-line budget stops a mostly-garbage journal", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      // One good row FIRST, then more broken lines than the malformed
      // budget. The reader walks BACKWARD, so it meets the garbage
      // first: the malformed budget must stop it before it reaches the
      // good row at the other end of the file.
      const broken: string[] = [];
      for (let i = 0; i < MAX_JOURNAL_MALFORMED + 50; i += 1) {
        broken.push("{" + "x".repeat(20));
      }
      await writeFile(p, JSON.stringify(row()) + "\n" + broken.join("\n") + "\n", "utf8");

      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      // The malformed budget stopped the walk, so the good row at the END
      // of the file is never reached: the reader walks backward and
      // abandons a file that is mostly unparseable.
      expect(rows).toEqual([]);
      expect(skipped).toBeLessThanOrEqual(MAX_JOURNAL_MALFORMED);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a good row is still found when the garbage is not overwhelming", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row()) + "\n" + "{broken\n" + "{also broken\n",
        "utf8",
      );
      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      // Two broken lines is well inside the budget, so the good row
      // behind them is still reported.
      expect(rows).toHaveLength(1);
      expect(skipped).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the row cap and the malformed cap are independent budgets", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      const lines: string[] = [];
      for (let i = 0; i < MAX_JOURNAL_ROWS + 100; i += 1) {
        lines.push(JSON.stringify(row({ incidentKey: "inc_" + i.toString(16).padStart(16, "0") })));
      }
      await writeFile(p, lines.join("\n") + "\n", "utf8");
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows.length).toBeLessThanOrEqual(MAX_JOURNAL_ROWS);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the attempt budget must be coherent", () => {
  it("an attempt beyond its budget is refused", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ attempt: 4, maxAttempts: 2 })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      // An incoherent pair is refused rather than displayed: "attempt 4 of 2"
      // would tell the owner something untrue about their own pipeline.
      expect(summary).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an attempt with no declared budget is kept, with the budget unknown", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ attempt: 1, maxAttempts: null })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      // A MISSING budget is not a contradiction: the writer did not
      // declare one. The attempt is real and is kept. Refusing the whole
      // entry would drop a genuine incident off the board, which is
      // worse than showing an unknown budget.
      expect(summary).not.toBeNull();
      expect(summary!.active[0].attempt).toBe(1);
      expect(summary!.active[0].maxAttempts).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a coherent attempt is kept", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ attempt: 2, maxAttempts: 3, status: "retrying" })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary).not.toBeNull();
      expect(summary!.active[0].attempt).toBe(2);
      expect(summary!.active[0].maxAttempts).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an attempt beyond the absolute ceiling is refused", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ attempt: 100000, maxAttempts: 100000 })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the peer lanes are allowlisted", () => {
  it("every peer lane id resolves to a fixed label", async () => {
    for (const id of RECOVERY_JOB_IDS) {
      const dir = await tempDir();
      try {
        const p = join(dir, "journal.jsonl");
        await writeFile(
          p,
          JSON.stringify(row({ jobId: id, status: "retrying" })) + "\n",
          "utf8",
        );
        const summary = await readRecoverySummary({ path: p });
        expect(summary).not.toBeNull();
        expect(summary!.active[0].jobLabel).toBe(RECOVERY_JOB_LABELS[id]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("the peer lanes carry no source personal data in their labels", () => {
    for (const id of RECOVERY_JOB_IDS) {
      const label = RECOVERY_JOB_LABELS[id];
      // No email, no path, no token, no name - a fixed safe label only.
      expect(label).not.toMatch(/@/);
      expect(label).not.toContain("/");
      expect(label).not.toContain("ya29.");
      expect(label).not.toContain("sk_");
    }
  });
});
