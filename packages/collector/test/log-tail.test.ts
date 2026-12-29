import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, rename, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogTailReader } from "../src/log-tail.js";

let dir = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mc-logtail-"));
  file = join(dir, "openclaw-test.log");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("LogTailReader", () => {
  it("reads complete lines and stops at the last newline", async () => {
    await writeFile(file, "alpha\nbravo\ncharlie");
    const reader = new LogTailReader(file);
    const res = await reader.read();
    expect(res.lines).toEqual(["alpha", "bravo"]);
    expect(res.missing).toBe(false);
    expect(res.truncated).toBe(true);
  });

  it("holds back a partial line until it is complete", async () => {
    await writeFile(file, "one\ntwo");
    const reader = new LogTailReader(file);
    const first = await reader.read();
    expect(first.lines).toEqual(["one"]);

    await writeFile(file, "one\ntwo\nthree\n");
    const second = await reader.read();
    expect(second.lines).toEqual(["two", "three"]);
  });

  it("reads incrementally without re-reading history", async () => {
    await writeFile(file, "first\n");
    const reader = new LogTailReader(file);
    const first = await reader.read();
    expect(first.lines).toEqual(["first"]);
    expect(reader.position).toBe(6);

    await writeFile(file, "first\nsecond\n");
    const second = await reader.read();
    expect(second.lines).toEqual(["second"]);
    expect(second.rotated).toBe(false);
  });

  it("detects rotation to a new file", async () => {
    await writeFile(file, "old line\n");
    const reader = new LogTailReader(file);
    await reader.read();

    await rename(file, file + ".1");
    await writeFile(file, "new line\n");
    const res = await reader.read();
    expect(res.rotated).toBe(true);
    expect(res.lines).toEqual(["new line"]);
  });

  it("detects truncation in place", async () => {
    await writeFile(file, "one\ntwo\nthree\n");
    const reader = new LogTailReader(file);
    await reader.read();

    await truncate(file, 4);
    const res = await reader.read();
    expect(res.rotated).toBe(true);
  });

  it("reports a missing file instead of throwing", async () => {
    const reader = new LogTailReader(join(dir, "nope.log"));
    const res = await reader.read();
    expect(res.missing).toBe(true);
    expect(res.lines).toEqual([]);
  });

  it("caps the bytes read per poll", async () => {
    const payload = Array.from({ length: 200 }, (_, i) => "line-" + i).join("\n") + "\n";
    await writeFile(file, payload);
    const reader = new LogTailReader(file, { maxBytesPerRead: 32, maxLinesPerRead: 2 });
    const res = await reader.read();
    expect(res.bytesRead).toBeLessThanOrEqual(32);
    expect(res.lines.length).toBeLessThanOrEqual(2);
    expect(res.truncated).toBe(true);
  });

  it("caps the number of lines returned per poll", async () => {
    await writeFile(file, Array.from({ length: 50 }, (_, i) => "l" + i).join("\n") + "\n");
    const reader = new LogTailReader(file, { maxBytesPerRead: 65536, maxLinesPerRead: 5 });
    const res = await reader.read();
    expect(res.lines).toHaveLength(5);
    expect(res.truncated).toBe(true);
  });
});
