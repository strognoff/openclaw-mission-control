#!/usr/bin/env python3
"""OpenClaw Mission Control - native recovery writer.

A lane's own runner calls this to report what actually happened in
that run, using the outcome the runner already knows from its own
durable stage artifacts. The report lands in the lane's recovery
journal, which the collector already reads, so Mission Control shows
recovery progress with no extra polling, no extra model call and no
new scheduler job.

THE WRITER REPORTS. It never starts, restarts, publishes or sends
anything, and it never triggers a retry. A reported outcome can only
move a row between the contract's statuses. Recovery itself stays the
lane's job, and the panel stays a report rather than a trigger.

Everything the writer emits is drawn from a CLOSED vocabulary. The
incident key is an opaque digest, so it can never carry content. The
job id is looked up in a fixed allowlist, so it can never carry free
text. There is no raw log, no stack trace, no path and no source
personal data in a row.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Iterable, List, Optional, Sequence


# ---------------------------------------------------------------------------
# vocabulary (closed)
# ---------------------------------------------------------------------------

CLASSES = (
    "unknown",
    "transient",
    "provider",
    "rate",
    "admission",
    "data",
    "validation",
    "auth",
    "permanent",
)

RETRYABLE_CLASSES = frozenset({"transient", "provider", "rate", "admission"})

PHASES = (
    "unknown",
    "plan",
    "media",
    "render",
    "upload",
    "publish",
    "deliver",
    # Peer lanes report their own work in these phases.
    "maintenance",
    "calendar",
    "backup",
    "verify",
    "thumbnail",
)

CAUSES = (
    "unknown",
    "resume_from_artifact",
    "retry_same_stage",
    "await_credentials",
    "await_input",
    "await_capacity",
    "hold_for_review",
)

STATUSES = (
    "detected",
    "classified",
    "retrying",
    "verified",
    "requires_attention",
    "failed",
)

TERMINAL_STATUSES = frozenset({"verified", "requires_attention", "failed"})
ACTIVE_STATUSES = frozenset({"detected", "classified", "retrying"})

#: The hard ceiling on any attempt counter written to the journal.
MAX_ATTEMPT = 99

#: The default attempt budget for a new incident.
DEFAULT_MAX_ATTEMPTS = 3

#: An incident key is a fixed opaque digest: it identifies, it never
#: describes. A key that is not this shape is refused outright, never
#: sanitised, because a sanitised key could still carry content.
DIGEST_RE = re.compile(r"^inc_[0-9a-f]{16}$")

#: A timestamp must be a strict UTC instant. A date-only string, a
#: local time with no offset and a free-form string are all refused.
UTC_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)$"
)


# ---------------------------------------------------------------------------
# the job allowlist (fixed labels, never read from an incident)
# ---------------------------------------------------------------------------

JOB_LABELS = {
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
}

ALLOWED_JOB_IDS = tuple(sorted(JOB_LABELS))


# ---------------------------------------------------------------------------
# matching
# ---------------------------------------------------------------------------

# Each rule is (class, pattern). The patterns are deliberately specific: a
# broad pattern like "error" would classify everything as transient and
# turn every real refusal into a retry loop.
#
# Order matters. The list is evaluated in order and the FIRST match wins,
# so the most specific patterns come first.
_RULES = (
    (
        "auth",
        re.compile(
            r'invalid_grant|token has been expired or revoked|oauth|unauthorized|401|403|forbidden',
            re.IGNORECASE,
        ),
    ),
    (
        "validation",
        re.compile(
            r'quality exception|blocked for text|no scene was signed off'
            r'|did not match its planned context|acceptance_failed'
            r'|not accepted|rejected by the reviewer'
            r'|plan validation|topic_validation'
            r'|blocked at|was blocked|were blocked'
            r'|quality gate|mismatch|refused|not a new run'
            r'|orchestrator: failed',
            re.IGNORECASE,
        ),
    ),
    (
        "data",
        re.compile(
            r'no eligible topic|no_eligible|missing facts|missing_facts'
            r'|empty candidate set|no candidate|not found in the candidate'
            r'|corrupt|malformed input|invalid json',
            re.IGNORECASE,
        ),
    ),
    (
        "rate",
        re.compile(
            r'rate.?limit|429|too many requests|quota exceeded'
            r'|overloaded|server is busy|resource exhausted',
            re.IGNORECASE,
        ),
    ),
    (
        "admission",
        re.compile(
            r'out of memory|memory limit|oom|killed process'
            r'|no space left|cannot allocate|systemd|timeout after'
            r'|resource temporarily unavailable|too many open files',
            re.IGNORECASE,
        ),
    ),
    (
        "provider",
        re.compile(
            r'provider error|upstream|service unavailable'
            r'|gateway restart|process exited'
            r'|unknown error|internal error',
            re.IGNORECASE,
        ),
    ),
    (
        "transient",
        re.compile(
            r'timeout|timed out|idle timeout|llmidle'
            r'|temporarily unavailable|connection reset'
            r'|connection refused|econnreset|interrupted',
            re.IGNORECASE,
        ),
    ),
)
_SAFE_CAUSE_BY_CLASS = {
    "transient": "retry_same_stage",
    "provider": "retry_same_stage",
    "rate": "await_capacity",
    "admission": "await_capacity",
    "auth": "await_credentials",
    "data": "await_input",
    "validation": "hold_for_review",
    "permanent": "hold_for_review",
    "unknown": "unknown",
}

@dataclass(frozen=True)
class Classification:
    """The verdict for one failure description."""

    classified_as: str
    retryable: bool
    safe_cause: str
    phase: str
    matched: Optional[str]


def normalise_text(text: str) -> str:
    """Collapse a failure description to a comparable form."""
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def classify(
    text: str,
    *,
    phase: str = "unknown",
) -> Classification:
    """Classify one failure description.

    The function is total. It never raises and never returns a class
    outside CLASSES, so a caller cannot be handed a value the contract
    does not define.
    """
    if phase not in PHASES:
        phase = "unknown"
    haystack = normalise_text(text)
    if not haystack:
        return Classification(
            classified_as="unknown",
            retryable=False,
            safe_cause="unknown",
            phase=phase,
            matched=None,
        )
    for class_name, pattern in _RULES:
        found = pattern.search(haystack)
        if found:
            return Classification(
                classified_as=class_name,
                retryable=class_name in RETRYABLE_CLASSES,
                safe_cause=_SAFE_CAUSE_BY_CLASS[class_name],
                phase=phase,
                matched=found.group(0)[:60],
            )
    return Classification(
        classified_as="unknown",
        retryable=False,
        safe_cause="unknown",
        phase=phase,
        matched=None,
    )


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def opaque_key(*parts: str) -> str:
    """Derive a fixed opaque digest from a tuple of stable parts.

    The digest IDENTIFIES an incident; it never DESCRIBES one. No part
    of the incident's own text can survive into the key, so the key
    can be shown on a dashboard without leaking anything.
    """
    payload = json.dumps(list(parts), sort_keys=True, separators=(",", ":"))
    return "inc_" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def utc_now() -> str:
    """The current instant, as a canonical UTC timestamp."""
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_utc(value: object) -> Optional[dt.datetime]:
    """Parse a strict UTC timestamp, or None when it is not one."""
    if not isinstance(value, str):
        return None
    if not UTC_RE.match(value):
        return None
    try:
        return dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def strict_utc(value: object) -> Optional[str]:
    """Normalise a timestamp to the canonical "...Z" form, or None.

    The canonical form is what the reader normalises to, so the journal
    holds one representation of an instant and two rows for the same
    moment compare equal.
    """
    parsed = parse_utc(value)
    if parsed is None:
        return None
    return parsed.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def enum(value: object, allowed: Sequence[str], default: str = "unknown") -> str:
    """Map a value onto a closed vocabulary, or the default."""
    if isinstance(value, str) and value in allowed:
        return value
    return default


def strict_bool(value: object) -> bool:
    """A STRICT boolean.

    Only a real bool counts. bool("false") is True, so accepting a
    string here would let a writer assert `verified` with the literal
    text "false".
    """
    return value is True


def append_rows(rows: Iterable[dict], path: str) -> int:
    """Append rows to the journal, using O_APPEND.

    O_APPEND is the safe primitive: a crash mid-write can lose the
    last line, but it can never truncate the file. (The os.replace
    trap: writing a temp file and renaming it over the destination
    REPLACES the destination, which is a total-file-overwrite.)
    """
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    written = 0
    with open(path, "a", encoding="utf-8") as handle:
        for row in rows:
            line = json.dumps(row, sort_keys=True, separators=(",", ":")) + "\n"
            handle.write(line)
            written += 1
    return written


# ---------------------------------------------------------------------------
# the lanes whose runners report into the journal
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Lane:
    """One lane, and the job id the runner reports under."""

    job_id: str
    #: The phase the lane's work is in when it fails.
    phase: str


#: Quinn's own lanes. Only these are reported by this writer: the other
#: three bots write their own rows through their own writers.
LANES = (
    Lane("df-pm", "media"),
    Lane("pv-pm", "media"),
    Lane("linkedin-daily", "deliver"),
)


#: Run outcomes that are a DECISION, not a failure. The lane did not
#: deliver because there was nothing eligible to deliver, so they must
#: never become an incident.
SKIP_STATUSES = frozenset({
    "skipped_no_topic",
    "skipped_missing_facts",
    "not_a_new_run",
    "skipped",
})

#: The phrases that mark a receipt as describing a lane that did not
#: deliver. Deliberately specific: a broad marker would turn a skip
#: into a failure.
FAILURE_MARKERS = (
    "automation_failed",
    "stopped before media",
    "no_eligible_dark_topic",
    "no eligible topic",
    "blocked at",
    "blocked for",
    "was blocked",
    "were blocked",
    "production is blocked",
    "quality exception",
    "render is incomplete",
    "no validated final.mp4",
    "no scene was signed off",
    "did not match its planned context",
    "orchestrator: failed",
    "failed",
)


def receipt_failed(summary: str) -> bool:
    """True when a receipt describes a lane that did not deliver."""
    if not summary:
        return False
    lowered = summary.lower()
    return any(marker in lowered for marker in FAILURE_MARKERS)


#: Which status transitions are allowed. A terminal verified incident
#: is never re-opened by a later failure of the same signature.
ALLOWED_TRANSITIONS = {
    "detected": {"classified", "requires_attention", "failed"},
    "classified": {"retrying", "requires_attention", "failed", "verified"},
    "retrying": {"verified", "requires_attention", "failed", "classified", "retrying"},
    "requires_attention": {"verified", "failed", "retrying"},
    "failed": {"retrying", "requires_attention", "verified"},
    "verified": set(),
}


def may_transition(old_status: str, new_status: str) -> bool:
    """Whether new_status may follow old_status."""
    if old_status == new_status:
        return False
    if old_status not in ALLOWED_TRANSITIONS:
        return True
    return new_status in ALLOWED_TRANSITIONS[old_status]


def classified_is_retryable(classified_as: str) -> bool:
    """Whether a class licenses an automatic retry.

    Derived from the class, never stored independently, so the two can
    never disagree.
    """
    return classified_as in ("transient", "provider", "rate", "admission")

def read_journal(path: str) -> List[dict]:
    """Read the journal rows, skipping anything malformed."""
    rows: List[dict] = []
    try:
        with open(path, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict):
                    rows.append(parsed)
    except FileNotFoundError:
        return []
    except OSError:
        return []
    return rows


def latest_by_key(rows: Iterable[dict]) -> dict:
    """The newest row per incident key, by actual timestamp."""
    latest: dict = {}
    for row in rows:
        key = row.get("incidentKey")
        if not isinstance(key, str) or not DIGEST_RE.match(key):
            continue
        stamp = row.get("updatedAt") or row.get("detectedAt") or ""
        prior = latest.get(key)
        if prior is None:
            latest[key] = row
            continue
        prior_stamp = prior.get("updatedAt") or prior.get("detectedAt") or ""
        if stamp >= prior_stamp:
            latest[key] = row
    return latest


def report_outcome(
    lane: Lane,
    *,
    status: str,
    stage: Optional[str],
    run_id: Optional[str],
    detected_at: Optional[str],
    summary: str,
    path: str,
    dry_run: bool = False,
) -> dict:
    """Report ONE native run outcome into the recovery journal.

    This is the integration point for a lane's own runner: the runner
    already knows, from its own durable stage artifacts, which stage
    failed and whether the run then completed. That outcome is reported
    here instead of being re-derived from a log.

    The writer REPORTS. It never starts, restarts, publishes or sends
    anything: a reported outcome can only move a row between the
    contract's statuses. Recovery itself is the lane's job.

    A successful outcome is not an incident: it may only close an
    incident that already exists for the same day.
    """
    if lane.job_id not in ALLOWED_JOB_IDS:
        return {"ok": False, "reason": "job_not_allowed"}

    stamp = strict_utc(detected_at) or utc_now()
    summary_text = summary if isinstance(summary, str) else ""
    current = latest_by_key(read_journal(path))

    phase = enum(stage or lane.phase, PHASES, "unknown")
    classification = classify(summary_text, phase=phase)
    classified_as = enum(classification.classified_as, CLASSES, "unknown")
    safe_cause = enum(classification.safe_cause, CAUSES, "unknown")

    # ---- a successful run is not an incident --------------------
    if status == "success":
        # The run is itself the evidence of completion, so the key is
        # derived from the lane and the DAY, never from raw output.
        key = opaque_key(lane.job_id, "completed", stamp[:10])
        row = {
            "incidentKey": key,
            "jobId": lane.job_id,
            "phase": phase,
            "status": "verified",
            "classifiedAs": classified_as,
            "safeCause": "resume_from_artifact",
            "attempt": 0,
            "maxAttempts": DEFAULT_MAX_ATTEMPTS,
            "detectedAt": stamp,
            "updatedAt": stamp,
            "nextCheckAt": None,
            "autoRecoverAllowed": False,
            "verified": True,
        }
        prior = current.get(key)
        if prior is not None and prior.get("status") == "verified":
            return {"ok": True, "written": 0, "incidentKey": key,
                    "reason": "already_verified"}
        if dry_run:
            return {"ok": True, "written": 0, "incidentKey": key,
                    "reason": "dry_run"}
        written = append_rows([row], path)
        return {"ok": True, "written": written, "incidentKey": key,
                "reason": "verified"}

    # ---- a skip is a decision, not a failure --------------------
    if status in SKIP_STATUSES:
        # The lane did not deliver because there was nothing eligible
        # to deliver. That must never become an incident.
        return {"ok": True, "written": 0, "reason": "not_a_failure"}

    # ---- a failed run becomes an incident -----------------------
    if not receipt_failed(summary_text):
        # A non-failure outcome that is not success is NOT an incident
        # and must not be written.
        return {"ok": True, "written": 0, "reason": "not_a_failure"}

    signature = classification.matched or ""
    key = opaque_key(lane.job_id, phase, signature or "failed")
    prior = current.get(key)
    attempt = 0
    if prior is not None:
        try:
            attempt = int(prior.get("attempt") or 0)
        except (TypeError, ValueError):
            attempt = 0
    max_attempts = DEFAULT_MAX_ATTEMPTS
    if prior is not None and isinstance(prior.get("maxAttempts"), int):
        max_attempts = max(1, min(int(prior["maxAttempts"]), MAX_ATTEMPT))
    if prior is not None:
        # A further failure of the same signature IS another attempt:
        # the counter must advance so the bounded-attempts rule fires.
        attempt = attempt + 1
    attempt = max(0, min(attempt, MAX_ATTEMPT))
    if attempt >= max_attempts:
        attempt = max_attempts

    retryable = classified_is_retryable(classified_as)
    row = {
        "incidentKey": key,
        "jobId": lane.job_id,
        "phase": phase,
        "status": "retrying" if retryable else "requires_attention",
        "classifiedAs": classified_as,
        "safeCause": safe_cause,
        "attempt": attempt,
        "maxAttempts": max_attempts,
        "detectedAt": (strict_utc(prior.get("detectedAt")) or stamp) if prior else stamp,
        "updatedAt": stamp,
        "nextCheckAt": None,
        "autoRecoverAllowed": retryable,
        "verified": False,
    }

    if prior is not None and prior.get("status") == "verified":
        # A terminal verified incident is never re-opened by a later
        # failure of the same signature.
        return {"ok": True, "written": 0, "incidentKey": key,
                "reason": "already_verified"}

    same_status = prior is not None and str(prior.get("status")) == row["status"]
    attempt_advanced = False
    if same_status:
        try:
            attempt_advanced = row["attempt"] > int(prior.get("attempt") or 0)
        except (TypeError, ValueError):
            attempt_advanced = False
    if (
        prior is not None
        and not attempt_advanced
        and not may_transition(str(prior.get("status")), row["status"])
    ):
        return {"ok": True, "written": 0, "incidentKey": key,
                "reason": "transition_not_allowed"}

    if dry_run:
        return {"ok": True, "written": 0, "incidentKey": key, "reason": "dry_run"}
    written = append_rows([row], path)
    return {"ok": True, "written": written, "incidentKey": key,
            "reason": "recorded"}


def main(argv: Optional[Sequence[str]] = None) -> int:
    """Report one native run outcome from the command line."""
    parser = argparse.ArgumentParser(description=__doc__.split(chr(10), 1)[0])
    parser.add_argument("--job", required=True, help="the allowlisted job id")
    parser.add_argument("--status", required=True, help="the run outcome")
    parser.add_argument("--stage", default=None, help="the stage that failed")
    parser.add_argument("--run-id", default=None, help="the run identifier")
    parser.add_argument("--detected-at", default=None, help="strict UTC instant")
    parser.add_argument("--summary", default="", help="a bounded failure description")
    parser.add_argument("--journal", required=True, help="the journal path")
    parser.add_argument("--dry-run", action="store_true", help="report, do not write")
    args = parser.parse_args(list(argv) if argv is not None else None)
    lane = None
    for candidate in LANES:
        if candidate.job_id == args.job:
            lane = candidate
            break
    if lane is None:
        print(json.dumps({"ok": False, "reason": "job_not_allowed"}))
        return 2
    result = report_outcome(
        lane,
        status=args.status,
        stage=args.stage,
        run_id=args.run_id,
        detected_at=args.detected_at,
        summary=args.summary,
        path=args.journal,
        dry_run=args.dry_run,
    )
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
