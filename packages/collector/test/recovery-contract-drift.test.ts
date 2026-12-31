/**
 * Contract-drift guard: the shared TypeScript vocabularies and the
 * Python reader's vocabularies must stay identical.
 *
 * The recovery data is produced by Python on each bot host and consumed
 * by TypeScript in the dashboard. The two sides each carry their own copy
 * of the closed vocabularies, because neither side imports the other.
 * That makes silent drift the obvious failure mode: the Python side
 * accepts a value the TypeScript side would then reject, and the entry
 * disappears from the dashboard with no error anywhere.
 *
 * This test reads the Python source and compares the tuples directly, so
 * a change on one side that is not mirrored on the other fails here.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  RECOVERY_CAUSES,
  RECOVERY_CLASSES,
  RECOVERY_JOB_IDS,
  RECOVERY_JOB_LABELS,
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
} from "@openclaw-mc/shared";

const SCRIPT = fileURLToPath(
  new URL("../python/remote_snapshot_readonly.py", import.meta.url),
);
const source = readFileSync(SCRIPT, "utf8");

/** The shared TypeScript source, for the digest-shape comparison. */
const source_ts = readFileSync(
  fileURLToPath(new URL("../../shared/src/recovery-allowlist.ts", import.meta.url)),
  "utf8",
);

/** The peer schema document Orion hands to the other three bots. */
const DOC = fileURLToPath(
  new URL("../../../docs/recovery-schema.md", import.meta.url),
);

/** Pull a python tuple constant out of the source as a list of strings. */
function pythonTuple(name: string): string[] {
  const match = source.match(new RegExp(name + " = \\(([\\s\\S]*?)\\n\\)"));
  if (!match) throw new Error("python tuple not found: " + name);
  return [...match[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

describe("recovery vocabulary contract", () => {
  it("statuses match the python reader", () => {
    expect(pythonTuple("RECOVERY_STATUSES").sort()).toEqual(
      [...RECOVERY_STATUSES].sort(),
    );
  });

  it("phases match the python reader", () => {
    expect(pythonTuple("RECOVERY_PHASES").sort()).toEqual(
      [...RECOVERY_PHASES].sort(),
    );
  });

  it("classes match the python reader", () => {
    expect(pythonTuple("RECOVERY_CLASSES").sort()).toEqual(
      [...RECOVERY_CLASSES].sort(),
    );
  });

  it("causes match the python reader", () => {
    expect(pythonTuple("RECOVERY_CAUSES").sort()).toEqual(
      [...RECOVERY_CAUSES].sort(),
    );
  });

  it("the job allowlist matches the python reader", () => {
    const pyIds = pythonTuple("RECOVERY_JOB_IDS");
    expect(pyIds.sort()).toEqual([...RECOVERY_JOB_IDS].sort());
  });

  it("the job labels match the python reader", () => {
    const block = source.match(
      /RECOVERY_JOB_LABELS = \{([\s\S]*?)\n\}/,
    );
    if (!block) throw new Error("python job label map not found");
    const pyLabels: Record<string, string> = {};
    for (const m of block[1].matchAll(/"([^"]+)":\s*"([^"]+)"/g)) {
      pyLabels[m[1]] = m[2];
    }
    expect(pyLabels).toEqual(RECOVERY_JOB_LABELS);
  });

  it("the incident digest shape matches the python reader", () => {
    const ts = source_ts.match(
      /RECOVERY_INCIDENT_DIGEST_RE = \/\^(.*?)\$\//,
    );
    const py = source.match(
      /_RECOVERY_DIGEST_RE = re\.compile\(r"\^(.*?)\$"\)/,
    );
    if (!ts || !py) throw new Error("digest regex not found on one side");
    expect(py[1]).toBe(ts[1]);
  });
});

describe("the peer schema document", () => {
  it("agrees with the shipped contract", () => {
    // The document is what Orion hands to the other three bots. If it
    // drifts from the code, a peer writes to a contract that is not the
    // one being enforced.
    const doc = readFileSync(DOC, "utf8");
    for (const id of RECOVERY_JOB_IDS) {
      expect(doc).toContain(`\`${id}\``);
      expect(doc).toContain(RECOVERY_JOB_LABELS[id]);
    }
    for (const value of RECOVERY_STATUSES) expect(doc).toContain(value);
    for (const value of RECOVERY_PHASES) expect(doc).toContain(value);
    for (const value of RECOVERY_CLASSES) expect(doc).toContain(value);
    for (const value of RECOVERY_CAUSES) expect(doc).toContain(value);
  });
});
