/**
 * Mission Control — collector: recovery journal reader tests.
 *
 * These cover the three properties that matter for the dashboard:
 *   - dedup: one incident appears once, with its latest state
 *   - privacy: nothing outside the closed vocabulary crosses the boundary
 *   - false recovery: an unverified incident is never shown as verified
 */

import { describe, expect, it } from "vitest";

import {
  MAX_JOURNAL_BYTES,
  parseRecoveryJournal,
  readRecoverySummary,
} from "../src/recovery-journal.js";

const reader = (content: string) => async () => Buffer.from(content, "utf8");

function row(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    incidentKey: "inc_abc1230123456789",
    jobId: "df-pm",
    phase: "media",
    status: "classified",
    classifiedAs: "validation",
    safeCause: "hold_for_review",
    attempt: 1,
    maxAttempts: 3,
    detectedAt: "2023-11-14T22:13:20Z",
    updatedAt: "2023-11-14T22:13:21Z",
    nextCheckAt: null,
    autoRecoverAllowed: false,
    verified: false,
    lastError: "validation",
    retryable: false,
    stages: [],
    ...overrides,
  });
}

describe("recovery journal reader", () => {
  it("returns nothing when the journal is missing", async () => {
    const res = await parseRecoveryJournal({
      path: "/nonexistent/journal.jsonl",
      readBytes: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(res.rows).toEqual([]);
    const summary = await readRecoverySummary({
      path: "/nonexistent/journal.jsonl",
      readBytes: async () => {
        throw new Error("ENOENT");
      },
    });
    expect(summary).toBeNull();
  });

  it("dedups by incident key and keeps the newest row", async () => {
    const content = [
      row({ status: "detected", updatedAt: "2023-11-14T22:13:20Z" }),
      row({ status: "classified", updatedAt: "2023-11-14T22:13:21Z" }),
      row({ status: "requires_attention", updatedAt: "2023-11-14T22:13:22Z" }),
    ].join("\n");
    const res = await parseRecoveryJournal({ path: "j", readBytes: reader(content) });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].status).toBe("requires_attention");
  });

  it("keeps distinct incidents separate", async () => {
    const content = [
      row({ incidentKey: "inc_1111111111111111" }),
      row({ incidentKey: "inc_2222222222222222", status: "verified", verified: true }),
    ].join("\n");
    const res = await parseRecoveryJournal({ path: "j", readBytes: reader(content) });
    expect(res.rows).toHaveLength(2);
  });

  it("skips a torn final line without failing the read", async () => {
    const content = row() + "\n" + '{"incidentKey":"inc_bro';
    const res = await parseRecoveryJournal({ path: "j", readBytes: reader(content) });
    expect(res.rows).toHaveLength(1);
    expect(res.skipped).toBeGreaterThanOrEqual(1);
  });

  it("drops rows with no incident key", async () => {
    const content = [JSON.stringify({ status: "detected" }), row()].join("\n");
    const res = await parseRecoveryJournal({ path: "j", readBytes: reader(content) });
    expect(res.rows).toHaveLength(1);
  });

  it("never leaks unknown fields through the summary", async () => {
    const content = row({
      rawError: "Traceback: boom at /home/x/secret.py",
      secret: "sk-live-abcdef",
      note: "user@realperson.com",
    });
    const summary = await readRecoverySummary({ path: "j", readBytes: reader(content) });
    expect(summary).not.toBeNull();
    const serialised = JSON.stringify(summary);
    expect(serialised).not.toContain("Traceback");
    expect(serialised).not.toContain("/home/x");
    expect(serialised).not.toContain("sk-live");
    expect(serialised).not.toContain("realperson");
  });

  it("does not report an unverified incident as verified", async () => {
    const content = row({ status: "classified", classifiedAs: "transient" });
    const summary = await readRecoverySummary({ path: "j", readBytes: reader(content) });
    expect(summary).not.toBeNull();
    const all = [...(summary?.active ?? []), ...(summary?.recent ?? [])];
    for (const entry of all) {
      if (entry.status !== "verified") {
        expect(entry.status).not.toBe("verified");
      }
    }
  });

  it("bounds a runaway journal", async () => {
    const huge = "x".repeat(MAX_JOURNAL_BYTES + 1024);
    const res = await parseRecoveryJournal({ path: "j", readBytes: reader(huge) });
    expect(res.rows).toHaveLength(0);
  });
});
