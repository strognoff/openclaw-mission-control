/**
 * OpenClaw Mission Control — recovery progress contract.
 *
 * What this is
 * ------------
 * A "recovery" is one attempt to finish work that already started and
 * stopped at a known stage. It is NOT a restart of the whole job: a
 * recovery resumes from the last verified artifact, so completed work is
 * never rebuilt and a published result is never published twice.
 *
 * The contract is deliberately small and entirely optional. A snapshot
 * that says nothing about recovery is a valid snapshot. This is what
 * lets four bots adopt the same vocabulary independently, at their own
 * pace, without any of them needing a code change in the others.
 *
 * The rules this contract enforces
 * --------------------------------
 *  1. **Unknown is a value, not an absence.** Every classification field
 *     has an explicit "unknown" member. Nothing is ever guessed from a
 *     neighbouring field, and a missing classification is displayed as
 *     "unknown" rather than silently read as a success.
 *
 *  2. **A recovery is identified by an opaque key.** The key is stable
 *     across retries of the same underlying incident so that the same
 *     incident is never counted twice on the board, and so that two bots
 *     working the same incident can be told apart.
 *
 *  3. **Nothing identifying leaves the host.** There is no free-form
 *     detail field, no log line, no file path and no stack trace. A
 *     cause is a closed vocabulary; a phase is a closed vocabulary.
 *
 *  4. **No raw logs, no prompts, no payloads, no PII.** Every string in
 *     this contract is a label drawn from a closed set or a bounded
 *     human label that the collector's sanitiser has already passed.
 */

/**
 * Where a recovery currently stands.
 *
 * The lifecycle is:
 *   detected -> classified -> retrying -> verified
 * with two side exits:
 *   requires_attention  — the failure is not safely recoverable
 *   failed              — the bounded attempt budget was exhausted
 *
 * "detected" means the failure was observed and its phase located.
 * "classified" means the cause class was determined. A recovery may sit
 * in "detected" without ever reaching "classified" when the evidence
 * does not support a classification — that is a legitimate state, and it
 * is shown as such.
 */
export const RECOVERY_STATUSES = [
  "detected",
  "classified",
  "retrying",
  "verified",
  "requires_attention",
  "failed",
] as const;

export type RecoveryStatus = (typeof RECOVERY_STATUSES)[number];

/**
 * The stage a recovery is working on.
 *
 * These are pipeline stages, not wall-clock steps. A phase is only
 * reported when the pipeline itself knows which stage the work is at;
 * otherwise it is "unknown".
 */
export const RECOVERY_PHASES = [
  "unknown",
  "plan",
  "media",
  "render",
  "upload",
  "publish",
  "deliver",
  "maintenance",
  "calendar",
  "backup",
  "verify",
  "thumbnail",
] as const;

export type RecoveryPhase = (typeof RECOVERY_PHASES)[number];

/**
 * Why the work stopped.
 *
 * The distinction that matters is retryable vs not:
 *
 *  - transient / provider / rate / admission are RETRYABLE. The work is
 *    correct; the environment refused to carry it right now. Retrying
 *    from the last verified artifact is safe and expected.
 *
 *  - data / validation / auth / permanent are NOT retryable on their own.
 *    Retrying them blindly repeats the same refusal, wastes the attempt
 *    budget and can look like progress while nothing changes. These need
 *    a human, a credential refresh, or a different input, and they land
 *    in "requires_attention".
 *
 * "unknown" is the honest answer when the evidence does not support a
 * class. It is never resolved by guessing from the phase.
 */
export const RECOVERY_CLASSES = [
  "unknown",
  "transient",
  "provider",
  "rate",
  "admission",
  "data",
  "validation",
  "auth",
  "permanent",
] as const;

export type RecoveryClass = (typeof RECOVERY_CLASSES)[number];

/** Classes whose failures may be retried automatically. */
export const RETRYABLE_RECOVERY_CLASSES: readonly RecoveryClass[] = [
  "transient",
  "provider",
  "rate",
  "admission",
];

/**
 * A bounded, safe description of what a retry is doing.
 *
 * This is a closed vocabulary so the dashboard never has to render free
 * text it did not sanction. "unknown" means the safe action is not
 * recorded.
 */
