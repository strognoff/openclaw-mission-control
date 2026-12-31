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
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
} from "@openclaw-mc/shared";

const SCRIPT = fileURLToPath(
  new URL("../python/remote_snapshot_readonly.py", import.meta.url),
);
const source = readFileSync(SCRIPT, "utf8");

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
});
