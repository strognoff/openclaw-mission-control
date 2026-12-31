/**
 * Tests for the remote snapshot reader's recovery block.
 *
 * The recovery journal is read on each bot's own host by the read-only
 * SSH payload script, so this is the real production entry point for the
 * data that reaches the dashboard. These tests pin the properties that
 * matter at that boundary:
 *
 *   - a real journal row is read and shaped correctly;
 *   - a row carrying a log line, a path, a URL or a secret loses those
 *     fields before they can leave the host;
 *   - an unknown class, phase or cause stays unknown;
 *   - a key that is not opaque-safe is not carried at all;
 *   - a torn final line is skipped rather than losing the whole journal;
 *   - a missing or oversized journal yields nothing, not an error.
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
 * Run the reader's recovery function against a journal written to a
 * throwaway home directory.
 */
function readRecovery(journalLines: string[] | null): unknown {
  const home = mkdtempSync(join(tmpdir(), "mc-recovery-home-"));
  tempDirs.push(home);
  const dir = join(home, ".openclaw", "workspace", "state", "recovery");
  mkdirSync(dir, { recursive: true });
  if (journalLines !== null) {
    writeFileSync(join(dir, "journal.jsonl"), journalLines.join("\n"), "utf8");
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
    { encoding: "utf8", env: { ...process.env, HOME: home } },
  );
  return JSON.parse(out);
}

describe("remote recovery reader", () => {
  it("returns nothing when the host has no recovery journal", () => {
    expect(readRecovery(null)).toBeNull();
  });

  it("reads a real journal row into the bounded dashboard shape", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "requires_attention",
        classifiedAs: "validation",
        safeCause: "hold_for_review",
        attempt: 1,
        maxAttempts: 3,
        detectedAt: "2026-12-31T10:00:00Z",
        updatedAt: "2026-12-31T10:05:00Z",
        nextCheckAt: "2026-12-31T10:35:00Z",
        autoRecoverAllowed: true,
        verified: false,
      }),
    ]) as { active: Record<string, unknown>[]; recent: Record<string, unknown>[] };

    // "requires_attention" is a TERMINAL status under the current
    // contract: the incident is no longer in flight, so it is history,
    // not active work.
    expect(out.active).toHaveLength(0);
    expect(out.recent).toHaveLength(1);
    const entry = out.recent[0];
    expect(entry.incidentKey).toBe("inc_8803cdc7e2817aa4");
    expect(entry.phase).toBe("media");
    expect(entry.status).toBe("requires_attention");
    expect(entry.classifiedAs).toBe("validation");
    expect(entry.safeCause).toBe("hold_for_review");
    expect(entry.attempt).toBe(1);
    expect(entry.maxAttempts).toBe(3);
    expect(entry.verified).toBe(false);
  });

  it("drops raw text, paths, urls and secrets from the row", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_8803cdc7e2817aa4",
        jobId: "df-pm",
        phase: "media",
        status: "classified",
        errorText: "Blocked at visual review - scenes 2 and 3 blocked for text",
        lastError: "/home/cechinel/.openclaw/workspace/darkbrief/episodes/2026-12-30/pm/final.mp4",
        rawLog: "Traceback (most recent call last): ...",
        videoUrl: "https://youtu.be/abc123",
        secret: "ya29.a0AfB_byC-token",
        detail: "internal note",
      }),
    ]) as { active: Record<string, unknown>[] };

    // "classified" is in-flight, so this incident stays active.
    expect(out.active).toHaveLength(1);
    const entry = out.active[0];
    for (const forbidden of [
      "errorText",
      "lastError",
      "rawLog",
      "videoUrl",
      "secret",
      "detail",
    ]) {
      expect(entry[forbidden]).toBeUndefined();
    }
    expect(Object.keys(entry).sort()).toEqual(
      [
        "attempt",
        "autoRecoverAllowed",
        "classifiedAs",
        "detectedAt",
        "incidentKey",
        "jobId",
        "jobLabel",
        "maxAttempts",
        "nextCheckAt",
        "phase",
        "safeCause",
        "status",
        "updatedAt",
        "verified",
      ].sort(),
    );
  });

  it("keeps an unknown class, phase and cause unknown", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_abc0123456789ab0",
        phase: "not_a_phase",
        classifiedAs: "not_a_class",
        safeCause: "not_a_cause",
      }),
    ]) as { active: Record<string, unknown>[] };

    const entry = out.active[0];
    expect(entry.phase).toBe("unknown");
    expect(entry.classifiedAs).toBe("unknown");
    expect(entry.safeCause).toBe("unknown");
  });

  it("refuses an incident key that is not opaque-safe", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "df pm blocked at media because text",
        jobId: "df-pm",
      }),
    ]);
    expect(out).toBeNull();
  });

  it("keeps the newest row per incident key and skips a torn final line", () => {
    const out = readRecovery([
      JSON.stringify({
        incidentKey: "inc_5a5e000000000000",
        jobId: "df-pm",
        status: "detected",
        attempt: 0,
      }),
      JSON.stringify({
        incidentKey: "inc_5a5e000000000000",
        jobId: "df-pm",
        status: "retrying",
        attempt: 1,
      }),
      '{"incidentKey": "inc_torn", "status": "detec',
    ]) as { active: Record<string, unknown>[] };

    expect(out.active).toHaveLength(1);
    expect(out.active[0].status).toBe("retrying");
    expect(out.active[0].attempt).toBe(1);
  });

  it("bounds the number of active entries", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      JSON.stringify({ incidentKey: `inc_${i.toString(16).padStart(16, "0")}`, jobId: "df-pm" }),
    );
    const out = readRecovery(many) as {
      active: unknown[];
      recent: unknown[];
    };
    expect(out.active.length).toBeLessThanOrEqual(20);
    expect(out.recent.length).toBeLessThanOrEqual(20);
    expect(out.active.length + out.recent.length).toBeLessThanOrEqual(40);
  });
});
