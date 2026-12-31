import { describe, expect, it } from "vitest";

import {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_RECENT,
  RECOVERY_CAUSES,
  RECOVERY_CLASSES,
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  normaliseRecoveryProgress,
  normaliseRecoverySummary,
  pickStrictBool,
  pickStrictUtcIso,
} from "./index.js";

const KEY = "inc_0123456789abcdef";
const KEY2 = "inc_fedcba9876543210";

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

describe("strict booleans", () => {
  it("a string is not a boolean", () => {
    expect(pickStrictBool("false")).toBe(false);
    expect(pickStrictBool("true")).toBe(false);
    expect(pickStrictBool("")).toBe(false);
    expect(pickStrictBool("yes")).toBe(false);
  });

  it("numbers and null are not booleans", () => {
    expect(pickStrictBool(1)).toBe(false);
    expect(pickStrictBool(0)).toBe(false);
    expect(pickStrictBool(null)).toBe(false);
    expect(pickStrictBool(undefined)).toBe(false);
    expect(pickStrictBool({})).toBe(false);
    expect(pickStrictBool([])).toBe(false);
  });

  it("only a real boolean true is true", () => {
    expect(pickStrictBool(true)).toBe(true);
    expect(pickStrictBool(false)).toBe(false);
  });

  it("the string \"false\" cannot assert verified", () => {
    const entry = normaliseRecoveryProgress(row({ verified: "false" }));
    expect(entry).not.toBeNull();
    expect(entry!.verified).toBe(false);
  });

  it("the string \"true\" cannot assert verified", () => {
    const entry = normaliseRecoveryProgress(row({ verified: "true" }));
    expect(entry).not.toBeNull();
    expect(entry!.verified).toBe(false);
  });

  it("a verified status without the verified flag is downgraded", () => {
    const entry = normaliseRecoveryProgress(row({ status: "verified", verified: false }));
    expect(entry).not.toBeNull();
    expect(entry!.status).toBe("classified");
    expect(entry!.verified).toBe(false);
  });

  it("a verified status with the verified flag is kept", () => {
    const entry = normaliseRecoveryProgress(row({ status: "verified", verified: true }));
    expect(entry).not.toBeNull();
    expect(entry!.status).toBe("verified");
    expect(entry!.verified).toBe(true);
  });

  it("the string \"true\" cannot produce a verified status either", () => {
    const entry = normaliseRecoveryProgress(row({ status: "verified", verified: "true" }));
    expect(entry!.status).toBe("classified");
    expect(entry!.verified).toBe(false);
  });
});

describe("strict UTC timestamps", () => {
  it("accepts a UTC instant", () => {
    expect(pickStrictUtcIso("2026-12-30T19:25:11Z")).toBe("2026-12-30T19:25:11.000Z");
    expect(pickStrictUtcIso("2026-12-30T19:25:11.250Z")).toBe("2026-12-30T19:25:11.250Z");
    expect(pickStrictUtcIso("2026-12-30T19:25:11+00:00")).toBe("2026-12-30T19:25:11.000Z");
  });

  it("refuses a date-only string", () => {
    expect(pickStrictUtcIso("2026-12-30")).toBeNull();
  });

  it("refuses a non-UTC offset", () => {
    expect(pickStrictUtcIso("2026-12-30T19:25:11+02:00")).toBeNull();
    expect(pickStrictUtcIso("2026-12-30T19:25:11-05:00")).toBeNull();
  });

  it("refuses a local time without an offset", () => {
    expect(pickStrictUtcIso("2026-12-30T19:25:11")).toBeNull();
    expect(pickStrictUtcIso("2026-12-30 19:25:11")).toBeNull();
  });

  it("refuses free-form dates", () => {
    expect(pickStrictUtcIso("30 Dec 2026")).toBeNull();
    expect(pickStrictUtcIso("yesterday")).toBeNull();
    expect(pickStrictUtcIso("2026/12/30")).toBeNull();
  });

  it("refuses non-strings", () => {
    expect(pickStrictUtcIso(1735591511)).toBeNull();
    expect(pickStrictUtcIso(null)).toBeNull();
    expect(pickStrictUtcIso({})).toBeNull();
  });

  it("an unparseable timestamp in a row becomes null, not a guess", () => {
    const entry = normaliseRecoveryProgress(row({ updatedAt: "not-a-date" }));
    expect(entry!.updatedAt).toBeNull();
  });
});

