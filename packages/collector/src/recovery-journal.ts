/**
 * OpenClaw Mission Control — collector: recovery journal reader.
 *
 * Reads a lane’s recovery journal (JSON lines) and turns it into the
 * bounded summary the dashboard shows.
 *
 * Why a file read and not a call
 * ------------------------------
 * The collector is passive. It reads what the lane already wrote. It
 * never starts a recovery, never asks a model anything and never polls
 * anything extra — this read happens inside the poll the collector
 * already performs, as one more section of the same snapshot.
 *
 * The privacy boundary
 * --------------------
 * The journal is already written with closed-vocabulary fields only
 * (see the lane’s recovery engine). This reader re-validates every
 * value against the shared vocabulary rather than trusting the file:
 * a journal that has been edited, truncated or written by an older
 * version degrades to "unknown" or drops the entry, it never forwards
 * an unrecognised value into the dashboard.
 *
 * A torn final line (a crash mid-append) is skipped, not fatal.
 *
 * The file boundary
 * ----------------
 * The journal is read with a bounded, regular-file-only procedure:
 *  - the path must resolve to a REGULAR file (no symlink, no fifo, no
 *    device, no directory). A symlink is refused outright rather than
 *    followed, so the reader cannot be redirected at a socket, a pipe or
 *    a device node.
 *  - the open itself is NON-BLOCKING. This matters: opening a FIFO for
 *    reading BLOCKS until a writer opens it, so a FIFO planted at the
 *    journal path would hang the collector's poll forever. O_NONBLOCK
 *    makes that open return immediately (with no writer it fails with
 *    ENXIO), so the reader refuses it and moves on. Verified by a test
 *    that creates a real FIFO with no writer and asserts the read
 *    returns within a bounded timeout.
 *  - the size is checked BEFORE reading, and the read is hard-capped at
 *    MAX_JOURNAL_BYTES so a file that grows between stat and read
 *    cannot blow the budget.
 *  - only the TAIL of the file is parsed, and at most MAX_JOURNAL_ROWS
 *    rows are considered, so the newest rows are the ones kept.
 */

import { open } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";

import {
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  normaliseRecoverySummary,
} from "@openclaw-mc/shared";
import type { RecoverySummary } from "@openclaw-mc/shared";

/** Cap on how many bytes of the journal are read. */
export const MAX_JOURNAL_BYTES = 256 * 1024;

/** Cap on how many rows are parsed. */
export const MAX_JOURNAL_ROWS = 500;

/**
 * Cap on how many MALFORMED lines are examined.
 *
 * A journal that is mostly garbage must not be able to make the reader
 * work for the whole file: the malformed-line budget is counted
 * separately from the row budget, so a file of 500 broken lines is
 * abandoned quickly rather than parsed to the end.
 */
export const MAX_JOURNAL_MALFORMED = 200;

/**
 * How the reader gets at the file.
 *
 * The default implementation opens the path with O_NOFOLLOW so a symlink
 * is refused by the kernel, then confirms via fstat that the handle
 * refers to a regular file. Tests inject a fake.
 *
 * O_NONBLOCK is required, not optional: without it the open on a FIFO
 * waits for a writer that may never come.
 */
export interface RecoveryJournalOptions {
  /** Absolute path of the journal file. */
  path: string;
  /**
   * Injectable byte reader (tests).
   *
   * Returns the raw bytes of the file, or null when the file is
   * unusable (missing, not a regular file, symlink, too large,
   * unreadable).
   */
  readBytes?: (path: string) => Promise<Buffer | null>;
}

export interface ParsedRecoveryJournal {
  /** The newest row for each incident key, in first-seen order. */
  rows: Record<string, unknown>[];
  /** Rows that could not be parsed, and how many. */
  skipped: number;
}

/**
 * Read the tail of a regular file, hard-capped.
 *
 * Returns null when the file cannot be read safely. "Cannot read" is
 * deliberately distinct from "empty": a missing journal simply means the
 * lane has nothing to report.
 */
