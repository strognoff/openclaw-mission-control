/**
 * OpenClaw Mission Control — collector: bounded cron read from the state DB.
 *
 * `openclaw cron list --json` answers the same question, but it costs about
 * 1.6 s per call on the gateway host and it returns free-form host text
 * (job descriptions, payloads) that the collector must never forward. This
 * module reads the same runtime facts from the local state database with a
 * short, bounded, read-only Python helper:
 *
 *  - the database is opened read-only and pinned with PRAGMA query_only=ON,
 *  - only the allowlisted runtime columns are selected,
 *  - the result is capped in rows and in bytes,
 *  - a failure is a short label, never a guess or a stale value.
 *
 * The helper prints one JSON envelope on stdout and always exits 0 for a
 * handled failure, so "the helper ran and could not read the database" and
 * "the helper did not run" stay distinguishable.
 */

import { normaliseAdhocRuns, type AdhocRuns } from "@openclaw-mc/shared";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Maximum number of job rows carried into a snapshot. */
export const CRON_MAX_ROWS = 200;
/** Maximum size of the helper's stdout that is accepted. */
export const CRON_MAX_BYTES = 256 * 1024;
/** Wall-clock bound for the whole helper process. */
export const CRON_PROCESS_TIMEOUT_MS = 5000;
/** SQLite busy timeout, in seconds. */
export const SQLITE_TIMEOUT_S = 0.2;

export interface CronSqliteOptions {
  /** Path to the OpenClaw state database. */
  dbPath?: string;
  /** Path to the bundled read-only helper. */
  scriptPath?: string;
  /** Python interpreter to run the helper with. */
  pythonBin?: string;
  /** Row cap. */
  maxRows?: number;
  /** Byte cap on the helper's stdout. */
  maxBytes?: number;
  /** Wall-clock bound for the helper process. */
  timeoutMs?: number;
  /** Injectable exec (tests). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
}

export interface CronReadResult {
  /** True when the rows below are real, freshly read rows. */
  ok: boolean;
  /** Raw job objects, in the shape the source mapper already understands. */
  rows: Record<string, unknown>[];
  /** Short, path-free failure label. Null when ok. */
  error: string | null;
  /** True when a cap dropped rows. */
  truncated: boolean;
  /** Epoch ms at which the rows were read. */
  readAtMs: number;
  adhocRuns?: AdhocRuns | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Default location of the OpenClaw state database. */
export function defaultCronDbPath(): string {
  return join(homedir(), ".openclaw", "state", "openclaw.sqlite");
}

/** Absolute path of the bundled read-only helper. */
export function defaultCronScriptPath(): string {
  return fileURLToPath(new URL("../../python/cron_jobs_readonly.py", import.meta.url));
}

/** Command line for the helper. */
export function cronHelperArgs(opts: CronSqliteOptions, nowMs: number): string[] {
  return [
    opts.scriptPath ?? defaultCronScriptPath(),
    "--db",
    opts.dbPath ?? defaultCronDbPath(),
    "--max-rows",
    String(opts.maxRows ?? CRON_MAX_ROWS),
    "--max-bytes",
    String(opts.maxBytes ?? CRON_MAX_BYTES),
    "--timeout",
    String(SQLITE_TIMEOUT_S),
    "--now-ms",
    String(Math.trunc(nowMs)),
  ];
}

/** Run the helper and return stdout. stderr is discarded on purpose. */
export function defaultCronRun(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: CRON_MAX_BYTES * 2, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          reject(new Error("cron helper failed: " + err.message.slice(0, 120)));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/** Keep only the fields the collector is allowed to carry. */
function normaliseRow(raw: unknown): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : null;
  if (!id) return null;
  const state = isPlainObject(raw.state) ? raw.state : {};
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  return {
    id,
    name: typeof raw.name === "string" ? raw.name : id,
    enabled: raw.enabled === true,
    status: typeof raw.status === "string" ? raw.status : "unknown",
    state: {
      lastRunStatus:
        typeof state.lastRunStatus === "string" ? state.lastRunStatus : null,
      lastRunAtMs: num(state.lastRunAtMs),
      nextRunAtMs: num(state.nextRunAtMs),
      lastDurationMs: num(state.lastDurationMs),
      // Start of the in-flight run, when there is one. The elapsed time
      // is measured by the mapper from this timestamp, so the previous
      // run's duration is never overwritten.
      runningAtMs: num(state.runningAtMs),
    },
  };
}

/**
 * Parse the helper's envelope. Never throws: a broken, oversized or
 * unreadable envelope is a failure, not a crash.
 */
export function parseCronEnvelope(
  text: string,
  maxBytes: number,
  nowMs: number,
): CronReadResult {
  const fail = (error: string): CronReadResult => ({
    ok: false,
    rows: [],
    error,
    truncated: false,
    readAtMs: nowMs,
  });

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return fail("cron helper output exceeded the byte cap");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("cron helper returned malformed json");
  }
  if (!isPlainObject(parsed)) return fail("cron helper returned an unexpected envelope");

  const rawRows = Array.isArray(parsed.rows) ? parsed.rows : [];
  const rows: Record<string, unknown>[] = [];
  for (const item of rawRows) {
    const row = normaliseRow(item);
    if (row) rows.push(row);
  }

  const ok = parsed.ok === true;
  const error =
    typeof parsed.error === "string" && parsed.error.length > 0
      ? parsed.error.slice(0, 160)
      : ok
        ? null
        : "cron helper reported a failure";

  return {
    ok,
    rows: ok ? rows : [],
    ...(parsed.adhocRuns === undefined ? {} : { adhocRuns: normaliseAdhocRuns(parsed.adhocRuns) }),
    error,
    truncated: parsed.truncated === true,
    readAtMs:
      typeof parsed.readAtMs === "number" && Number.isFinite(parsed.readAtMs)
        ? parsed.readAtMs
        : nowMs,
  };
}

/**
 * Read the enabled cron jobs. A failure is reported as a result, not an
 * exception: the caller decides how to mark the snapshot.
 */
export async function readCronJobs(
  opts: CronSqliteOptions,
  nowMs: number,
): Promise<CronReadResult> {
  const run = opts.run ?? defaultCronRun;
  const bin = opts.pythonBin ?? "python3";
  let text: string;
  try {
    text = await run(
      bin,
      cronHelperArgs(opts, nowMs),
      opts.timeoutMs ?? CRON_PROCESS_TIMEOUT_MS,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      rows: [],
      error: message.slice(0, 160),
      truncated: false,
      readAtMs: nowMs,
    };
  }
  return parseCronEnvelope(text, opts.maxBytes ?? CRON_MAX_BYTES, nowMs);
}