describe("allowlisted job labels", () => {
  it("uses the fixed label for an allowlisted id", () => {
    const entry = normaliseRecoveryProgress(row({ jobId: "df-pm" }));
    expect(entry!.jobLabel).toBe("Dark Brief · Recover video pipeline");
  });

  it("ignores a writer-supplied label entirely", () => {
    const entry = normaliseRecoveryProgress(
      row({ jobId: "df-pm", jobLabel: "Jane Doe jane@example.com /home/secret" }),
    );
    expect(entry!.jobLabel).toBe("Dark Brief · Recover video pipeline");
    expect(entry!.jobLabel).not.toContain("Jane");
    expect(entry!.jobLabel).not.toContain("@");
    expect(entry!.jobLabel).not.toContain("/");
  });

  it("drops the label for a job id that is not allowlisted", () => {
    const entry = normaliseRecoveryProgress(row({ jobId: "my-secret-lane" }));
    expect(entry!.jobId).toBeNull();
    expect(entry!.jobLabel).toBeNull();
  });

  it("a label on its own cannot survive without an allowlisted id", () => {
    const entry = normaliseRecoveryProgress(
      row({ jobId: undefined, jobLabel: "Jane Doe jane@example.com" }),
    );
    expect(entry!.jobLabel).toBeNull();
  });

  it("every allowlisted label is one of the fixed native labels", () => {
    const ids = ["df-am","df-lunch","df-midnight","df-pm","pv-am","pv-lunch","pv-midnight","pv-pm","linkedin-daily","bd-am","bd-pm"];
    for (const id of ids) {
      const entry = normaliseRecoveryProgress(row({ jobId: id }));
      expect(entry!.jobLabel).toBeTruthy();
      expect(entry!.jobLabel).not.toContain("@");
      expect(entry!.jobLabel).not.toContain("/");
    }
  });
});

describe("opaque incident keys", () => {
  it("accepts a digest-shaped key", () => {
    expect(normaliseRecoveryProgress(row())!.incidentKey).toBe(KEY);
  });

  it("refuses a key that is not a digest", () => {
    for (const bad of [
      "sk_live_abc123DEF",
      "jane@example.com",
      "https://example.com/x",
      "INC_0123456789ABCDEF",
      "inc_0123456789abcde",
      "inc_0123456789abcdefg",
      "inc_0123456789abcdeg",
    ]) {
      expect(normaliseRecoveryProgress(row({ incidentKey: bad }))).toBeNull();
    }
  });

  it("refuses a non-string key", () => {
    expect(normaliseRecoveryProgress(row({ incidentKey: 12345 }))).toBeNull();
    expect(normaliseRecoveryProgress(row({ incidentKey: null }))).toBeNull();
    expect(normaliseRecoveryProgress(row({ incidentKey: { a: 1 } }))).toBeNull();
  });
});

