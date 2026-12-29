/**
 * OpenClaw Mission Control — collector: log reduction.
 *
 * Turns raw log lines into bounded LogSummary groups.
 *
 * The central guarantee: no message text ever leaves this module. Each
 * line is reduced to (level, category, fingerprint) where the fingerprint
 * is a stable hash prefix of the normalised message. That is enough to
 * group repeated failures and chart them over time, and it is not enough
 * to reconstruct what was written — so prompts, session ids, file paths,
 * tokens and tool arguments cannot leak through the log view.
 */

import { createHash } from "node:crypto";
import type { LogSummary } from "@openclaw-mc/shared";

/** Maximum number of distinct groups returned. */
export const MAX_LOG_GROUPS = 40;

/** Maximum length of the message we hash. Keeps the hash cheap and stable. */
const FINGERPRINT_INPUT_MAX = 400;

/**
 * Coarse categories. Fixed allowlist — a line that matches none of these
 * becomes "other". These strings are safe to render.
 */
export const LOG_CATEGORIES: readonly { name: string; patterns: RegExp[] }[] = [
  { name: "auth", patterns: [/unauthori[sz]ed/i, /\bunauthorized\b/i, /forbidden/i, /\b401\b/, /\b403\b/, /invalid_grant/i, /token.*(expired|revoked)/i] },
  { name: "credential", patterns: [/credential/i, /api[_-]?key/i, /secret/i, /\bpassword\b/i] },
  { name: "timeout", patterns: [/timed? ?out/i, /\bETIMEDOUT\b/i, /deadline exceeded/i] },
  { name: "ratelimit", patterns: [/rate[_-]?limit/i, /too many requests/i, /\b429\b/, /overloaded/i] },
  { name: "network", patterns: [/ECONNREFUSED/i, /ECONNRESET/i, /EHOSTUNREACH/i, /ENOTFOUND/i, /socket hang up/i] },
  { name: "dns", patterns: [/\bDNS\b/i, /NXDOMAIN/i, /getaddrinfo/i] },
  { name: "tls", patterns: [/\bTLS\b/i, /\bSSL\b/i, /certificate/i] },
  { name: "permission", patterns: [/\bEACCES\b/i, /permission denied/i, /\bEPERM\b/i] },
  { name: "quota", patterns: [/quota/i, /insufficient credit/i, /exhausted/i] },
  { name: "memory", patterns: [/out of memory/i, /heap out of memory/i, /\bOOM\b/i] },
  { name: "dependency", patterns: [/cannot find module/i, /MODULE_NOT_FOUND/i, /missing dependency/i] },
  { name: "model", patterns: [/unsupported model/i, /model.*not found/i, /no available auth profile/i] },
  { name: "tool", patterns: [/tool (call )?failed/i, /tool_error/i] },
  { name: "cron", patterns: [/cron/i, /scheduler/i, /job execution/i] },
  { name: "file", patterns: [/\bENOENT\b/i, /no such file/i] },
];

/** pino numeric levels -> names. */
const PINO_LEVELS: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Normalise a message so the fingerprint is stable across volatile bits. */
export function normaliseForFingerprint(message: string): string {
  return message
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/g, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FINGERPRINT_INPUT_MAX);
}

/** Stable 12-hex fingerprint of a message. */
export function fingerprint(message: string): string {
  return createHash("sha256")
    .update(normaliseForFingerprint(message))
    .digest("hex")
    .slice(0, 12);
}

/** Classify a message into one of the fixed categories. */
export function categorise(message: string): string {
  const lower = message.toLowerCase();
  for (const c of LOG_CATEGORIES) {
    if (c.patterns.some((p) => p.test(lower))) return c.name;
  }
  return "other";
}

interface ParsedLine {
  level: string;
  message: string;
  at: string | null;
}

/**
 * Parse one log line. Supports the pino/JSON shape used by the OpenClaw
 * gateway log (msg + time + level or _meta.logLevelName) and degrades
 * gracefully on anything else.
 */
export function parseLogLine(line: string): ParsedLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let level = "INFO";
  let message = trimmed;
  let at: string | null = null;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const meta = isPlainObject(obj._meta) ? (obj._meta as Record<string, unknown>) : null;
      const rawLevel =
        (typeof obj.level === "string" && obj.level) ||
        (typeof meta?.logLevelName === "string" && meta.logLevelName) ||
        (typeof obj.level === "number" ? PINO_LEVELS[obj.level] : undefined) ||
        (typeof meta?.logLevel === "number" ? PINO_LEVELS[meta.logLevel] : undefined) ||
        "INFO";
      level = String(rawLevel).toUpperCase();
      const rawMsg = typeof obj.msg === "string" ? obj.msg : "";
      message = rawMsg || trimmed;
      const rawTime = obj.time ?? obj.timestamp ?? meta?.time;
      if (typeof rawTime === "number" && Number.isFinite(rawTime)) {
        const ms = rawTime > 1e12 ? rawTime : rawTime * 1000;
        const d = new Date(ms);
        if (!Number.isNaN(d.getTime())) at = d.toISOString();
      } else if (typeof rawTime === "string") {
        const d = new Date(rawTime);
        if (!Number.isNaN(d.getTime())) at = d.toISOString();
      }
    } catch {
      // Not JSON — fall through to the plain-text path below.
    }
  }
  return { level, message: message.slice(0, FINGERPRINT_INPUT_MAX), at };
}

/**
 * Reduce a batch of raw log lines into bounded summary groups.
 *
 * Groups are keyed by (level, category, fingerprint) and sorted by recency.
 * The returned objects contain no message text.
 */
export function summariseLogLines(
  lines: readonly string[],
  opts: { maxGroups?: number } = {},
): LogSummary[] {
  const maxGroups = opts.maxGroups ?? MAX_LOG_GROUPS;
  const groups = new Map<string, LogSummary>();
  for (const line of lines) {
    const parsed = parseLogLine(line);
    if (!parsed) continue;
    const category = categorise(parsed.message);
    const fp = fingerprint(parsed.message);
    const key = parsed.level + "|" + category + "|" + fp;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      if (parsed.at) {
        if (!existing.firstAt || parsed.at < existing.firstAt) existing.firstAt = parsed.at;
        if (!existing.lastAt || parsed.at > existing.lastAt) existing.lastAt = parsed.at;
      }
    } else {
      groups.set(key, {
        level: parsed.level,
        category,
        count: 1,
        firstAt: parsed.at,
        lastAt: parsed.at,
        fingerprint: fp,
      });
    }
  }
  const out = [...groups.values()];
  out.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
  return out.slice(0, Math.max(0, maxGroups));
}
