/**
 * OpenClaw Mission Control — recovery job allowlist.
 *
 * Why an allowlist
 * ----------------
 * The recovery contract is supposed to carry NO free text across the host
 * boundary. Truncating a label is not enough: truncating "skipped for
 * reason: customer Jane Doe <jane@example.com>" to 120 characters still
 * ships PII. A bound is a length limit, not a content guarantee.
 *
 * So the only job labels that can leave a host are labels that are
 * ALREADY known to the collector’s native allowlist. The writer names a
 * lane by its allowlisted id; the collector maps that id to a fixed label
 * it already trusts. A writer that invents a new label gets its label
 * dropped (the incident is still shown, with the id only) rather than
 * being able to smuggle arbitrary content through.
 *
 * This is the same allowlist the collector already uses for its native
 * "what was this bot doing" inference, so a recovery label is drawn from
 * exactly the same trusted set as every other label in the snapshot.
 *
 * The allowlist below is intentionally short and stable. Adding a lane
 * means adding it HERE (in both TS and Python) and in the collector’s
 * own allowlist, in one change, so the two stay in step.
 */

/**
 * Allowlisted recovery job ids.
 *
 * These are stable, non-descriptive ids chosen by the owning lane. The
 * id itself is safe to publish (it names a lane, not an incident); the
 * LABEL is what carries meaning, so the label is fixed here.
 */
export const RECOVERY_JOB_IDS = [
  "df-am",
  "df-lunch",
  "df-midnight",
  "df-pm",
  "pv-am",
  "pv-lunch",
  "pv-midnight",
  "pv-pm",
  "linkedin-daily",
  "bd-am",
  "bd-pm",
  "rod-friends-ptbr",
  "rod-truck-ptbr",
  "rod-friends-overnight",
  "rod-maintenance",
  "jarvis-calendar",
  "nova-local-backup",
  "nova-linkedin",
  "nova-eilik",
] as const;

export type RecoveryJobId = (typeof RECOVERY_JOB_IDS)[number];

/**
 * The fixed label for each allowlisted job id.
 *
 * These are drawn from the collector’s native job-label allowlist, so a
 * recovery label is exactly as trustworthy as any other label the
 * collector publishes. Nothing here is derived from incident data.
 */
export const RECOVERY_JOB_LABELS: Record<RecoveryJobId, string> = {
  "df-am": "Dark Brief · Recover video pipeline",
  "df-lunch": "Dark Brief · Recover video pipeline",
  "df-midnight": "Dark Brief · Recover video pipeline",
  "df-pm": "Dark Brief · Recover video pipeline",
  "pv-am": "Positive Vibes · Recover video pipeline",
  "pv-lunch": "Positive Vibes · Recover video pipeline",
  "pv-midnight": "Positive Vibes · Recover video pipeline",
  "pv-pm": "Positive Vibes · Recover video pipeline",
  "linkedin-daily": "LinkedIn · Recover daily news video",
  "bd-am": "Big Dino · Recover video pipeline",
  "bd-pm": "Big Dino · Recover video pipeline",
  "rod-friends-ptbr": "Big Dino · Recover PT-BR friends batch",
  "rod-truck-ptbr": "Big Dino · Recover PT-BR truck batch",
  "rod-friends-overnight": "Big Dino · Recover overnight friends batch",
  "rod-maintenance": "Big Dino · Recover maintenance step",
  "jarvis-calendar": "Jarvis · Recover calendar sync",
  "nova-local-backup": "Nova · Recover local backup",
  "nova-linkedin": "Nova · Recover LinkedIn publish",
  "nova-eilik": "Nova · Recover Eilik device sync",
};

/**
 * Normalise a job id to an allowlisted one.
 *
 * Returns null when the id is not allowlisted. A null job id is not an
 * error: the incident is still reportable, it just carries no label.
 */
export function normaliseRecoveryJobId(value: unknown): RecoveryJobId | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  for (const id of RECOVERY_JOB_IDS) {
    if (id === trimmed) return id;
  }
  return null;
}

/**
 * The fixed label for a job id, or null when the id is not allowlisted.
 *
 * This is the ONLY way a job label can reach the dashboard. It never
 * reads the incident’s own data.
 */
export function recoveryJobLabel(value: unknown): string | null {
  const id = normaliseRecoveryJobId(value);
  if (!id) return null;
  return RECOVERY_JOB_LABELS[id];
}

/**
 * The stable opaque incident digest shape.
 *
 * The incident key is produced by the writer as a digest. The collector
 * does NOT accept a writer-supplied key verbatim: it accepts only a key
 * that has the exact shape of a digest it could have produced itself.
 *
 * Format: "inc_" + 16 lowercase hex characters.
 *
 * This is deliberately narrower than the general incident-key regex,
 * which accepted any opaque-looking string. Accepting that regex meant a
 * writer could put arbitrary content in a key as long as it avoided
 * spaces and slashes — including a base64 fragment, an email local part,
 * or a URL-ish token. The digest shape cannot carry any of those.
 */
export const RECOVERY_INCIDENT_DIGEST_RE = /^inc_[0-9a-f]{16}$/;

/**
 * True when a value is exactly the shape of an opaque incident digest.
 */
export function isRecoveryIncidentDigest(value: unknown): boolean {
  return typeof value === "string" && RECOVERY_INCIDENT_DIGEST_RE.test(value);
}
