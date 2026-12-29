/**
 * OpenClaw Mission Control — collector: bounded token/cost read from the
 * OpenClaw session usage store.
 *
 * The runtime keeps its own per-agent usage counters in a SQLite agent
 * store (`session_usage_quarters`, `session_usage_models`). Those counters
 * are measured token counts and the runtime's own cost counters, so they
 * are the only honest source for token/cost reporting — there is no
 * provider invoicing behind them.
 *
 * This module reads them with a short, bounded, read-only Python helper:
 *
 *  - the database is opened read-only and pinned with PRAGMA query_only=ON,
 *  - only aggregate columns are selected, never a session, a transcript,
 *    a prompt, a message or a tool payload,
 *  - every query is bounded to a time range and the output is capped in
 *    rows and in bytes,
 *  - a failure is a short, path-free label, never a guess or a stale value.
 *
 * The helper prints one JSON envelope on stdout and always exits 0 for a
 * handled failure, so "the helper ran and could not read the store" and
 * "the helper did not run" stay distinguishable.
 *
 * Cost semantics: OpenClaw prices usage from its own per-model price table
 * and never reports provider invoicing, so an amount here is always an
 * estimate (`basis: "runtime-estimated"`). The coverage counters say how
 * much of the window could be priced at all, and an amount that could not
 * be determined stays null — it is never coerced to zero.
 */

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ModelUsage,
  UsageCost,
  UsageCoverageStatus,
  UsageSummary,
  UsageTokenCounts,
  UsageWindow,
} from "@openclaw-mc/shared";

/** Maximum number of per-model rows carried into a snapshot. */
export const USAGE_MAX_MODELS = 20;
/** Maximum size of the helper's stdout that is accepted. */
export const USAGE_MAX_BYTES = 64 * 1024;
/** Wall-clock bound for the whole helper process. */
export const USAGE_PROCESS_TIMEOUT_MS = 5000;
/** SQLite busy timeout, in seconds. */
export const USAGE_SQLITE_TIMEOUT_S = 0.2;

export interface UsageSqliteOptions {
  /** Path to the OpenClaw state database, used to discover agent stores. */
  stateDbPath?: string;
  /** Fallback directory scanned for agent stores. */
  agentsRoot?: string;
  /** Path to the bundled read-only helper. */
  scriptPath?: string;
  /** Python interpreter to run the helper with. */
  pythonBin?: string;
  /** Row cap for the per-model breakdown. */
  maxModels?: number;
  /** Byte cap on the helper's stdout. */
  maxBytes?: number;
  /** Wall-clock bound for the helper process. */
  timeoutMs?: number;
  /** Injectable exec (tests). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
}

export interface UsageReadResult {
  /** True when the usage below is real, freshly read usage. */
  ok: boolean;
  /** The host's usage, or null when it could not be read. */
  usage: UsageSummary | null;
  /** Short, path-free failure label. Null when ok. */
  error: string | null;
  /** Epoch ms at which the usage was read. */
  readAtMs: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A finite number, or null. Never turns an unknown into a zero. */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** An ISO timestamp, or null when it does not parse. */
function iso(v: unknown): string | null {
  if (typeof v !== "string" || v.length === 0) return null;
  const parsed = Date.parse(v);
  return Number.isNaN(parsed) ? null : v;
}

/** Default location of the OpenClaw state database. */
export function defaultUsageStateDbPath(): string {
  return join(homedir(), ".openclaw", "state", "openclaw.sqlite");
}

/** Default directory that holds the per-agent stores. */
export function defaultUsageAgentsRoot(): string {
  return join(homedir(), ".openclaw", "agents");
}

/** Absolute path of the bundled read-only helper. */
export function defaultUsageScriptPath(): string {
  return fileURLToPath(new URL("../../python/usage_readonly.py", import.meta.url));
}

/** Command line for the helper. */
export function usageHelperArgs(opts: UsageSqliteOptions, nowMs: number): string[] {
  return [
    opts.scriptPath ?? defaultUsageScriptPath(),
    "--state-db",
    opts.stateDbPath ?? defaultUsageStateDbPath(),
    "--agents-root",
    opts.agentsRoot ?? defaultUsageAgentsRoot(),
    "--max-models",
    String(opts.maxModels ?? USAGE_MAX_MODELS),
    "--max-bytes",
    String(opts.maxBytes ?? USAGE_MAX_BYTES),
    "--timeout",
    String(USAGE_SQLITE_TIMEOUT_S),
    "--now-ms",
    String(Math.trunc(nowMs)),
  ];
}

/** Run the helper and return stdout. stderr is discarded on purpose. */
export function defaultUsageRun(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: USAGE_MAX_BYTES * 2, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          reject(new Error("usage helper failed: " + err.message.slice(0, 120)));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function projectTokens(raw: unknown): UsageTokenCounts | null {
  if (!isPlainObject(raw)) return null;
  return {
    input: num(raw.input),
    output: num(raw.output),
    cacheRead: num(raw.cacheRead),
    cacheWrite: num(raw.cacheWrite),
    total: num(raw.total),
  };
}

function projectCost(raw: unknown): UsageCost | null {
  if (!isPlainObject(raw)) return null;
  const coverage: UsageCoverageStatus =
    raw.coverage === "complete" || raw.coverage === "partial" ? raw.coverage : "unknown";
  return {
    amount: num(raw.amount),
    // The runtime records its cost counters in USD and never reports
    // provider invoicing, so the currency and the basis are fixed facts
    // about the source rather than per-value claims.
    currency: "USD",
    basis: "runtime-estimated",
    coverage,
    missingCostEntries: num(raw.missingCostEntries),
    cacheUnmeasuredInputTokens: num(raw.cacheUnmeasuredInputTokens),
  };
}

function projectWindow(raw: unknown, period: "day" | "month"): UsageWindow | null {
  if (!isPlainObject(raw)) return null;
  const startAt = iso(raw.startAt);
  const endAt = iso(raw.endAt);
  if (!startAt || !endAt) return null;
  const tokens = projectTokens(raw.tokens);
  const cost = projectCost(raw.cost);
  if (!tokens || !cost) return null;
  return {
    period,
    startAt,
    endAt,
    tokens,
    cost,
    calls: num(raw.calls),
  };
}

/**
 * Normalise the helper's usage object.
 *
 * A shape that does not satisfy the contract is dropped, not repaired: a
 * half-understood usage block would be worse than no usage block.
 */
export function normaliseUsage(raw: unknown, maxModels: number): UsageSummary | null {
  if (!isPlainObject(raw)) return null;
  const asOf = iso(raw.asOf);
  if (!asOf) return null;
  const day = projectWindow(raw.day, "day");
  const month = projectWindow(raw.month, "month");
  if (!day || !month) return null;

  const models: ModelUsage[] = [];
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (models.length >= maxModels) break;
      if (!isPlainObject(item)) continue;
      const tokens = projectTokens(item.tokens);
      const cost = projectCost(item.cost);
      if (!tokens || !cost) continue;
      models.push({
        provider: typeof item.provider === "string" ? item.provider.slice(0, 120) : null,
        model: typeof item.model === "string" ? item.model.slice(0, 120) : null,
        tokens,
        cost,
        calls: num(item.calls),
      });
    }
  }

