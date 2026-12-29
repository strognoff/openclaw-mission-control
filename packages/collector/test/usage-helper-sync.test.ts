import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The usage reader exists twice: once as a local helper the collector runs
 * on its own host, and once as a section inside the remote helper that the
 * SSH pull pipes over stdin.
 *
 * Both copies carry the same four aggregate statements. If they ever drift,
 * a host read over SSH would report different numbers from the same host
 * read locally — which would make the fleet aggregate meaningless and
 * would be very hard to notice, because both numbers look plausible.
 *
 * This test extracts the four SQL constants from both files and asserts
 * they are byte-identical.
 */

const LOCAL = fileURLToPath(
  new URL("../python/usage_readonly.py", import.meta.url),
);
const REMOTE = fileURLToPath(
  new URL("../python/remote_snapshot_readonly.py", import.meta.url),
);

const CONSTANTS = [
  "USAGE_QUARTER_AGGREGATE",
  "USAGE_MODEL_AGGREGATE",
  "USAGE_CALL_AGGREGATE",
  "USAGE_UNTIMED_COUNT",
];

/**
 * Pull one string constant out of a Python source file.
 *
 * The constants are written as parenthesised implicit string concatenations,
 * so the value is the concatenation of every quoted part in the assignment.
 */
function readConstant(source: string, name: string): string {
  const start = source.indexOf(name + " = (");
  if (start === -1) throw new Error("constant not found: " + name);
  const end = source.indexOf(")\n", start);
  if (end === -1) throw new Error("constant not terminated: " + name);
  const block = source.slice(start, end);
  const parts = block.match(/"([^"]*)"/g) ?? [];
  if (parts.length === 0) throw new Error("constant has no parts: " + name);
  return parts.map((part) => part.slice(1, -1)).join("");
}

/**
 * Every SQL statement in a Python source file.
 *
 * A statement is a run of quoted string literals that contains a SQL
 * keyword. Both helpers build their statements the same way, so this
 * catches any statement that would read a column the usage reader is not
 * allowed to read.
 */
function sqlStatements(source: string): string[] {
  const out: string[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length) {
      const joined = buffer.join("");
      if (/\b(SELECT|FROM|WHERE)\b/.test(joined)) out.push(joined);
      buffer = [];
    }
  };
  for (const line of source.split("\n")) {
    const parts = line.match(/"([^"]*)"/g);
    if (!parts) {
      flush();
      continue;
    }
    buffer.push(parts.map((part) => part.slice(1, -1)).join(""));
  }
  flush();
  return out;
}

describe("usage SQL stays identical in both helpers", () => {
  const local = readFileSync(LOCAL, "utf8");
  const remote = readFileSync(REMOTE, "utf8");

  for (const name of CONSTANTS) {
    it(name + " is byte-identical in the local and the remote helper", () => {
      const localValue = readConstant(local, name);
      const remoteValue = readConstant(remote, name);
      expect(localValue.length).toBeGreaterThan(0);
      expect(remoteValue).toBe(localValue);
    });
  }

  it("both helpers bound the model list and the agent store count the same way", () => {
    expect(local).toContain("MAX_MODELS = 20");
    expect(local).toContain("MAX_AGENT_DBS = 8");
    expect(remote).toContain("USAGE_MAX_MODELS = 20");
    expect(remote).toContain("USAGE_MAX_AGENT_DBS = 8");
  });

  it("neither helper ever selects a transcript, a prompt or a message body", () => {
    // The check is on the SQL itself, not on the prose: both helpers
    // describe in their docstring that they never read those columns.
    const forbidden = [
      "session_body",
      "transcript",
      "prompt",
      "message_body",
      "tool_payload",
      "messages_total",
      "tool_calls",
    ];
    for (const source of [local, remote]) {
      const statements = sqlStatements(source);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        for (const column of forbidden) {
          expect(statement).not.toContain(column);
        }
      }
    }
  });
});

