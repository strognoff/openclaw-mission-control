/**
 * OpenClaw Mission Control — recovery normalisation.
 *
 * One implementation of "turn whatever arrived into a RecoverySummary".
 * The API uses it when it reads a stored JSON column and the collector
 * uses it when it projects an inbound snapshot, so a value can never
 * mean one thing on the way in and another on the way out.
 *
 * The normaliser is total: it never throws and never invents. A value it
 * cannot make sense of becomes null or "unknown", never a guess.
 */

import {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_KEY,
  MAX_RECOVERY_LABEL,
  MAX_RECOVERY_RECENT,
  RECOVERY_CAUSES,
  RECOVERY_CLASSES,
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  normaliseIncidentKey,
  type RecoveryCause,
  type RecoveryClass,
  type RecoveryPhase,
  type RecoveryProgress,
  type RecoveryStatus,
  type RecoverySummary,
} from "./recovery.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function pickIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function pickCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  return Math.floor(value);
}

function pickLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_RECOVERY_LABEL ? trimmed.slice(0, MAX_RECOVERY_LABEL) : trimmed;
}

/**
 * Normalise one recovery entry.
 *
 * Returns null when the entry has no usable incident key: an entry we
 * cannot identify is an entry we cannot deduplicate, and an
 * unidentifiable entry is worse than no entry because it would inflate
 * the board's counts.
 */
export function normaliseRecoveryProgress(raw: unknown): RecoveryProgress | null {
  if (!isPlainObject(raw)) return null;
  const incidentKey = normaliseIncidentKey(raw.incidentKey);
  if (!incidentKey) return null;

  const attempt = pickCount(raw.attempt);
  const maxAttempts = pickCount(raw.maxAttempts);

  return {
    incidentKey,
    jobId: typeof raw.jobId === "string" ? raw.jobId.slice(0, 128) : null,
    jobLabel: pickLabel(raw.jobLabel),
    phase: pickEnum<RecoveryPhase>(raw.phase, RECOVERY_PHASES, "unknown"),
    status: pickEnum<RecoveryStatus>(raw.status, RECOVERY_STATUSES, "detected"),
    classifiedAs: pickEnum<RecoveryClass>(raw.classifiedAs, RECOVERY_CLASSES, "unknown"),
    safeCause: pickEnum<RecoveryCause>(raw.safeCause, RECOVERY_CAUSES, "unknown"),
    attempt,
    maxAttempts,
    detectedAt: pickIso(raw.detectedAt),
    updatedAt: pickIso(raw.updatedAt),
    nextCheckAt: pickIso(raw.nextCheckAt),
    autoRecoverAllowed: raw.autoRecoverAllowed === true,
    verified: raw.verified === true,
  };
}

/**
 * Normalise a whole recovery summary.
 *
 * Returns null when there is nothing to report. "Nothing to report" and
 * "something we could not read" are the same answer here on purpose:
 * in both cases the dashboard must not claim to know about a recovery.
 */
export function normaliseRecoverySummary(raw: unknown): RecoverySummary | null {
  if (!isPlainObject(raw)) return null;
  const activeRaw = Array.isArray(raw.active) ? raw.active : [];
  const recentRaw = Array.isArray(raw.recent) ? raw.recent : [];
  if (activeRaw.length === 0 && recentRaw.length === 0) return null;

  const active: RecoveryProgress[] = [];
  const seenActive = new Set<string>();
  for (const item of activeRaw) {
    if (active.length >= MAX_RECOVERY_ACTIVE) break;
    const entry = normaliseRecoveryProgress(item);
    if (!entry) continue;
    // Dedup by incident key: one incident is one card, however many
    // times an owner records it.
    if (seenActive.has(entry.incidentKey)) continue;
    seenActive.add(entry.incidentKey);
    active.push(entry);
  }

  const recent: RecoveryProgress[] = [];
  const seenRecent = new Set<string>();
  for (const item of recentRaw) {
    if (recent.length >= MAX_RECOVERY_RECENT) break;
    const entry = normaliseRecoveryProgress(item);
    if (!entry) continue;
    if (seenRecent.has(entry.incidentKey)) continue;
    seenRecent.add(entry.incidentKey);
    recent.push(entry);
  }

  if (active.length === 0 && recent.length === 0) return null;
  return { active, recent };
}

/**
 * Merge a freshly observed summary with a previously stored one.
 *
 * The stored "recent" list is kept so that a recovery which finished
 * between two polls does not vanish from the board just because the
 * current poll no longer mentions it. The merge is keyed on the incident
 * key, so a repeated observation of one incident never grows the list.
 */
export function mergeRecoverySummaries(
  stored: RecoverySummary | null,
  observed: RecoverySummary | null,
): RecoverySummary | null {
  if (!stored && !observed) return null;
  const active = observed?.active ?? [];
  const activeKeys = new Set(active.map((entry) => entry.incidentKey));

  const recent = [...(observed?.recent ?? [])];
  const seen = new Set(recent.map((entry) => entry.incidentKey));
  for (const entry of stored?.recent ?? []) {
    if (recent.length >= MAX_RECOVERY_RECENT) break;
    if (seen.has(entry.incidentKey)) continue;
    // An incident that is active again is not history.
    if (activeKeys.has(entry.incidentKey)) continue;
    seen.add(entry.incidentKey);
    recent.push(entry);
  }

  if (active.length === 0 && recent.length === 0) return null;
  return { active, recent };
}

export { MAX_RECOVERY_ACTIVE, MAX_RECOVERY_KEY, MAX_RECOVERY_LABEL, MAX_RECOVERY_RECENT };