  return {
    source: "session-usage",
    asOf,
    timezone: "UTC",
    day,
    month,
    models,
    truncated: raw.truncated === true,
    agentDatabases: num(raw.agentDatabases),
    ...(raw.agentDatabasesMissing !== undefined ? { agentDatabasesMissing: num(raw.agentDatabasesMissing) } : {}),
    untimedRows: num(raw.untimedRows),
  };
}

/**
 * Parse the helper's envelope. Never throws: a broken, oversized or
 * unreadable envelope is a failure, not a crash.
 */
export function parseUsageEnvelope(
  text: string,
  maxBytes: number,
  nowMs: number,
  maxModels: number = USAGE_MAX_MODELS,
): UsageReadResult {
  const fail = (error: string): UsageReadResult => ({
    ok: false,
    usage: null,
    error,
    readAtMs: nowMs,
  });

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return fail("usage helper output exceeded the byte cap");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("usage helper returned malformed json");
  }
  if (!isPlainObject(parsed)) return fail("usage helper returned an unexpected envelope");

  const ok = parsed.ok === true;
  const error =
    typeof parsed.error === "string" && parsed.error.length > 0
      ? parsed.error.slice(0, 160)
      : ok
        ? null
        : "usage helper reported a failure";

  const usage = ok ? normaliseUsage(parsed.usage, maxModels) : null;
  if (ok && !usage) {
    return {
      ok: false,
      usage: null,
      error: "usage helper returned an unusable usage block",
      readAtMs: nowMs,
    };
  }

  return {
    ok: ok && usage !== null,
    usage,
    error: usage ? null : error,
    readAtMs:
      typeof parsed.readAtMs === "number" && Number.isFinite(parsed.readAtMs)
        ? parsed.readAtMs
        : nowMs,
  };
}

/**
 * Read the host's usage. A failure is reported as a result, not an
 * exception: the caller decides how to mark the snapshot.
 */
export async function readUsage(
  opts: UsageSqliteOptions,
  nowMs: number,
): Promise<UsageReadResult> {
  const run = opts.run ?? defaultUsageRun;
  const bin = opts.pythonBin ?? "python3";
  let text: string;
  try {
    text = await run(
      bin,
      usageHelperArgs(opts, nowMs),
      opts.timeoutMs ?? USAGE_PROCESS_TIMEOUT_MS,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      usage: null,
      error: message.slice(0, 160),
      readAtMs: nowMs,
    };
  }
  return parseUsageEnvelope(
    text,
    opts.maxBytes ?? USAGE_MAX_BYTES,
    nowMs,
    opts.maxModels ?? USAGE_MAX_MODELS,
  );
}