async function readRegularFileTail(
  path: string,
  maxBytes: number,
): Promise<Buffer | null> {
  let handle: FileHandle | null = null;
  try {
    // O_NOFOLLOW: a symlink at this path is an ERROR, not a redirect. The
    // string form ("r") does not set it, so the numeric flag is required.
    //
    // O_NONBLOCK: opening a FIFO for reading blocks until a writer opens
    // it. With no writer the open would hang forever, so the collector's
    // poll would never return. The non-blocking open fails immediately
    // instead, and the fstat below refuses it anyway.
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    const stats = await handle.stat();
    // Regular files only. A fifo, socket, device or directory is refused.
    if (!stats.isFile()) return null;
    if (stats.size <= 0) return Buffer.alloc(0);
    if (stats.size > maxBytes) {
      // Read only the tail: the newest rows are the ones that matter.
      const start = stats.size - maxBytes;
      const buffer = Buffer.allocUnsafe(stats.size - start);
      const read = await handle.read(buffer, 0, buffer.length, start);
      return buffer.subarray(0, read.bytesRead);
    }
    const buffer = Buffer.allocUnsafe(stats.size);
    const read = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read.bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Parse a journal file into per-incident rows.
 *
 * Exported for tests. Returns an empty list when the file is missing:
 * a lane that has never had a recovery simply has no recovery block.
 */
export async function parseRecoveryJournal(
  options: RecoveryJournalOptions,
): Promise<ParsedRecoveryJournal> {
  const readBytes =
    options.readBytes ??
    ((p: string) => readRegularFileTail(p, MAX_JOURNAL_BYTES));

  let raw: Buffer | null;
  try {
    raw = await readBytes(options.path);
  } catch {
    return { rows: [], skipped: 0 };
  }
  if (raw === null) return { rows: [], skipped: 0 };

  // Hard byte cap, applied to whatever the reader returned. A reader that
  // hands back more than the budget cannot get it parsed.
  const bounded =
    raw.length > MAX_JOURNAL_BYTES
      ? raw.subarray(raw.length - MAX_JOURNAL_BYTES)
      : raw;

  let text: string;
  try {
    text = bounded.toString("utf8");
  } catch {
    return { rows: [], skipped: 0 };
  }

  const lines = text.split("\n");
  const seen = new Map<string, Record<string, unknown>>();
  let skipped = 0;
  let parsedRows = 0;
  let malformed = 0;

  // Walk BACKWARD so the newest rows are seen first. Once the row cap is
  // reached, the remaining older rows are ignored — the cap bounds the
  // work, not the file.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (parsedRows >= MAX_JOURNAL_ROWS) break;
    // The malformed-line budget is a separate bound: a file that is
    // mostly unparseable is abandoned rather than walked to the end.
    if (malformed >= MAX_JOURNAL_MALFORMED) break;
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // A torn line (the last line of a crashed append, or the first line
      // of a tail that started mid-record) is skipped, not fatal.
      skipped += 1;
      malformed += 1;
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      skipped += 1;
      malformed += 1;
      continue;
    }
    const row = parsed as Record<string, unknown>;
    const key = typeof row.incidentKey === "string" ? row.incidentKey : null;
    if (!key) {
      skipped += 1;
      continue;
    }
    parsedRows += 1;
    // The newest row for a key wins: a later row is a later state. Because
    // we walk backward, the first row we see for a key IS the newest.
    if (!seen.has(key)) seen.set(key, row);
  }

  // Restore first-seen order (oldest key first) for stable output.
  const rows = [...seen.entries()].reverse().map(([, row]) => row);
  return { rows, skipped };
}

/**
 * Read the journal and produce the bounded summary.
 *
 * Returns null when there is nothing to show, so the snapshot simply
 * omits the recovery block rather than carrying an empty one.
 */
export async function readRecoverySummary(
  options: RecoveryJournalOptions,
): Promise<RecoverySummary | null> {
  const { rows } = await parseRecoveryJournal(options);
  if (rows.length === 0) return null;

  const summary = normaliseRecoverySummary({ active: rows, recent: [] });
  if (!summary) return null;
  if (summary.active.length === 0 && summary.recent.length === 0) return null;
  return summary;
}

export { RECOVERY_PHASES, RECOVERY_STATUSES };
