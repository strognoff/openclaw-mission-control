/**
 * OpenClaw Mission Control — collector: recovery journal reader.
 *
 * Reads a lane's recovery journal (JSON lines) and turns it into the
 * bounded summary the dashboard shows.
 *
 * Why a file read and not a call
 * ------------------------------
 * The collector is passive. It reads what the lane already wrote. It
 * never starts a recovery, never asks a model anything and never polls
 * anything extra - this read happens inside the poll the collector
 * already performs, as one more section of the same snapshot.
 *
 * The privacy boundary
 * --------------------
 * The journal is already written with closed-vocabulary fields only
 * (see the lane's recovery engine). This reader re-validates every
 * value against the shared vocabulary rather than trusting the file:
 * a journal that has been edited, truncated or written by an older
 * version degrades to "unknown" or drops the entry, it never forwards
 * an unrecognised value into the dashboard.
 *
 * A torn final line (a crash mid-append) is skipped, not fatal.
 */

import { readFile } from "node:fs/promises";

import {
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  normaliseRecoverySummary,
} from "@openclaw-mc/shared";
import type { RecoverySummary } from "@openclaw-mc/shared";

/** Cap on how much of the journal is read. */
export const MAX_JOURNAL_BYTES = 512 * 1024;

/** Cap on how many rows are parsed. */
export const MAX_JOURNAL_ROWS = 500;

export interface RecoveryJournalOptions {
  /** Absolute path of the journal file. */
  path: string;
  /** Injectable file read (tests). */
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
}

export interface ParsedRecoveryJournal {
  /** The newest row for each incident key, in first-seen order. */
  rows: Record<string, unknown>[];
  /** Rows that could not be parsed, and how many. */
  skipped: number;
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
  const read = options.readFile ?? ((p: string, e: "utf8") => readFile(p, e));
  let raw: string;
  try {
    raw = await read(options.path, "utf8");
  } catch {
    return { rows: [], skipped: 0 };
  }

  // Bound the read before parsing: a runaway journal cannot stall a poll.
  if (raw.length > MAX_JOURNAL_BYTES) {
    raw = raw.slice(raw.length - MAX_JOURNAL_BYTES);
  }

  const lines = raw.split("\n");
  const seen = new Map<string, Record<string, unknown>>();
  let skipped = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped += 1;
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      skipped += 1;
      continue;
    }
    const row = parsed as Record<string, unknown>;
    const key = typeof row.incidentKey === "string" ? row.incidentKey : null;
    if (!key) {
      skipped += 1;
      continue;
    }
    // The newest row for a key wins: a later row is a later state.
    seen.set(key, row);
  }

  const rows = [...seen.values()];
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
