import { describe, it, expect } from "vitest";
import {
  categorise,
  fingerprint,
  normaliseForFingerprint,
  parseLogLine,
  summariseLogLines,
  MAX_LOG_GROUPS,
} from "../src/log-summary.js";

describe("log reduction", () => {
  it("never returns message text", () => {
    const secret = "user jeff@example.com asked about invoice 4242";
    const out = summariseLogLines([secret]);
    const serialised = JSON.stringify(out);
    expect(serialised).not.toContain("jeff@example.com");
    expect(serialised).not.toContain("invoice 4242");
    expect(out[0]).not.toHaveProperty("message");
    expect(Object.keys(out[0]!).sort()).toEqual([
      "category",
      "count",
      "fingerprint",
      "firstAt",
      "lastAt",
      "level",
    ]);
  });

  it("fingerprints are stable across volatile parts of a message", () => {
    const a = "request 12 failed for run 550e8400-e29b-41d4-a716-446655440000";
    const b = "request 987 failed for run 660e8400-e29b-41d4-a716-446655440111";
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).toMatch(/^[0-9a-f]{12}$/);
    expect(fingerprint("something else")).not.toBe(fingerprint(a));
  });

  it("normalises ids, hex blobs and numbers", () => {
    const normalised = normaliseForFingerprint("id 550e8400-e29b-41d4-a716-446655440000 code 41");
    expect(normalised).toContain("<uuid>");
    expect(normalised).toContain("<n>");
  });

  it("classifies into the fixed category allowlist", () => {
    expect(categorise("invalid_grant: Token has been expired or revoked")).toBe("auth");
    expect(categorise("ETIMEDOUT while calling upstream")).toBe("timeout");
    expect(categorise("429 too many requests")).toBe("ratelimit");
    expect(categorise("ECONNREFUSED 127.0.0.1:8788")).toBe("network");
    expect(categorise("insufficient credit for model quota")).toBe("quota");
    expect(categorise("a perfectly ordinary sentence")).toBe("other");
  });

  it("parses the gateway json log shape", () => {
    const line = JSON.stringify({
      time: Date.parse("2026-12-29T10:00:00Z"),
      level: 50,
      msg: "Something broke",
      _meta: { logLevelName: "ERROR" },
    });
    const parsed = parseLogLine(line);
    expect(parsed?.level).toBe("ERROR");
    expect(parsed?.message).toBe("Something broke");
    expect(parsed?.at).toBe("2026-12-29T10:00:00.000Z");
  });

  it("degrades gracefully on plain text lines", () => {
    const parsed = parseLogLine("2026-12-29 plain warning text");
    expect(parsed?.level).toBe("INFO");
    expect(parsed?.message).toBe("2026-12-29 plain warning text");
    expect(parseLogLine("   ")).toBeNull();
  });

  it("groups repeated lines and counts them", () => {
    const out = summariseLogLines([
      "invalid_grant: Token has been expired or revoked",
      "invalid_grant: Token has been expired or revoked",
      "ECONNREFUSED 127.0.0.1:8788",
    ]);
    expect(out).toHaveLength(2);
    const auth = out.find((g) => g.category === "auth")!;
    expect(auth.count).toBe(2);
  });

  it("caps the number of groups", () => {
    // 70 distinct two-letter tokens, so every line fingerprints differently.
    const lines = Array.from({ length: MAX_LOG_GROUPS + 30 }, (_, i) =>
      String.fromCharCode(97 + (i % 26)) +
        String.fromCharCode(97 + Math.floor(i / 26)) +
        " failure mode occurred",
    );
    const out = summariseLogLines(lines);
    expect(out.length).toBeLessThanOrEqual(MAX_LOG_GROUPS);
    expect(out.length).toBe(MAX_LOG_GROUPS);
  });

  it("honours a smaller explicit group cap", () => {
    const lines = ["alpha failure", "bravo failure", "charlie failure", "delta failure"];
    expect(summariseLogLines(lines, { maxGroups: 3 })).toHaveLength(3);
  });
});
