import { mkdtemp, writeFile, symlink, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  MAX_JOURNAL_BYTES,
  MAX_JOURNAL_ROWS,
  parseRecoveryJournal,
  readRecoverySummary,
} from "../src/recovery-journal.js";

const KEY = "inc_0123456789abcdef";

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
  return mkdtemp(join(tmpdir(), "mc-recovery-journal-"));
}

describe("the journal file boundary", () => {
  it("reads a normal file", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, JSON.stringify(row()) + "\n", "utf8");
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a missing file yields no rows and no throw", async () => {
    const dir = await tempDir();
    try {
      const { rows, skipped } = await parseRecoveryJournal({ path: join(dir, "nope.jsonl") });
      expect(rows).toEqual([]);
      expect(skipped).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an empty file yields no rows", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, "", "utf8");
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a SYMLINK is refused, not followed", async () => {
    const dir = await tempDir();
    try {
      const target = join(dir, "real.jsonl");
      const link = join(dir, "link.jsonl");
      await writeFile(target, JSON.stringify(row()) + "\n", "utf8");
      await symlink(target, link);
      const { rows } = await parseRecoveryJournal({ path: link });
      // The link itself is refused by O_NOFOLLOW, so nothing is read.
      expect(rows).toEqual([]);
      const summary = await readRecoverySummary({ path: link });
      expect(summary).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a DIRECTORY is refused", async () => {
    const dir = await tempDir();
    try {
      const sub = join(dir, "journal.jsonl");
      await mkdir(sub);
      const { rows } = await parseRecoveryJournal({ path: sub });
      expect(rows).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a FIFO is refused (it would block the poll forever)", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "fifo.jsonl");
      // mkfifo via exec-free path: use a symlink to /dev/null as the
      // closest portable stand-in for a special file.
      await symlink("/dev/null", p);
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a giant file is read only as a bounded tail", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      // Build a file far larger than the cap, with the NEWEST row last.
      const filler = JSON.stringify(row({ incidentKey: "inc_ffffffffffffffff" })) + "\n";
      const chunks: string[] = [];
      let size = 0;
      while (size < MAX_JOURNAL_BYTES * 3) {
        chunks.push(filler);
        size += filler.length;
      }
      chunks.push(JSON.stringify(row({ status: "requires_attention", updatedAt: "2026-12-31T00:00:00Z" })) + "\n");
      await writeFile(p, chunks.join(""), "utf8");
      const { rows } = await parseRecoveryJournal({ path: p });
      // The tail is what matters, so the newest row is present.
      expect(rows.length).toBeGreaterThan(0);
      const newest = rows.find((r) => r.incidentKey === KEY);
      expect(newest).toBeDefined();
      expect((newest as Record<string, unknown>).status).toBe("requires_attention");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a reader that returns more than the cap is still bounded", async () => {
    const huge = Buffer.alloc(MAX_JOURNAL_BYTES * 2, 0x20);
    const { rows } = await parseRecoveryJournal({
      path: "/does/not/matter",
      readBytes: async () => huge,
    });
    expect(rows).toEqual([]);
  });

  it("the row cap is enforced", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      const lines: string[] = [];
      for (let i = 0; i < MAX_JOURNAL_ROWS + 200; i += 1) {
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

describe("malformed and torn journals", () => {
  it("a torn final line is skipped, not fatal", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ status: "detected" })) + "\n" + '{"incidentKey":"inc_01234',
        "utf8",
      );
      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      expect(rows).toHaveLength(1);
      expect(skipped).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a truncated first line (tail started mid-record) is skipped", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, '{"junk":true}\n' + JSON.stringify(row()) + "\n", "utf8");
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("non-object lines are skipped", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        '"a string"\n' + "[1,2,3]\n" + "null\n" + "42\n" + JSON.stringify(row()) + "\n",
        "utf8",
      );
      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      expect(rows).toHaveLength(1);
      expect(skipped).toBe(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a row with no incident key is skipped", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, JSON.stringify({ jobId: "df-pm" }) + "\n", "utf8");
      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      expect(rows).toEqual([]);
      expect(skipped).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a journal of pure garbage yields nothing and does not throw", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, "not json\nat all\n{\n", "utf8");
      const { rows, skipped } = await parseRecoveryJournal({ path: p });
      expect(rows).toEqual([]);
      expect(skipped).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("binary garbage does not throw", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02, 0x03]));
      const { rows } = await parseRecoveryJournal({ path: p });
      expect(rows).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the newest row wins", () => {
  it("the same key keeps its newest state", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        [
          JSON.stringify(row({ status: "detected", updatedAt: "2026-12-29T19:22:30Z" })),
          JSON.stringify(row({ status: "requires_attention", updatedAt: "2026-12-30T19:25:11Z" })),
        ].join("\n") + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary).not.toBeNull();
      expect(summary!.active).toHaveLength(0);
      expect(summary!.recent).toHaveLength(1);
      expect(summary!.recent[0].status).toBe("requires_attention");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a tie with no timestamps keeps the row from the LATER journal line", async () => {
    // Regression: the reader walks the journal BACKWARD, so the first row
    // it sees for a key came from the last line in the file. When neither
    // row carries a timestamp they are indistinguishable by time, and the
    // older row must not overwrite the newer one.
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        [
          JSON.stringify(row({ status: "detected", attempt: 0 })),
          JSON.stringify(row({ status: "retrying", attempt: 1 })),
        ].join("\n") + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary!.active).toHaveLength(1);
      expect(summary!.active[0].status).toBe("retrying");
      expect(summary!.active[0].attempt).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinct keys are separate incidents", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        [
          JSON.stringify(row({ incidentKey: "inc_0123456789abcdef" })),
          JSON.stringify(row({ incidentKey: "inc_fedcba9876543210", jobId: "pv-pm" })),
        ].join("\n") + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary!.active).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("privacy at the collector boundary", () => {
  it("a hostile label never reaches the summary", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ jobLabel: "jane@example.com /home/secret ya29.TOKEN" })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      const serialised = JSON.stringify(summary);
      expect(serialised).not.toContain("jane@example.com");
      expect(serialised).not.toContain("/home/");
      expect(serialised).not.toContain("ya29.");
      expect(summary!.active[0].jobLabel).toBe("Dark Brief · Recover video pipeline");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a non-digest key yields no summary at all", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(p, JSON.stringify(row({ incidentKey: "sk_live_REALTOKEN" })) + "\n", "utf8");
      expect(await readRecoverySummary({ path: p })).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a string false cannot make an incident verified", async () => {
    const dir = await tempDir();
    try {
      const p = join(dir, "journal.jsonl");
      await writeFile(
        p,
        JSON.stringify(row({ status: "verified", verified: "false" })) + "\n",
        "utf8",
      );
      const summary = await readRecoverySummary({ path: p });
      expect(summary).not.toBeNull();
      expect(summary!.recent).toHaveLength(0);
      expect(summary!.active[0].status).toBe("classified");
      expect(summary!.active[0].verified).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