export const RECOVERY_CAUSES = [
  "unknown",
  "resume_from_artifact",
  "retry_same_stage",
  "await_credentials",
  "await_input",
  "await_capacity",
  "hold_for_review",
] as const;

export type RecoveryCause = (typeof RECOVERY_CAUSES)[number];

/** One recovery's progress, as observed by its own owner. */
export interface RecoveryProgress {
  /**
   * Stable opaque key for the incident being recovered.
   *
   * Opaque means: it identifies, it does not describe. It must not
   * embed a topic, a title, a customer, a path or any other content.
   * The same incident keeps the same key across retries, so repeated
   * observations of one incident never inflate a count.
   */
  incidentKey: string;
  /** Which job the recovery belongs to, when known. */
  jobId?: string | null;
  /** Human label for the job, when the owner knows one. */
  jobLabel?: string | null;
  /** Which stage of the pipeline the work stopped at. */
  phase: RecoveryPhase;
  /** Where the recovery itself stands. */
  status: RecoveryStatus;
  /** Why the work stopped, when the evidence supports a class. */
  classifiedAs: RecoveryClass;
  /** What the recovery is safely doing about it. */
  safeCause: RecoveryCause;
  /** Attempt number of this recovery. 1-based. */
  attempt: number | null;
  /** Maximum attempts this recovery is allowed. */
  maxAttempts: number | null;
  /** When the incident was first observed. */
  detectedAt: string | null;
  /** When the recovery last changed state. */
  updatedAt: string | null;
  /**
   * When the next attempt is due, if one is scheduled.
   *
   * Null when no further attempt is planned — which is exactly the
   * case for a "verified" or "requires_attention" recovery.
   */
  nextCheckAt: string | null;
  /**
   * Whether the recovery may act on its own.
   *
   * False means the owner is holding it for a human. A recovery with
   * automatic recovery disallowed must never be acted on by anything
   * other than its owner.
   */
  autoRecoverAllowed: boolean;
  /**
   * True when the work is confirmed finished and published.
   *
   * This is the anti-double-publish guard: the dashboard shows a
   * recovery as complete only when its owner asserted this.
   */
  verified: boolean;
}

/**
 * The recovery block of a snapshot.
 *
 * Optional and nullable so snapshots taken before the recovery feature
 * existed still validate, and so a host with nothing to report sends
 * null rather than an empty object.
 */
export interface RecoverySummary {
  /** Recoveries the owner is currently working on, bounded. */
  active: RecoveryProgress[];
  /** Recoveries confirmed finished, bounded and most recent first. */
  recent: RecoveryProgress[];
}

/** Maximum recoveries carried in one summary block. */
export const MAX_RECOVERY_ACTIVE = 20;
export const MAX_RECOVERY_RECENT = 20;

/** Maximum length of a bounded human label. */
export const MAX_RECOVERY_LABEL = 120;

/** Maximum length of an opaque incident key. */
export const MAX_RECOVERY_KEY = 96;

/**
 * Upper bound on an attempt counter.
 *
 * A recovery has a BOUNDED attempt budget by definition: the whole point
 * of `maxAttempts` is that the recovery stops when the budget is spent.
 * So `attempt` must never exceed `maxAttempts`, and neither counter may
 * exceed this ceiling. A writer that reports attempt 4 of 2, or attempt
 * 100000, is reporting an incoherent state and its numbers are refused
 * rather than displayed as if they were real.
 */
export const MAX_RECOVERY_ATTEMPT = 99;

/**
 * Normalise an incident key.
 *
 * Keys are opaque and must survive a round trip through storage and a
 * dashboard without becoming a channel for content. Anything that does
 * not look like an opaque identifier is rejected rather than sanitised
 * into something that might carry meaning.
 */
export function normaliseIncidentKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RECOVERY_KEY) return null;
  // Opaque identifiers: hex, uuid, base32-ish, dash/underscore separated.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * True when a class may be retried automatically.
 *
 * An "unknown" class is NOT retryable. Retrying a failure we cannot
 * classify is how a bot burns its attempt budget and reports progress
 * that never happened.
 */
export function isRetryableClass(classifiedAs: RecoveryClass): boolean {
  return RETRYABLE_RECOVERY_CLASSES.includes(classifiedAs);
}
