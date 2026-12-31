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
import fcntl
import stat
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


MAX_JOURNAL_BYTES = 1024 * 1024

def _safe_fd(path, write=False):
    parent=os.path.dirname(os.path.abspath(path))
    if os.path.realpath(parent)!=parent:
        raise ValueError("linked journal directory")
    if write:
        os.makedirs(parent,mode=0o700,exist_ok=True)
    if os.path.realpath(parent)!=parent:
        raise ValueError("linked journal directory")
    flags=os.O_NONBLOCK|os.O_NOFOLLOW|(os.O_RDWR|os.O_APPEND|os.O_CREAT if write else os.O_RDONLY)
    fd=os.open(path,flags,0o600)
    st=os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_size>MAX_JOURNAL_BYTES:
        os.close(fd)
        raise ValueError("unsafe or oversized journal")
    return fd

def _read_fd(fd):
    os.lseek(fd,0,os.SEEK_SET)
    chunks=[];total=0
    while True:
        chunk=os.read(fd,65536)
        if not chunk:break
        total+=len(chunk)
        if total>MAX_JOURNAL_BYTES:raise ValueError("oversized journal")
        chunks.append(chunk)
    rows=[]
    for line in b"".join(chunks).splitlines():
        if len(line)>4096:continue
        try: row=json.loads(line)
        except (ValueError,UnicodeError):continue
        if isinstance(row,dict):rows.append(row)
    return rows

def _append_fd(fd,row):
    payload=(json.dumps(row,sort_keys=True,separators=(",",":"))+"\n").encode()
    if os.fstat(fd).st_size+len(payload)>MAX_JOURNAL_BYTES:
        raise ValueError("journal full")
    if os.write(fd,payload)!=len(payload):raise OSError("short journal write")
    os.fsync(fd)

def append_rows(rows: Iterable[dict], path: str) -> int:
    fd=_safe_fd(path,True)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        count=0
        for row in rows:_append_fd(fd,row);count+=1
        return count
    finally:
        os.close(fd)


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
    try:fd=_safe_fd(path)
    except FileNotFoundError:return []
    try:return _read_fd(fd)
    finally:os.close(fd)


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
    lane: Lane, *, status: str, stage: Optional[str], run_id: Optional[str],
    detected_at: Optional[str], summary: str, path: str, dry_run: bool=False,
    verified: bool=False,
) -> dict:
    """One native occurrence, not one failure signature or calendar day.

    Only a caller holding the native successful completion proof may pass
    verified=True. A normal success never creates an incident. Repeated
    terminal receipts are observations, not new recovery attempts.
    """
    if lane.job_id not in ALLOWED_JOB_IDS:
        return {"ok":False,"reason":"job_not_allowed"}
    stamp=strict_utc(detected_at)
    if not stamp or not isinstance(run_id,str) or not re.fullmatch(r"[A-Za-z0-9_.:/-]{1,160}",run_id):
        return {"ok":False,"written":0,"reason":"missing_occurrence_or_timestamp"}
    if status in SKIP_STATUSES or status=="awaiting_visual_review":
        return {"ok":True,"written":0,"reason":"not_a_failure"}
    if status=="success" and verified is not True:
        return {"ok":True,"written":0,"reason":"completion_not_verified"}
    summary_text=summary if isinstance(summary,str) else ""
    if status!="success" and status not in {"failed","acceptance_failed","publication_failed"}:
        return {"ok":True,"written":0,"reason":"not_a_failure"}
    key=opaque_key("native-occurrence-v2",lane.job_id,run_id)
    # A successful run with no journal must not create a blank journal.
    if status=="success" and not os.path.lexists(path):
        return {"ok":True,"written":0,"reason":"no_matching_incident"}
    if dry_run:
        return {"ok":True,"written":0,"incidentKey":key,"reason":"dry_run"}
    try:
        fd=_safe_fd(path,True)
        try:
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            prior=latest_by_key(_read_fd(fd)).get(key)
            if prior:
                old_stamp=parse_utc(prior.get("updatedAt"))
                old_detect=parse_utc(prior.get("detectedAt"))
                fields={"incidentKey","jobId","phase","status","classifiedAs","safeCause","attempt",
                        "maxAttempts","detectedAt","updatedAt","nextCheckAt","autoRecoverAllowed","verified"}
                if (set(prior)!=fields or not old_stamp or not old_detect or old_stamp<old_detect
                    or prior.get("jobId")!=lane.job_id or prior.get("phase") not in PHASES
                    or prior.get("classifiedAs") not in CLASSES or prior.get("safeCause") not in CAUSES
                    or type(prior.get("attempt")) is not int or type(prior.get("maxAttempts")) is not int
                    or not 0<=prior["attempt"]<=prior["maxAttempts"]<=MAX_ATTEMPT
                    or type(prior.get("verified")) is not bool or type(prior.get("autoRecoverAllowed")) is not bool):
                    return {"ok":False,"written":0,"reason":"invalid_prior_incident"}
                if prior.get("verified") is True or prior.get("status")=="verified":
                    return {"ok":True,"written":0,"reason":"already_verified"}
                if parse_utc(stamp)<=old_stamp:
                    return {"ok":True,"written":0,"reason":"stale_or_duplicate_receipt"}
                if status!="success":
                    # A second failure report is not evidence of an actual retry.
                    return {"ok":True,"written":0,"reason":"incident_already_observed"}
            if status=="success":
                if not prior or prior.get("status") not in {"detected","classified","retrying","requires_attention","failed"}:
                    return {"ok":True,"written":0,"reason":"no_matching_incident"}
                # Preserve occurrence identity, original phase and detection instant.
                row=dict(prior,status="verified",safeCause="resume_from_artifact",
                         updatedAt=stamp,nextCheckAt=None,autoRecoverAllowed=False,verified=True)
            else:
                phase=enum(stage or lane.phase,PHASES,"unknown")
                classification=classify(summary_text,phase=phase)
                classified_as=enum(classification.classified_as,CLASSES,"unknown")
                retryable=classified_is_retryable(classified_as)
                row={"incidentKey":key,"jobId":lane.job_id,"phase":phase,
                     "status":"requires_attention",
                     "classifiedAs":classified_as,"safeCause":enum(classification.safe_cause,CAUSES,"unknown"),
                     "attempt":0,"maxAttempts":DEFAULT_MAX_ATTEMPTS,"detectedAt":stamp,"updatedAt":stamp,
                     "nextCheckAt":None,"autoRecoverAllowed":retryable,"verified":False}
            _append_fd(fd,row)
            return {"ok":True,"written":1,"incidentKey":key,"reason":row["status"]}
        finally:os.close(fd)
    except (OSError,ValueError,TypeError):
        return {"ok":False,"written":0,"reason":"unsafe_busy_or_invalid_journal"}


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