describe("active / recent split", () => {
  it("terminal statuses go to recent", () => {
    for (const status of ["verified", "requires_attention", "failed"] as const) {
      const s = normaliseRecoverySummary({
        active: [row({ status, verified: status === "verified" })],
        recent: [],
      });
      expect(s!.active).toHaveLength(0);
      expect(s!.recent).toHaveLength(1);
    }
  });

  it("in-flight statuses go to active", () => {
    for (const status of ["detected", "classified", "retrying"] as const) {
      const s = normaliseRecoverySummary({ active: [row({ status })], recent: [] });
      expect(s!.active).toHaveLength(1);
      expect(s!.recent).toHaveLength(0);
    }
  });

  it("the same incident is never on both lists", () => {
    const s = normaliseRecoverySummary({
      active: [row({ status: "retrying", updatedAt: "2026-12-30T19:00:00Z" })],
      recent: [row({ status: "verified", verified: true, updatedAt: "2026-12-29T19:00:00Z" })],
    });
    const keys = [...s!.active, ...s!.recent].map((e) => e.incidentKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("the newest actual timestamp wins for the same key", () => {
    const s = normaliseRecoverySummary({
      active: [
        row({ status: "detected", updatedAt: "2026-12-29T19:22:30Z" }),
        row({ status: "requires_attention", updatedAt: "2026-12-30T19:25:11Z" }),
      ],
      recent: [],
    });
    expect(s!.active).toHaveLength(0);
    expect(s!.recent).toHaveLength(1);
    expect(s!.recent[0].status).toBe("requires_attention");
  });

  it("a stale row does not overwrite a newer one", () => {
    const s = normaliseRecoverySummary({
      active: [
        row({ status: "requires_attention", updatedAt: "2026-12-30T19:25:11Z" }),
        row({ status: "detected", updatedAt: "2026-12-01T00:00:00Z" }),
      ],
      recent: [],
    });
    expect(s!.active).toHaveLength(0);
    expect(s!.recent).toHaveLength(1);
    expect(s!.recent[0].status).toBe("requires_attention");
  });

  it("an absent summary yields null, not an empty one", () => {
    expect(normaliseRecoverySummary({ active: [], recent: [] })).toBeNull();
    expect(normaliseRecoverySummary(null)).toBeNull();
    expect(normaliseRecoverySummary(undefined)).toBeNull();
    expect(normaliseRecoverySummary("nope")).toBeNull();
    expect(normaliseRecoverySummary([])).toBeNull();
  });

  it("an entry with no usable key is dropped entirely", () => {
    const s = normaliseRecoverySummary({ active: [row({ incidentKey: "bad key!" })], recent: [] });
    expect(s).toBeNull();
  });

  it("bounds active and recent", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      row({ incidentKey: "inc_" + i.toString(16).padStart(16, "0"), status: "retrying" }),
    );
    const s = normaliseRecoverySummary({ active: many, recent: [] });
    expect(s!.active.length).toBeLessThanOrEqual(MAX_RECOVERY_ACTIVE);
    expect(s!.active.length).toBe(MAX_RECOVERY_ACTIVE);
  });
});

describe("secrets and PII cannot travel in whitelisted fields", () => {
  const hostile = [
    "ya29.a0AfH6SMBsk-FAKE-TOKEN",
    "jane.doe@example.com",
    "/home/cechinel/.openclaw/workspace/state/recovery/journal.jsonl",
    "Traceback (most recent call last): RuntimeError",
    "https://youtu.be/abc123",
    "sk-proj-AAAA",
  ];

  it("hostile text in a label field never reaches the output", () => {
    for (const hostileText of hostile) {
      const entry = normaliseRecoveryProgress(
        row({ jobId: "df-pm", jobLabel: hostileText, errorText: hostileText, detail: hostileText }),
      );
      const serialised = JSON.stringify(entry);
      expect(serialised).not.toContain(hostileText);
      expect(serialised).not.toContain("Traceback");
      expect(serialised).not.toContain("ya29.");
      expect(serialised).not.toContain("@example.com");
      expect(serialised).not.toContain("/home/");
      expect(serialised).not.toContain("youtu.be");
    }
  });

  it("the output carries only the allowed field set", () => {
    const entry = normaliseRecoveryProgress(row());
    expect(Object.keys(entry!).sort()).toEqual([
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
    ]);
  });

  it("unknown values stay unknown and are never upgraded", () => {
    const entry = normaliseRecoveryProgress(
      row({ phase: "not_a_phase", classifiedAs: "not_a_class", safeCause: "not_a_cause" }),
    );
    expect(entry!.phase).toBe("unknown");
    expect(entry!.classifiedAs).toBe("unknown");
    expect(entry!.safeCause).toBe("unknown");
  });

  it("an unknown status degrades to detected, not to success", () => {
    const entry = normaliseRecoveryProgress(row({ status: "totally_made_up" }));
    expect(entry!.status).toBe("detected");
  });

  it("the vocabularies are unchanged", () => {
    expect([...RECOVERY_STATUSES]).toEqual([
      "detected","classified","retrying","verified","requires_attention","failed",
    ]);
    expect([...RECOVERY_PHASES]).toEqual([
      "unknown","plan","media","render","upload","publish","deliver",
      // Peer lanes report maintenance, calendar, backup, verify and
      // thumbnail work, so those phases are part of the closed
      // vocabulary. The list is still closed: nothing else is accepted.
      "maintenance","calendar","backup","verify","thumbnail",
    ]);
    expect([...RECOVERY_CLASSES]).toEqual([
      "unknown","transient","provider","rate","admission","data","validation","auth","permanent",
    ]);
    expect([...RECOVERY_CAUSES]).toEqual([
      "unknown","resume_from_artifact","retry_same_stage","await_credentials","await_input","await_capacity","hold_for_review",
    ]);
  });

  it("bounds are respected", () => {
    expect(MAX_RECOVERY_ACTIVE).toBe(20);
    expect(MAX_RECOVERY_RECENT).toBe(20);
  });
});
