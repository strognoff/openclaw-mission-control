/**
 * Mission Control — shared: recovery normalisation tests.
 *
 * The normaliser is the privacy boundary on both sides of the host. It
 * runs on the collector (inbound) and on the API (outbound), so a value
 * cannot mean one thing in the payload and another in the database.
 *
 * What is tested here:
 *   - only closed-vocabulary values survive
 *   - unknown values become "unknown", never a guess
 *   - unidentifiable entries are dropped rather than displayed
 *   - list lengths and field lengths are bounded
 *   - free text never survives
 */

import { describe, expect, it } from "vitest";

import {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_LABEL,
  normaliseRecoveryProgress,
  normaliseRecoverySummary,
} from "./recovery-normalise.js";
import {
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  normaliseIncidentKey,
} from "./recovery.js";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    incidentKey: "inc_abc1230123456789",
    jobId: "df-pm",
    phase: "media",
    status: "classified",
    classifiedAs: "validation",
    safeCause: "hold_for_review",
    attempt: 1,
    maxAttempts: 3,
    detectedAt: "2023-11-14T22:13:20.000Z",
    updatedAt: "2023-11-14T22:13:20.100Z",
    nextCheckAt: null,
    autoRecoverAllowed: false,
    verified: false,
    ...overrides,
  };
}

describe("normaliseIncidentKey", () => {
  it("accepts an opaque key", () => {
    expect(normaliseIncidentKey("inc_abc123")).toBe("inc_abc123");
  });

  it("rejects a key with free text in it", () => {
    expect(normaliseIncidentKey("df pm blocked at media because text")).toBeNull();
  });

  it("rejects an empty key", () => {
    expect(normaliseIncidentKey("")).toBeNull();
    expect(normaliseIncidentKey(null)).toBeNull();
  });
});

describe("normaliseRecoveryProgress", () => {
  it("keeps a well-formed entry", () => {
    const out = normaliseRecoveryProgress(entry());
    expect(out).not.toBeNull();
    expect(out?.status).toBe("classified");
    expect(out?.phase).toBe("media");
    expect(out?.attempt).toBe(1);
  });

  it("falls back to the first lifecycle state for an unknown status", () => {
    // "detected" is where a recovery legitimately starts, so an
    // unrecognised status degrades to the start of the lifecycle rather
    // than to a value that is not in the vocabulary at all.
    const out = normaliseRecoveryProgress(entry({ status: "totally_made_up" }));
    expect(out?.status).toBe("detected");
    expect((RECOVERY_STATUSES as readonly string[])).toContain(out?.status);
  });

  it("turns an unknown phase into unknown", () => {
    // Phase, class and cause all have an explicit "unknown" member, so
    // an unrecognised value is displayed as unknown - never guessed.
    const out = normaliseRecoveryProgress(entry({ phase: "not_a_phase" }));
    expect(out?.phase).toBe("unknown");
    expect((RECOVERY_PHASES as readonly string[])).toContain(out?.phase);
  });

  it("turns an unknown class and cause into unknown", () => {
    const out = normaliseRecoveryProgress(
      entry({ classifiedAs: "made_up_class", safeCause: "made_up_cause" }),
    );
    expect(out?.classifiedAs).toBe("unknown");
    expect(out?.safeCause).toBe("unknown");
  });

  it("drops an entry with no incident key", () => {
    expect(normaliseRecoveryProgress(entry({ incidentKey: "" }))).toBeNull();
    expect(normaliseRecoveryProgress(entry({ incidentKey: null }))).toBeNull();
  });

  it("never keeps free text", () => {
    const out = normaliseRecoveryProgress(
      entry({ rawError: "Traceback at /home/x.py", note: "sk-live-secret" }),
    );
    const serialised = JSON.stringify(out);
    expect(serialised).not.toContain("Traceback");
    expect(serialised).not.toContain("/home/x.py");
    expect(serialised).not.toContain("sk-live");
  });

  it("bounds the job label length", () => {
    const out = normaliseRecoveryProgress(entry({ jobLabel: "y".repeat(500) }));
    expect((out?.jobLabel ?? "").length).toBeLessThanOrEqual(MAX_RECOVERY_LABEL);
  });

  it("refuses an entry whose attempt counter is out of range", () => {
    // An out-of-range counter means the writer is not speaking the
    // contract. Silently nulling the counter would leave the incident
    // on the board looking healthy, so the WHOLE entry is refused.
    expect(normaliseRecoveryProgress(entry({ attempt: -5 }))).toBeNull();
    expect(normaliseRecoveryProgress(entry({ attempt: 100000 }))).toBeNull();
  });

  it("drops a malformed timestamp instead of repairing it", () => {
    const out = normaliseRecoveryProgress(entry({ detectedAt: "not-a-date" }));
    expect(out?.detectedAt).toBeNull();
  });

  it("only marks a recovery verified when the owner asserted it", () => {
    const out = normaliseRecoveryProgress(entry({ status: "verified" }));
    // Status alone is not proof. "verified" in the status field without
    // the owner's verified flag must not read as "confirmed published".
    expect(out?.verified).toBe(false);
    const asserted = normaliseRecoveryProgress(
      entry({ status: "verified", verified: true }),
    );
    expect(asserted?.verified).toBe(true);
  });

  it("defaults autoRecoverAllowed to false for an unknown class", () => {
    const out = normaliseRecoveryProgress(entry({ classifiedAs: "unknown" }));
    expect(out?.autoRecoverAllowed).toBe(false);
  });
});

describe("normaliseRecoverySummary", () => {
  it("returns null for a non-object", () => {
    expect(normaliseRecoverySummary(null)).toBeNull();
    expect(normaliseRecoverySummary("nope")).toBeNull();
    expect(normaliseRecoverySummary(42)).toBeNull();
  });

  it("returns null for an empty object", () => {
    // "Nothing to report" and "something we could not read" are the same
    // answer on purpose: the dashboard must not claim to know about a
    // recovery it cannot see.
    expect(normaliseRecoverySummary({})).toBeNull();
  });

  it("bounds the active list", () => {
    const many = Array.from({ length: MAX_RECOVERY_ACTIVE + 25 }, (_, i) =>
      entry({ incidentKey: "inc_" + i.toString(16).padStart(16, "0") }),
    );
    const out = normaliseRecoverySummary({ active: many, recent: [] });
    expect(out?.active.length).toBeLessThanOrEqual(MAX_RECOVERY_ACTIVE);
  });

  it("separates verified entries into recent", () => {
    const out = normaliseRecoverySummary({
      active: [entry({ incidentKey: "inc_aaaaaaaaaaaaaaaa" })],
      recent: [entry({ incidentKey: "inc_bbbbbbbbbbbbbbbb", status: "verified", verified: true })],
    });
    expect(out?.active.some((e) => e.incidentKey === "inc_bbbbbbbbbbbbbbbb")).toBe(false);
    expect(out?.recent.some((e) => e.incidentKey === "inc_bbbbbbbbbbbbbbbb")).toBe(true);
  });
});
