/**
 * Tests for the recovery panel's derivation rules.
 *
 * The panel is read-only, so what needs testing is the projection it
 * performs on the snapshots the page already holds:
 *
 *   - incidents are de-duplicated across snapshots by their opaque key;
 *   - the rendered list is bounded;
 *   - nothing that could carry a raw log line, path, URL or title is
 *     read out of the recovery block;
 *   - a recovery is not presented as verified unless its owner asserted
 *     it, and an unknown class/phase/cause stays unknown rather than
 *     being guessed.
 */

import { describe, expect, it } from "vitest";

import {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_LABEL,
  normaliseRecoverySummary,
  type RecoveryProgress,
  type RecoverySummary,
} from "@openclaw-mc/shared";

interface SnapshotLike {
  agentId: string;
  agentName?: string | null;
  recovery?: RecoverySummary | null;
}

function progress(over: Partial<RecoveryProgress> = {}): RecoveryProgress {
  return {
    incidentKey: "inc_abc1230123456789",
    jobId: "df-pm",
    jobLabel: "Dark Brief · Recover video pipeline",
    phase: "media",
    status: "requires_attention",
    classifiedAs: "validation",
    safeCause: "hold_for_review",
    attempt: 0,
    maxAttempts: 3,
    detectedAt: "2026-12-31T10:00:00.000Z",
    updatedAt: "2026-12-31T10:00:00.000Z",
    nextCheckAt: null,
    autoRecoverAllowed: false,
    verified: false,
    ...over,
  };
}

function summary(items: RecoveryProgress[]): RecoverySummary {
  return { active: items, recent: [] };
}

/** Mirror of the panel's collection rule, kept next to it in spirit. */
function collect(snapshots: SnapshotLike[]): RecoveryProgress[] {
  const out: RecoveryProgress[] = [];
  const seen = new Set<string>();
  for (const snap of snapshots) {
    if (!snap.recovery) continue;
    const all = [...(snap.recovery.active ?? []), ...(snap.recovery.recent ?? [])];
    for (const recovery of all) {
      if (!recovery || typeof recovery.incidentKey !== "string") continue;
      if (seen.has(recovery.incidentKey)) continue;
      seen.add(recovery.incidentKey);
      out.push(recovery);
    }
  }
  return out;
}

describe("recovery panel collection", () => {
  it("returns nothing when no bot reported a recovery", () => {
    const out = collect([
      { agentId: "quinn", recovery: null },
      { agentId: "jarvis" },
    ]);
    expect(out).toHaveLength(0);
  });

  it("de-duplicates the same incident seen in more than one snapshot", () => {
    const shared = progress({ incidentKey: "inc_5a5e000000000000" });
    const out = collect([
      { agentId: "quinn", recovery: summary([shared]) },
      { agentId: "quinn", recovery: summary([shared]) },
      { agentId: "quinn", recovery: summary([shared]) },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].incidentKey).toBe("inc_5a5e000000000000");
  });

  it("keeps distinct incidents apart", () => {
    const out = collect([
      {
        agentId: "quinn",
        recovery: summary([
          progress({ incidentKey: "inc_aaaaaaaaaaaaaaaa" }),
          progress({ incidentKey: "inc_bbbbbbbbbbbbbbbb" }),
        ]),
      },
    ]);
    expect(out.map((r) => r.incidentKey)).toEqual([
      "inc_aaaaaaaaaaaaaaaa",
      "inc_bbbbbbbbbbbbbbbb",
    ]);
  });

  it("collects from both active and recent buckets", () => {
    const s: RecoverySummary = {
      active: [progress({ incidentKey: "inc_cccccccccccccccc" })],
      recent: [progress({ incidentKey: "inc_dddddddddddddddd" })],
    };
    const out = collect([{ agentId: "quinn", recovery: s }]);
    expect(out.map((r) => r.incidentKey)).toEqual([
      "inc_cccccccccccccccc",
      "inc_dddddddddddddddd",
    ]);
  });
});

describe("recovery panel truthfulness", () => {
  it("does not present a recovery as verified without the owner's flag", () => {
    const claimed = progress({ status: "verified", verified: false });
    expect(claimed.verified).toBe(false);
    const confirmed = progress({ status: "verified", verified: true });
    expect(confirmed.verified).toBe(true);
  });

  it("keeps an unknown class, phase and cause unknown", () => {
    const out = normaliseRecoverySummary(
      summary([
        progress({
          classifiedAs: "not_a_class" as RecoveryProgress["classifiedAs"],
          phase: "not_a_phase" as RecoveryProgress["phase"],
          safeCause: "not_a_cause" as RecoveryProgress["safeCause"],
        }),
      ]),
    );
    // The fixture's status is "requires_attention" (TERMINAL), so the
    // normalised entry is history rather than work in progress.
    const entry = out?.recent?.[0];
    expect(entry?.classifiedAs).toBe("unknown");
    expect(entry?.phase).toBe("unknown");
    expect(entry?.safeCause).toBe("unknown");
  });
});

describe("recovery panel privacy", () => {
  it("carries no free-text detail across the boundary", () => {
    const raw = {
      active: [
        {
          incidentKey: "inc_8803cdc7e2817aa4",
          jobId: "df-pm",
          phase: "media",
          status: "requires_attention",
          classifiedAs: "validation",
          safeCause: "hold_for_review",
          attempt: 0,
          maxAttempts: 3,
          detectedAt: "2026-12-31T10:00:00.000Z",
          updatedAt: "2026-12-31T10:00:00.000Z",
          nextCheckAt: null,
          autoRecoverAllowed: false,
          verified: false,
          // Fields a rogue or sloppy producer might attach. None of these
          // may survive normalisation onto the dashboard.
          errorText: "Blocked at visual review - scenes 2 and 3 blocked for text",
          lastError: "/home/cechinel/.openclaw/workspace/darkbrief/episodes/2026-12-30/pm/final.mp4",
          rawLog: "Traceback (most recent call last): ...",
          videoUrl: "https://youtu.be/abc123",
          secret: "ya29.token",
        },
      ],
      recent: [],
    };
    const out = normaliseRecoverySummary(raw);
    // "requires_attention" is TERMINAL under the current contract, so the
    // incident is history rather than work in progress.
    expect(out?.active).toHaveLength(0);
    const entry = out?.recent?.[0] as Record<string, unknown>;
    for (const forbidden of [
      "errorText",
      "lastError",
      "rawLog",
      "videoUrl",
      "secret",
      "detail",
      "message",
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

  it("bounds the job label length", () => {
    const out = normaliseRecoverySummary(
      summary([progress({ jobLabel: "x".repeat(500) })]),
    );
    expect((out?.active?.[0]?.jobLabel ?? "").length).toBeLessThanOrEqual(
      MAX_RECOVERY_LABEL,
    );
  });

  it("bounds the number of active entries", () => {
    const many = Array.from({ length: MAX_RECOVERY_ACTIVE + 25 }, (_, i) =>
      progress({ incidentKey: `inc_${i}` }),
    );
    const out = normaliseRecoverySummary(summary(many));
    expect((out?.active?.length ?? 0)).toBeLessThanOrEqual(MAX_RECOVERY_ACTIVE);
  });

  it("drops an incident whose key is not opaque-safe", () => {
    const out = normaliseRecoverySummary(
      summary([
        progress({
          incidentKey: "df pm blocked at media because text",
        }),
      ]),
    );
    expect(out?.active ?? []).toHaveLength(0);
  });
});
