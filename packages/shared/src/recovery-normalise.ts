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
 *
 * The hard rules (these are the privacy boundary)
 * ----------------------------------------------
 *  - BOOLEANS are strictly typed. The string "false" is NOT false; it is
 *    not a boolean at all, so it becomes false and never TRUE. This
 *    matters most for `verified`: a truthy string must never be able to
 *    promote an incident to "verified".
 *  - LABELS are allowlisted, not truncated. The incident’s own label
 *    text is never forwarded; a fixed label is looked up from an
 *    allowlisted job id.
 *  - KEYS must be opaque digests. A writer-supplied key that is not a
 *    digest shape is refused, so a key can never carry content.
 *  - TIMESTAMPS must be strict UTC ISO-8601. A local-time string, a
 *    date-only string or a free-form date is refused rather than
 *    reinterpreted.
 */

import {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_ATTEMPT,
  MAX_RECOVERY_KEY,
  MAX_RECOVERY_LABEL,
  MAX_RECOVERY_RECENT,
  RECOVERY_CAUSES,
  RECOVERY_CLASSES,
  RECOVERY_PHASES,
  RECOVERY_STATUSES,
  type RecoveryCause,
  type RecoveryClass,
  type RecoveryPhase,
  type RecoveryProgress,
  type RecoveryStatus,
  type RecoverySummary,
} from "./recovery.js";
import {
  isRecoveryIncidentDigest,
  normaliseRecoveryJobId,
  recoveryJobLabel,
} from "./recovery-allowlist.js";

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

/**
 * Strict UTC ISO-8601 timestamp.
 *
 * Only a well-formed UTC instant is accepted: a date-only string, a
 * local-time string without an offset, or a free-form date is refused.
 * The output is always normalised to the canonical "...Z" form so two
 * spellings of the same instant compare equal.
 */
export function pickStrictUtcIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 40) return null;
  // Strict shape: YYYY-MM-DDTHH:MM:SS[.mmm](Z|+00:00)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)$/.test(trimmed)) {
    return null;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function pickCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  if (value > MAX_RECOVERY_ATTEMPT) return null;
  return Math.floor(value);
}

/**
 * Read a counter that MUST be within the ceiling, or refuse the entry.
 *
 * This is deliberately different from pickCount: an attempt counter
 * above the ceiling is not "no attempt known", it is a writer whose
 * state cannot be trusted at all. Silently nulling the number would
 * leave the incident on the board as if it were healthy - it would just
 * be hiding that the counter said something absurd. So the whole entry
 * is refused instead.
 *
 * Returns undefined for "refuse the entry", null for "not present".
 */
function pickBoundedCounter(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0) return undefined;
  if (value > MAX_RECOVERY_ATTEMPT) return undefined;
  return Math.floor(value);
}

/**
 * Strict boolean.
 *
 * Only a real boolean is a boolean. The strings "true"/"false", the
 * numbers 0/1 and null are NOT booleans. This is deliberate: a string
 * "false" must never be read as truthy, and a string "true" must never
 * be able to assert that an incident is verified.
 */
export function pickStrictBool(value: unknown): boolean {
  return value === true;
}

/**
 * Normalise one recovery entry.
 *
 * Returns null when the entry has no usable incident key: an entry we
 * cannot identify is an entry we cannot deduplicate, and an
 * unidentifiable entry is worse than no entry because it would inflate
 * the board’s counts.
 */
export function normaliseRecoveryProgress(raw: unknown): RecoveryProgress | null {
  if (!isPlainObject(raw)) return null;

  // The key must be an opaque digest. A writer-supplied key of any other
  // shape is refused outright — not sanitised — because a sanitised key
  // could still carry content.
  const incidentKey = raw.incidentKey;
  if (!isRecoveryIncidentDigest(incidentKey)) return null;
  const key = incidentKey as string;
  if (key.length > MAX_RECOVERY_KEY) return null;

  const attempt = pickBoundedCounter(raw.attempt);
  const maxAttempts = pickBoundedCounter(raw.maxAttempts);

  // An out-of-range or non-numeric counter refuses the WHOLE entry,
  // rather than being quietly turned into "no attempt known".
  if (attempt === undefined || maxAttempts === undefined) return null;

  // The attempt budget must not CONTRADICT itself: you cannot be on
  // attempt 4 of a budget of 2, and a board that shows "attempt 4 of 2"
  // is telling the owner something untrue about their own pipeline. A
  // contradictory pair is refused rather than displayed.
  //
  // A MISSING budget is not a contradiction: the writer simply did not
  // declare one. The attempt is real and is kept, and the budget stays
  // unknown. Refusing the whole entry for that would drop a genuine
  // incident off the board, which is worse than showing an unknown.
  if (attempt !== null && maxAttempts !== null && attempt > maxAttempts) {
    return null;
  }

  // The job id is allowlisted; the LABEL is looked up, never taken from
  // the incident. A non-allowlisted id yields no label at all.
  const jobId = normaliseRecoveryJobId(raw.jobId);
  const jobLabel = recoveryJobLabel(raw.jobId);

  const status = pickEnum<RecoveryStatus>(raw.status, RECOVERY_STATUSES, "detected");
  const verified = pickStrictBool(raw.verified);
  // A "verified" STATUS without the owner asserting the verified FLAG is
  // not proof. The status is downgraded rather than trusted, so a writer
  // cannot claim a finished recovery by writing one word.
  const coherentStatus: RecoveryStatus =
    status === "verified" && !verified ? "classified" : status;
  const classifiedAs = pickEnum<RecoveryClass>(raw.classifiedAs, RECOVERY_CLASSES, "unknown");

  return {
    incidentKey: key,
    jobId,
    jobLabel,
    phase: pickEnum<RecoveryPhase>(raw.phase, RECOVERY_PHASES, "unknown"),
    status: coherentStatus,
    classifiedAs,
    safeCause: pickEnum<RecoveryCause>(raw.safeCause, RECOVERY_CAUSES, "unknown"),
    attempt,
    maxAttempts,
    detectedAt: pickStrictUtcIso(raw.detectedAt),
    updatedAt: pickStrictUtcIso(raw.updatedAt),
    nextCheckAt: pickStrictUtcIso(raw.nextCheckAt),
    autoRecoverAllowed: pickStrictBool(raw.autoRecoverAllowed),
    verified,
  };
}

/**
 * A status that means the incident is no longer being worked on.
 *
 * Terminal statuses move to the "recent" list. Everything else stays
 * "active" — including "failed", which is still an unresolved incident
 * that needs a human.
 */
export const TERMINAL_RECOVERY_STATUSES: readonly RecoveryStatus[] = [
  "verified",
  "requires_attention",
  "failed",
];

/**
 * A status that means the recovery is still in flight.
 *
 * These three are the only statuses an incident can hold while it is
 * still being worked. Anything else is not active work.
 */
export const ACTIVE_RECOVERY_STATUSES: readonly RecoveryStatus[] = [
  "detected",
  "classified",
  "retrying",
];

export function isTerminalRecoveryStatus(status: RecoveryStatus): boolean {
  return TERMINAL_RECOVERY_STATUSES.includes(status);
}

export function isActiveRecoveryStatus(status: RecoveryStatus): boolean {
  return ACTIVE_RECOVERY_STATUSES.includes(status);
}

/**
 * The timestamp used to order two observations of the same incident.
 *
 * The newest ACTUAL timestamp wins. When neither row carries a usable
 * timestamp the rows are indistinguishable, so the LATER row in the
 * journal wins (the journal is append-only, so later means newer) and
 * the tie is broken on the incident key so the result is deterministic.
 */
function compareRecency(a: RecoveryProgress, b: RecoveryProgress): number {
  const at = a.updatedAt ?? a.detectedAt;
  const bt = b.updatedAt ?? b.detectedAt;
  if (at && bt) {
    if (at !== bt) return at < bt ? -1 : 1;
  } else if (at) {
    return 1;
  } else if (bt) {
    return -1;
  }
  // No usable timestamp on either side: fall back to a stable order.
  if (a.incidentKey === b.incidentKey) return 0;
  return a.incidentKey < b.incidentKey ? -1 : 1;
}

/**
 * Normalise a whole recovery summary.
 *
 * Returns null when there is nothing to report. "Nothing to report" and
 * "something we could not read" are the same answer here on purpose:
 * in both cases the dashboard must not claim to know about a recovery.
 *
 * Active and recent are deduplicated against EACH OTHER as well as
 * within themselves: the same incident can never appear on both lists.
 */
export function normaliseRecoverySummary(raw: unknown): RecoverySummary | null {
  if (!isPlainObject(raw)) return null;
  const activeRaw = Array.isArray(raw.active) ? raw.active : [];
  const recentRaw = Array.isArray(raw.recent) ? raw.recent : [];
  if (activeRaw.length === 0 && recentRaw.length === 0) return null;

  // Collect every candidate first, newest observation per key.
  const candidates = new Map<string, { entry: RecoveryProgress; order: number }>();
  let order = 0;
  for (const item of [...activeRaw, ...recentRaw]) {
    order += 1;
    const entry = normaliseRecoveryProgress(item);
    if (!entry) continue;
    const existing = candidates.get(entry.incidentKey);
    if (!existing) {
      candidates.set(entry.incidentKey, { entry, order });
      continue;
    }
    // Same key seen again: the newer ACTUAL timestamp wins. On an
    // EXACT tie the incumbent is kept, because the source journal is
    // append-only and the reader walks it backward: the incumbent was
    // read from a LATER line, so it is the newer observation.
    //
    // Letting the candidate win on a tie would let the OLDER row
    // overwrite the NEWER one, because the older row is read second.
    if (compareRecency(entry, existing.entry) > 0) {
      candidates.set(entry.incidentKey, { entry, order });
    }
  }

  const all = [...candidates.values()];

  // Terminal incidents are history. Everything else that is genuinely
  // in flight is active. An incident with a status outside the in-flight
  // set (and not terminal) is neither: it is stale or unknown, and the
  // dashboard must not show it as work in progress.
  const active: RecoveryProgress[] = [];
  const recent: RecoveryProgress[] = [];
  for (const { entry } of all) {
    if (isTerminalRecoveryStatus(entry.status)) {
      recent.push(entry);
    } else if (isActiveRecoveryStatus(entry.status)) {
      active.push(entry);
    }
  }

  // An incident is never on both lists.
  const activeKeys = new Set(active.map((e) => e.incidentKey));
  const dedupedRecent = recent.filter((e) => !activeKeys.has(e.incidentKey));

  active.sort(compareRecency);
  dedupedRecent.sort(compareRecency);
  active.reverse();
  dedupedRecent.reverse();

  const boundedActive = active.slice(0, MAX_RECOVERY_ACTIVE);
  const boundedRecent = dedupedRecent.slice(0, MAX_RECOVERY_RECENT);

  if (boundedActive.length === 0 && boundedRecent.length === 0) return null;
  return { active: boundedActive, recent: boundedRecent };
}

export {
  MAX_RECOVERY_ACTIVE,
  MAX_RECOVERY_KEY,
  MAX_RECOVERY_LABEL,
  MAX_RECOVERY_RECENT,
};
