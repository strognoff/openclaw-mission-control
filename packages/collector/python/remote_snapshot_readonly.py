#!/usr/bin/env python3
"""Bounded, read-only snapshot reader for an OpenClaw agent host.

This script is the payload of the Mission Control SSH pull. It is pushed on
stdin and executed as `python3 -`, so it takes NO arguments: there is no
channel through which a UI, a config field or a remote peer could inject a
command, a path or a parameter.

It reads exactly three things, all read-only:

  1. the OpenClaw cron job table, through a read-only sqlite connection
     (mode=ro plus PRAGMA query_only=ON) selecting allowlisted columns only;
  2. the host's own /proc counters (load, memory, cpu) and its root filesystem
     usage;
  3. the local gateway's loopback readiness document (/readyz on 127.0.0.1).

It reads NO configuration file. The readiness port is the fixed, verified
18789 that every agent host serves on its own loopback, so the private
OpenClaw host config (which holds the gateway auth token) is never
opened, never parsed and never copied out of.

A field the readiness document does not carry is reported as unknown
(None). It is never derived from a neighbouring field: a gateway that
answers 200 without a core-readiness flag has an UNKNOWN core, not a
ready one.

It writes exactly one JSON envelope on stdout. It never writes a file, never
opens a socket other than to 127.0.0.1, never follows a redirect, and never
forwards a job description, a job payload, a log line or a file path. A
failure is reported as a short, path-free label; nothing is guessed and no
value is carried over from an earlier run.

The cron query below is kept in sync with `cron_jobs_readonly.py` (the local
helper) by `test/remote-helper.test.ts`.
"""

from __future__ import annotations

import json
import datetime
import glob
import hashlib
import re
import stat
import os
import socket
import sqlite3
import sys
import time
import urllib.request

# Runtime state fields that may leave the host. Nothing else from
# `state_json` is read.
STATE_PATHS = (
    "$.runningAtMs",
    "$.lastRunAtMs",
    "$.lastRunStatus",
    "$.lastDurationMs",
    "$.nextRunAtMs",
)

MAX_ROWS = 200
MAX_BYTES = 256 * 1024
MAX_NAME = 120
MAX_ERROR = 160
MAX_FAILING = 10

# Recovery progress (optional, bounded, native-file read).
# The recovery journal is a JSONL file the bot's OWN recovery code writes.
# It is read here with the same discipline as everything else: a fixed
# path discovered from the account's home, a hard byte cap, a hard row
# cap, a closed vocabulary, and no raw text ever crossing the boundary.
#
# PRIVACY RULES enforced here (do not loosen):
#  - BOOLEANS are strictly typed: bool("false") is True, so the string
#    "false" would wrongly read as truthy. Only a real bool counts.
#    A string must never be able to assert `verified`.
#  - LABELS are allowlisted, never taken from the incident. A writer
#    that invents a label gets the label dropped.
#  - KEYS must match the opaque digest shape exactly.
#  - TIMESTAMPS must be strict UTC ISO-8601.
RECOVERY_MAX_BYTES = 64 * 1024
RECOVERY_MAX_ROWS = 200
RECOVERY_MAX_ACTIVE = 20
RECOVERY_MAX_RECENT = 20
RECOVERY_MAX_LABEL = 120
RECOVERY_MAX_KEY = 96
RECOVERY_MAX_ATTEMPT = 99
RECOVERY_MAX_MAX_ATTEMPTS = 99
# Cap on how many MALFORMED lines are examined. A journal that is mostly
# garbage must not be able to make the reader walk the whole file: the
# malformed budget is counted separately from the row budget.
RECOVERY_MAX_MALFORMED = 100

# NOTE: this tuple is the canonical status vocabulary and must stay
# identical to RECOVERY_STATUSES in packages/shared/src/recovery.ts.
# "unknown" is deliberately NOT a status: an unrecognised status degrades
# to "detected", which is where a recovery legitimately starts. The
# drift test in test/recovery-contract-drift.test.ts enforces this.
RECOVERY_STATUSES = (
    "detected",
    "classified",
    "retrying",
    "verified",
    "requires_attention",
    "failed",
)
RECOVERY_PHASES = (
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
)
RECOVERY_CLASSES = (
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
RECOVERY_CAUSES = (
    "unknown",
    "resume_from_artifact",
    "retry_same_stage",
    "await_credentials",
    "await_input",
    "await_capacity",
    "hold_for_review",
)

# Statuses that mean the incident is no longer being worked on. These
# go to "recent". Anything else that is not in-flight is neither active
# nor recent - it is stale or unknown and is not shown as work.
RECOVERY_TERMINAL_STATUSES = ("verified", "requires_attention", "failed")
RECOVERY_ACTIVE_STATUSES = ("detected", "classified", "retrying")

# The opaque incident digest shape. Must stay identical to
# RECOVERY_INCIDENT_DIGEST_RE in packages/shared/src/recovery-allowlist.ts.
_RECOVERY_DIGEST_RE = re.compile(r"^inc_[0-9a-f]{16}$")

# Strict UTC ISO-8601. Must stay identical to pickStrictUtcIso in
# packages/shared/src/recovery-normalise.ts.
_RECOVERY_UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)$")

# Allowlisted recovery job ids. Must stay identical to
# RECOVERY_JOB_IDS in packages/shared/src/recovery-allowlist.ts.
RECOVERY_JOB_IDS = (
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
)

# Allowlisted recovery job ids -> fixed label. Must stay identical to
# RECOVERY_JOB_LABELS in packages/shared/src/recovery-allowlist.ts.
RECOVERY_JOB_LABELS = {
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

SQLITE_TIMEOUT_S = 0.2
# The verified local readiness port every agent host serves. It is a
# constant on purpose: discovering it would mean reading the private
# OpenClaw host config, which this script must never open.
READY_PORT = 18789
READY_TIMEOUT_S = 2.0
READY_MAX_BYTES = 64 * 1024
CPU_SAMPLE_S = 0.05


# --------------------------------------------------------------------------
# paths (discovered, never supplied)
# --------------------------------------------------------------------------


def home() -> str:
    """The remote account's home directory."""
    try:
        return os.path.expanduser("~")
    except Exception:
        return ""


def state_db_path() -> str:
    """The OpenClaw state database of the remote account."""
    return os.path.join(home(), ".openclaw", "state", "openclaw.sqlite")


# --------------------------------------------------------------------------
# cron table (read-only)
# --------------------------------------------------------------------------


def build_query(guard_json: bool) -> str:
    """SELECT over the allowlisted columns only."""
    cols = ["job_id", "name", "enabled"]
    for path in STATE_PATHS:
        if guard_json:
            # One malformed state_json must not cost us the other jobs.
            cols.append(
                "CASE WHEN json_valid(state_json) "
                "THEN json_extract(state_json, '%s') END" % path
            )
        else:
            cols.append("json_extract(state_json, '%s')" % path)
    return (
        "SELECT "
        + ", ".join(cols)
        + " FROM cron_jobs WHERE enabled = 1 ORDER BY job_id LIMIT ?"
    )


def read_rows(db_path: str, max_rows: int):
    """Read the enabled jobs. The connection is always closed."""
    uri = "file:" + db_path.replace("?", "%3f").replace("#", "%23") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=SQLITE_TIMEOUT_S)
    try:
        con.execute("PRAGMA query_only=ON")
        try:
            con.execute("SELECT json_valid('{}')").fetchone()
            guard_json = True
        except sqlite3.Error:
            guard_json = False
        cursor = con.execute(build_query(guard_json), (max_rows + 1,))
        return cursor.fetchall()
    finally:
        con.close()


def to_job(row) -> dict:
    """Map one row onto the raw job shape the collector already maps."""
    (
        job_id,
        name,
        enabled,
        running_at,
        last_run_at,
        last_status,
        last_duration,
        next_run,
    ) = row

    running = running_at is not None
    status = (
        "running"
        if running
        else (last_status if isinstance(last_status, str) and last_status else "unknown")
    )
    return {
        "id": job_id,
        "name": (name or job_id or "")[:MAX_NAME],
        "enabled": bool(enabled),
        "status": status,
        "state": {
            "lastRunStatus": last_status if isinstance(last_status, str) else None,
            "lastRunAtMs": last_run_at,
            "nextRunAtMs": next_run,
            "lastDurationMs": last_duration if isinstance(last_duration, int) else None,
            "runningAtMs": running_at,
        },
    }


# --------------------------------------------------------------------------
# host metrics (read-only)
# --------------------------------------------------------------------------


def read_load() -> dict:
    out = {"load1": None, "load5": None, "load15": None}
    try:
        with open("/proc/loadavg", "r", encoding="utf-8") as handle:
            parts = handle.read().strip().split()
        for key, index in (("load1", 0), ("load5", 1), ("load15", 2)):
            try:
                value = float(parts[index])
            except (IndexError, ValueError):
                continue
            if value == value and abs(value) != float("inf"):
                out[key] = value
    except Exception:
        pass
    return out


def read_mem() -> dict:
    out = {"ramUsedBytes": None, "ramTotalBytes": None}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as handle:
            text = handle.read()
    except Exception:
        return out

    values = {}
    for line in text.splitlines():
        key, _, rest = line.partition(":")
        parts = rest.split()
        if not parts:
            continue
        try:
            values[key] = int(parts[0]) * 1024
        except ValueError:
            continue
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    if total is not None:
        out["ramTotalBytes"] = total
        if available is not None:
            out["ramUsedBytes"] = max(0, total - available)
    return out


def read_disk() -> dict:
    out = {"diskUsedBytes": None, "diskTotalBytes": None}
    try:
        stats = os.statvfs("/")
        block = stats.f_frsize or stats.f_bsize
        total = block * stats.f_blocks
        free = block * stats.f_bfree
        out["diskTotalBytes"] = total
        out["diskUsedBytes"] = max(0, total - free)
    except Exception:
        pass
    return out


def read_cpu() -> float | None:
    """Busy percentage from two /proc/stat samples."""

    def sample():
        try:
            with open("/proc/stat", "r", encoding="utf-8") as handle:
                for line in handle:
                    if not line.startswith("cpu "):
                        continue
                    nums = [float(v) for v in line.split()[1:]]
                    if len(nums) < 5:
                        return None
                    return nums
        except Exception:
            return None
        return None

    first = sample()
    if first is None:
        return None
    time.sleep(CPU_SAMPLE_S)
    second = sample()
    if second is None:
        return None

    def totals(nums):
        idle = nums[3] + nums[4]
        return idle, sum(nums)

    idle1, total1 = totals(first)
    idle2, total2 = totals(second)
    d_total = total2 - total1
    d_idle = idle2 - idle1
    if d_total <= 0:
        return None
    busy = (d_total - d_idle) / d_total * 100.0
    if busy < 0:
        return 0.0
    if busy > 100:
        return 100.0
    return busy


# --------------------------------------------------------------------------
# gateway readiness (loopback only)
# --------------------------------------------------------------------------


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects: a redirect could point away from loopback."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_readyz() -> dict:
    """Read the local gateway readiness document. Never leaves loopback."""
    out = {
        "observed": False,
        "ready": None,
        "coreReady": None,
        "status": None,
        "uptimeMs": None,
        "failing": [],
        "hostCpuUtilization": None,
        "eventLoopDelayP99Ms": None,
    }
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _NoRedirect,
    )
    url = "http://127.0.0.1:%d/readyz" % READY_PORT
    try:
        with opener.open(url, timeout=READY_TIMEOUT_S) as response:
            body = response.read(READY_MAX_BYTES + 1)
    except Exception:
        return out
    if len(body) > READY_MAX_BYTES:
        return out
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
    except Exception:
        return out
    if not isinstance(parsed, dict):
        return out

    event_loop = parsed.get("eventLoop")
    if not isinstance(event_loop, dict):
        event_loop = {}
    breakdown = event_loop.get("cpuBreakdown")
    if not isinstance(breakdown, dict):
        breakdown = {}

    failing = parsed.get("failing")
    labels = []
    if isinstance(failing, list):
        for item in failing:
            if not isinstance(item, str):
                continue
            label = item.strip()[:80]
            if label:
                labels.append(label)
            if len(labels) >= MAX_FAILING:
                break

    out["observed"] = True
    out["ready"] = parsed.get("ready") if isinstance(parsed.get("ready"), bool) else None
    out["coreReady"] = (
        parsed.get("coreReady") if isinstance(parsed.get("coreReady"), bool) else None
    )
    ready = out["ready"]
    out["status"] = "ready" if ready is True else ("degraded" if ready is False else "unknown")
    uptime = parsed.get("uptimeMs")
    out["uptimeMs"] = uptime if isinstance(uptime, (int, float)) else None
    out["failing"] = labels
    utilization = breakdown.get("hostUtilization")
    out["hostCpuUtilization"] = (
        utilization if isinstance(utilization, (int, float)) else None
    )
    delay = event_loop.get("delayP99Ms")
    out["eventLoopDelayP99Ms"] = delay if isinstance(delay, (int, float)) else None
    return out


# --------------------------------------------------------------------------
# envelope
# --------------------------------------------------------------------------


# --------------------------------------------------------------------------
# session usage (read-only)
# --------------------------------------------------------------------------
#
# The runtime keeps its own per-agent usage store with the measured token
# counters and the runtime's cost counters. The four SELECTs below are kept
# byte-identical with `usage_readonly.py` (the local helper) by
# `test/usage-helper-sync.test.ts`, so a host read over SSH reports exactly
# the same numbers as the same host read locally.
#
# A host with no usage store reports no usage at all ("usage": null). It is
# never reported as zero, and a cost that could not be determined stays
# null.

USAGE_QUARTER_AGGREGATE = (
    "SELECT SUM(input), SUM(output), SUM(cache_read), SUM(cache_write),"
    " SUM(total_tokens), SUM(total_cost), SUM(missing_cost_entries),"
    " SUM(cache_unmeasured_input), COUNT(*) FROM session_usage_quarters"
    " WHERE quarter_time >= ? AND quarter_time < ?"
)

USAGE_MODEL_AGGREGATE = (
    "SELECT provider, model, SUM(input), SUM(output), SUM(cache_read),"
    " SUM(cache_write), SUM(total_tokens), SUM(total_cost),"
    " SUM(missing_cost_entries), SUM(cache_unmeasured_input), SUM(calls)"
    " FROM session_usage_models WHERE quarter_time >= ? AND quarter_time < ?"
    " GROUP BY provider, model ORDER BY SUM(total_tokens) DESC LIMIT ?"
)

USAGE_CALL_AGGREGATE = (
    "SELECT SUM(calls) FROM session_usage_models"
    " WHERE quarter_time >= ? AND quarter_time < ?"
)

USAGE_UNTIMED_COUNT = (
    "SELECT COUNT(*) FROM session_usage_quarters WHERE quarter_time = -1"
)

USAGE_MAX_MODELS = 20
USAGE_MAX_AGENT_DBS = 8
USAGE_QUERY_BUDGET_S = 0.4


def usage_iso_ms(ms: int) -> str:
    """An ISO 8601 UTC timestamp."""
    return (
        datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def usage_window_bounds(now_ms: int):
    """The current UTC calendar day and month, as half-open millisecond ranges."""
    now = datetime.datetime.fromtimestamp(now_ms / 1000.0, datetime.timezone.utc)
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    if now.month == 12:
        month_end = datetime.datetime(now.year + 1, 1, 1, tzinfo=datetime.timezone.utc)
    else:
        month_end = datetime.datetime(now.year, now.month + 1, 1, tzinfo=datetime.timezone.utc)
    return (
        int(day_start.timestamp() * 1000),
        int((day_start + datetime.timedelta(days=1)).timestamp() * 1000),
        int(month_start.timestamp() * 1000),
        int(month_end.timestamp() * 1000),
    )


def usage_number(value):
    """A finite float, or None. Never turns an unknown into a zero."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        if number != number or number in (float("inf"), float("-inf")):
            return None
        return number
    return None


def usage_sum_or_unknown(value, count):
    """Zero for an empty window; unknown when the column was not measured."""
    if count == 0:
        return 0.0
    return usage_number(value)


def usage_coverage(missing, unmeasured):
    """Whether the window's usage could be priced completely."""
    if missing is None and unmeasured is None:
        return "unknown"
    if missing == 0 and unmeasured == 0:
        return "complete"
    return "partial"


def usage_cost(amount, missing, unmeasured):
    """The cost block for a window."""
    return {
        "amount": amount,
        "currency": "USD",
        "basis": "runtime-estimated",
        "coverage": usage_coverage(missing, unmeasured),
        "missingCostEntries": None if missing is None else int(missing),
        "cacheUnmeasuredInputTokens": None if unmeasured is None else unmeasured,
    }


def usage_tokens(inp, out, cache_read, cache_write, total):
    """The token block for a window."""
    return {
        "input": inp,
        "output": out,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
        "total": total,
    }


def usage_text(value):
    """A non-empty string, or None."""
    if isinstance(value, str) and value.strip():
        return value[:120]
    return None


def usage_window(period, start_ms, end_ms, row, calls):
    """Map one aggregate row onto a window."""
    (
        inp,
        out,
        cache_read,
        cache_write,
        total,
        cost,
        missing,
        unmeasured,
        count,
    ) = row
    return {
        "period": period,
        "startAt": usage_iso_ms(start_ms),
        "endAt": usage_iso_ms(end_ms),
        "tokens": usage_tokens(
            usage_sum_or_unknown(inp, count),
            usage_sum_or_unknown(out, count),
            usage_sum_or_unknown(cache_read, count),
            usage_sum_or_unknown(cache_write, count),
            usage_sum_or_unknown(total, count),
        ),
        "cost": usage_cost(
            usage_sum_or_unknown(cost, count),
            usage_sum_or_unknown(missing, count),
            usage_sum_or_unknown(unmeasured, count),
        ),
        "calls": calls,
    }


def usage_agent_databases():
    """Discover the per-agent stores on this host."""
    found = []
    state_db = state_db_path()
    agents_root = os.path.join(home(), ".openclaw", "agents")
    scope = os.path.realpath(agents_root)
    def admit(candidate):
        real = os.path.realpath(candidate)
        if os.path.commonpath((scope, real)) == scope and not os.path.islink(candidate) and os.path.isfile(real) and real not in found:
            found.append(real)
    try:
        if os.path.exists(state_db):
            uri = "file:" + state_db.replace("?", "%3f").replace("#", "%23") + "?mode=ro"
            con = sqlite3.connect(uri, uri=True, timeout=SQLITE_TIMEOUT_S)
            try:
                con.execute("PRAGMA query_only=ON")
                root = os.path.dirname(os.path.dirname(os.path.abspath(state_db)))
                for (path,) in con.execute(
                    "SELECT path FROM agent_databases ORDER BY agent_id LIMIT ?",
                    (USAGE_MAX_AGENT_DBS,),
                ):
                    if not isinstance(path, str) or not path:
                        continue
                    candidate = path if os.path.isabs(path) else os.path.join(root, path)
                    admit(candidate)
            finally:
                con.close()
    except Exception:
        found = []
    if not found:
        agents_root = os.path.join(home(), ".openclaw", "agents")
        try:
            for candidate in sorted(
                glob.glob(os.path.join(agents_root, "*", "agent", "*.sqlite"))
            )[:USAGE_MAX_AGENT_DBS]:
                admit(candidate)
        except Exception:
            pass
    return found


def usage_read(db_path: str, now_ms: int, deadline=None):
    """Read one agent store's day and month usage."""
    day_start, day_end, month_start, month_end = usage_window_bounds(now_ms)
    uri = "file:" + db_path.replace("?", "%3f").replace("#", "%23") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=SQLITE_TIMEOUT_S)
    try:
        con.execute("PRAGMA query_only=ON")
        deadline = deadline if deadline is not None else time.monotonic() + USAGE_QUERY_BUDGET_S
        con.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        day_row = con.execute(USAGE_QUARTER_AGGREGATE, (day_start, day_end)).fetchone()
        month_row = con.execute(USAGE_QUARTER_AGGREGATE, (month_start, month_end)).fetchone()
        day_calls = usage_number(
            con.execute(USAGE_CALL_AGGREGATE, (day_start, day_end)).fetchone()[0]
        )
        month_calls = usage_number(
            con.execute(USAGE_CALL_AGGREGATE, (month_start, month_end)).fetchone()[0]
        )
        model_rows = con.execute(
            USAGE_MODEL_AGGREGATE, (day_start, day_end, USAGE_MAX_MODELS + 1)
        ).fetchall()
        untimed = con.execute(USAGE_UNTIMED_COUNT).fetchone()[0]
    finally:
        con.close()
    return day_row, month_row, day_calls, month_calls, model_rows, untimed


def usage_build(db_path: str, now_ms: int, deadline=None):
    """Build the usage payload for one agent store."""
    (
        day_row,
        month_row,
        day_calls,
        month_calls,
        model_rows,
        untimed,
    ) = usage_read(db_path, now_ms, deadline)
    day_start, day_end, month_start, month_end = usage_window_bounds(now_ms)
    models = []
    for row in model_rows[:USAGE_MAX_MODELS]:
        (
            provider,
            model,
            inp,
            out,
            cache_read,
            cache_write,
            total,
            cost,
            missing,
            unmeasured,
            calls,
        ) = row
        models.append(
            {
                "provider": usage_text(provider),
                "model": usage_text(model),
                "tokens": usage_tokens(
                    usage_sum_or_unknown(inp, 1),
                    usage_sum_or_unknown(out, 1),
                    usage_sum_or_unknown(cache_read, 1),
                    usage_sum_or_unknown(cache_write, 1),
                    usage_sum_or_unknown(total, 1),
                ),
                "cost": usage_cost(
                    usage_sum_or_unknown(cost, 1),
                    usage_sum_or_unknown(missing, 1),
                    usage_sum_or_unknown(unmeasured, 1),
                ),
                "calls": usage_number(calls),
            }
        )
    return {
        "day": usage_window("day", day_start, day_end, day_row, day_calls),
        "month": usage_window("month", month_start, month_end, month_row, month_calls),
        "models": models,
        "truncated": len(model_rows) > USAGE_MAX_MODELS,
        "untimedRows": int(untimed) if untimed is not None else None,
    }


def usage_merge(target, other):
    """Fold a second agent store's usage into the first."""
    for window in ("day", "month"):
        first = target[window]
        second = other[window]
        for key in ("input", "output", "cacheRead", "cacheWrite", "total"):
            if first["tokens"][key] is None or second["tokens"][key] is None:
                first["tokens"][key] = None
            else:
                first["tokens"][key] += second["tokens"][key]
        for key in ("amount", "missingCostEntries", "cacheUnmeasuredInputTokens"):
            if first["cost"][key] is None or second["cost"][key] is None:
                first["cost"][key] = None
            else:
                first["cost"][key] += second["cost"][key]
        first["cost"]["coverage"] = usage_coverage(
            first["cost"]["missingCostEntries"],
            first["cost"]["cacheUnmeasuredInputTokens"],
        )
        if first["calls"] is None or second["calls"] is None:
            first["calls"] = None
        else:
            first["calls"] += second["calls"]
    target["truncated"] = target["truncated"] or other["truncated"]
    if target["untimedRows"] is None or other["untimedRows"] is None:
        target["untimedRows"] = None
    else:
        target["untimedRows"] += other["untimedRows"]
    merged = list(target["models"])
    for model in other["models"]:
        for existing in merged:
            if (
                existing["provider"] == model["provider"]
                and existing["model"] == model["model"]
            ):
                for key in ("input", "output", "cacheRead", "cacheWrite", "total"):
                    if existing["tokens"][key] is None or model["tokens"][key] is None:
                        existing["tokens"][key] = None
                    else:
                        existing["tokens"][key] += model["tokens"][key]
                if existing["cost"]["amount"] is None or model["cost"]["amount"] is None:
                    existing["cost"]["amount"] = None
                else:
                    existing["cost"]["amount"] += model["cost"]["amount"]
                if existing["calls"] is None or model["calls"] is None:
                    existing["calls"] = None
                else:
                    existing["calls"] += model["calls"]
                break
        else:
            merged.append(model)
    merged.sort(
        key=lambda m: m["tokens"]["total"] if m["tokens"]["total"] is not None else -1,
        reverse=True,
    )
    target["models"] = merged


def read_usage(now_ms: int):
    """Read this host's usage. Returns (usage, error_label)."""
    try:
        paths = usage_agent_databases()
        if not paths:
            return None, "usage store not found"
        usage = None
        reported = 0
        deadline = time.monotonic() + USAGE_QUERY_BUDGET_S
        for path in paths:
            if time.monotonic() > deadline:
                break
            try:
                part = usage_build(path, now_ms, deadline)
            except (sqlite3.Error, OSError, ValueError):
                continue
            if usage is None:
                usage = part
            else:
                usage_merge(usage, part)
            reported += 1
        if usage is None:
            return None, "no readable usage stores"
        usage["source"] = "session-usage"
        usage["asOf"] = usage_iso_ms(now_ms)
        usage["timezone"] = "UTC"
        usage["agentDatabases"] = reported
        usage["agentDatabasesMissing"] = len(paths) - reported
        if reported < len(paths):
            for period in ("day", "month"):
                if usage[period]["cost"]["coverage"] == "complete":
                    usage[period]["cost"]["coverage"] = "partial"
        return usage, None
    except Exception as exc:
        message = re.sub(r"/[\w./@+-]{2,}", "<path>", str(exc))
        message = " ".join(message.split())
        return None, (type(exc).__name__ + ": " + message)[:MAX_ERROR]



def short_error(exc: BaseException, db_path: str) -> str:
    """A short, path-free label for a failure."""
    return "cron state read failed"


def fit_bytes(payload: dict, max_bytes: int):
    """Drop rows from the tail until the encoded envelope fits the cap."""
    encoded = json.dumps(payload, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > max_bytes and payload.get("adhocRuns") is not None:
        payload["adhocRuns"] = None
        encoded = json.dumps(payload, separators=(",", ":"))
    while len(encoded.encode("utf-8")) > max_bytes and payload.get("jobs"):
        payload["jobs"].pop()
        payload["truncated"] = True
        encoded = json.dumps(payload, separators=(",", ":"))
    return payload, encoded


def read_log_summary():
    """Sample at most 32768 bytes of today's native JSON log. Never emit message, prompt, paths or trace IDs."""
    day = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
    path = os.path.join(home(), ".openclaw", "logs", "openclaw-"+day+".log")
    try:
        # O_NONBLOCK: opening a FIFO for reading blocks until a writer
        # opens it. With no writer the open would hang forever, so the
        # collector's poll would never return. The non-blocking open
        # fails immediately instead, and the fstat refuses it anyway.
        fd = os.open(
            path,
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0),
        )
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode): return []
            start = max(0, info.st_size-32768); handle.seek(start)
            lines=handle.read(32768).splitlines()
        if start: lines=lines[1:]
    except OSError:
        return []
    groups={}
    def add(level,category,timestamp):
        g=groups.setdefault((level,category),{"level":level,"category":category,"count":0,"firstAt":None,"lastAt":None,"fingerprint":hashlib.sha256((level+":"+category).encode()).hexdigest()[:16]})
        g["count"]+=1
        if timestamp:
            g["firstAt"]=min(g["firstAt"] or timestamp,timestamp)
            g["lastAt"]=max(g["lastAt"] or timestamp,timestamp)
    for raw in lines:
        try:
            row=json.loads(raw);meta=row.get("_meta",{})
            level=str(meta.get("logLevelName","")).upper()
            if level not in ("TRACE","DEBUG","INFO","WARN","WARNING","ERROR","FATAL"):continue
            timestamp=None
            try:
                dt=datetime.datetime.fromisoformat(str(row.get("time","")).replace("Z","+00:00"))
                if dt.tzinfo:timestamp=dt.astimezone(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
            except (ValueError,TypeError):pass
            add("INFO","sample",timestamp)
            if level in ("WARN","WARNING","ERROR","FATAL"):
                add("WARN" if level in ("WARN","WARNING") else "ERROR","native-runtime",timestamp)
        except (ValueError,TypeError,AttributeError):continue
    return list(groups.values())

import urllib.parse
import re

# ADHOC_SHARED_BEGIN
ADHOC_WINDOW_MS = 24 * 3600 * 1000
ADHOC_FRESH_MS = 30 * 60 * 1000
ADHOC_MAX_ROWS = 400
ADHOC_MAX_RUNS = 40
# Fixed output vocabulary. Never emit a slug, token, raw identifier, URL or name.
ADHOC_CATEGORIES = {
    "mc": "Mission Control", "mission-control": "Mission Control",
    "kanban": "Mission Control",
    "linkedin": "LinkedIn", "darkbrief": "Dark Brief", "df": "Dark Brief",
    "pv": "Positive Vibes", "positive-vibes": "Positive Vibes",
    "bd": "Big Dino", "big-dino": "Big Dino", "finance": "Finance",
    "truck": "Big Dino", "friends": "Big Dino",
    "bdf": "Big Dino", "bdt": "Big Dino",
    "cleanup": "Cleanup", "analytics": "Analytics", "heartbeat": "Heartbeat",
}
ADHOC_ACTIONS = {
    "recovery": "recovery", "repair": "repair", "deploy": "deployment",
    "review": "review", "audit": "audit", "check": "check", "fix": "repair",
    "delivery": "delivery", "prevention": "maintenance", "sync": "sync",
    "fullscreen": "fullscreen", "scheduled": "schedule", "adhoc": "ad hoc",
    "responsive": "layout", "preflight": "preflight", "receipt": "delivery",
    "report": "report", "source": "source check", "video": "video",
    "auth": "authentication", "token-cost": "usage", "validation": "validation",
}
# Fixed semantic task titles; never display words from an observed session key.
ADHOC_DESCRIPTIVE_TITLES = [
    ('Finance', ['import', 'subscription', 'evidence'], 'Finance · Import subscription evidence'),
    ('Finance', ['test', 'protected', 'app'], 'Finance · Test protected app'),
    ('Finance', ['production', 'launcher'], 'Finance · Prepare production launcher'),
    ('Finance', ['transaction', 'search'], 'Finance · Improve transaction search'),
    ('Finance', ['transactions', 'search'], 'Finance · Improve transaction search'),
    ('Finance', ['aggregate'], 'Finance · Validate transaction totals'),
    ('Finance', ['amex', 'import'], 'Finance · Import Amex statement'),
    ('Finance', ['base', 'path'], 'Finance · Configure private app path'),
    ('Finance', ['auth'], 'Finance · Validate protected app authentication'),
    ('Finance', ['route'], 'Finance · Review private finance routing'),
    ('Finance', ['reconcile'], 'Finance · Reconcile finance records'),
    ('Mission Control', ['adhoc', 'jarvis'], 'Mission Control · Fix Jarvis ad hoc compatibility'),
    ('Mission Control', ['legacy', 'index'], 'Mission Control · Fix legacy audit index'),
    ('Mission Control', ['adhoc', 'title'], 'Mission Control · Improve task descriptions'),
    ('Mission Control', ['task', 'title'], 'Mission Control · Improve task descriptions'),
    ('Mission Control', ['one', 'board'], 'Mission Control · Merge ad hoc cards into Kanban'),
    ('Mission Control', ['single', 'board'], 'Mission Control · Merge ad hoc cards into Kanban'),
    ('Mission Control', ['kanban', 'adhoc'], 'Mission Control · Integrate ad hoc cards'),
    ('Mission Control', ['ad', 'hoc', 'kanban'], 'Mission Control · Integrate ad hoc cards'),
    ('Mission Control', ['deployment'], 'Mission Control · Prepare dashboard deployment'),
    ('Mission Control', ['deploy'], 'Mission Control · Prepare dashboard deployment'),
    ('Mission Control', ['scheduled', 'next'], 'Mission Control · Show next scheduled job per bot'),
    ('Mission Control', ['scheduled'], 'Mission Control · Refine upcoming job display'),
    ('Mission Control', ['fullscreen'], 'Mission Control · Add fullscreen Kanban'),
    ('Mission Control', ['responsive'], 'Mission Control · Improve responsive dashboard'),
    ('Mission Control', ['token', 'cost'], 'Mission Control · Improve token and cost reporting'),
    ('Mission Control', ['auth'], 'Mission Control · Validate dashboard authentication'),
    ('Mission Control', ['adhoc'], 'Mission Control · Integrate ad hoc cards'),
    ('Big Dino', ['theme', 'selection'], 'Big Dino · Improve theme selection'),
    ('Big Dino', ['theme', 'research'], 'Big Dino · Research episode themes'),
    ('Big Dino', ['truck', 'scene'], 'Big Dino · Review Truck race scenes'),
    ('Big Dino', ['friends', 'scene'], 'Big Dino · Review Friends episode scenes'),
    ('Big Dino', ['playbook'], 'Big Dino · Improve story playbook'),
    ('Big Dino', ['story'], 'Big Dino · Improve episode story'),
    ('Big Dino', ['thumbnail'], 'Big Dino · Review episode thumbnail'),
    ('Big Dino', ['opening'], 'Big Dino · Improve episode opening'),
    ('Big Dino', ['pt', 'br'], 'Big Dino · Check Portuguese reuse'),
    ('Big Dino', ['upload'], 'Big Dino · Verify episode upload'),
    ('LinkedIn', ['receipt'], 'LinkedIn · Reconcile delivery receipts'),
    ('LinkedIn', ['publisher', 'fallback'], 'LinkedIn · Improve publisher fallback'),
    ('LinkedIn', ['date', 'gate'], 'LinkedIn · Validate news freshness gate'),
    ('LinkedIn', ['freshness'], 'LinkedIn · Validate news freshness gate'),
    ('LinkedIn', ['preflight'], 'LinkedIn · Validate render preflight'),
    ('LinkedIn', ['hero'], 'LinkedIn · Review video hero image'),
    ('LinkedIn', ['caption'], 'LinkedIn · Verify caption delivery'),
    ('LinkedIn', ['roundup'], 'LinkedIn · Verify source roundup'),
    ('LinkedIn', ['video'], 'LinkedIn · Recover daily news video'),
    ('Dark Brief', ['trend'], 'Dark Brief · Improve trending topic selection'),
    ('Dark Brief', ['selector'], 'Dark Brief · Improve trending topic selection'),
    ('Dark Brief', ['source'], 'Dark Brief · Verify credible news sources'),
    ('Dark Brief', ['visual'], 'Dark Brief · Improve visual review'),
    ('Dark Brief', ['publish'], 'Dark Brief · Verify video publication'),
    ('Positive Vibes', ['trend'], 'Positive Vibes · Improve trending topic selection'),
    ('Positive Vibes', ['selector'], 'Positive Vibes · Improve trending topic selection'),
    ('Positive Vibes', ['source'], 'Positive Vibes · Verify news sources'),
    ('Positive Vibes', ['visual'], 'Positive Vibes · Review video visuals'),
    ('Analytics', ['competitor'], 'Analytics · Improve competitor comparison'),
    ('Analytics', ['email'], 'Analytics · Improve daily analytics email'),
    ('Heartbeat', ['maintenance'], 'Heartbeat · Review maintenance collision'),
    ('Heartbeat', ['review'], 'Heartbeat · Review runtime checklist'),
    ('Cleanup', ['audit'], 'Cleanup · Verify workspace cleanup audit'),
    ('Mission Control', ['next', 'only'], 'Mission Control · Show next scheduled job per bot'),
    ('Mission Control', ['kanban', 'fix'], 'Mission Control · Refine Kanban board'),
    ('Mission Control', ['kanban', 'repair'], 'Mission Control · Refine Kanban board'),
    ('Mission Control', ['kanban'], 'Mission Control · Work on Kanban display'),
    ('Positive Vibes', ['fix'], 'Positive Vibes · Repair video pipeline'),
    ('Positive Vibes', ['repair'], 'Positive Vibes · Repair video pipeline'),
    ('Positive Vibes', ['recovery'], 'Positive Vibes · Recover video pipeline'),
    ('Dark Brief', ['fix'], 'Dark Brief · Repair video pipeline'),
    ('Dark Brief', ['repair'], 'Dark Brief · Repair video pipeline'),
    ('Dark Brief', ['recovery'], 'Dark Brief · Recover video pipeline'),
    ('LinkedIn', ['recovery'], 'LinkedIn · Recover daily news video'),
    ('Mission Control', ['build'], 'Mission Control · Prepare dashboard build'),
    ('Finance', ['secure', 'staging'], 'Finance · Prepare secure staging'),
    ('Finance', ['evidence', 'import'], 'Finance · Import evidence'),
    ('Finance', ['receipt', 'preview'], 'Finance · Review receipt preview'),
    ('Finance', ['ledger'], 'Finance · Work on finance ledger'),
    ('Finance', ['auth', 'tests'], 'Finance · Test app authentication'),
    ('Finance', ['auth', 'test'], 'Finance · Test app authentication'),
    ('Big Dino', ['local', 'ptbr', 'source', 'truck'], 'Big Dino · Check local Portuguese Truck source'),
    ('Big Dino', ['audit', 'schedule', 'truck'], 'Big Dino · Audit Truck schedule'),
    ('Big Dino', ['schedule', 'thumbnail', 'truck'], 'Big Dino · Review Truck thumbnail and schedule'),
    ('Big Dino', ['private', 'truck', 'upload'], 'Big Dino · Verify private Truck upload'),
    ('Big Dino', ['schedule', 'truck'], 'Big Dino · Review Truck scheduling'),
    ('Big Dino', ['bdt', 'scene'], 'Big Dino · Review Truck race scenes'),
    ('Big Dino', ['bdf', 'scene'], 'Big Dino · Review Friends episode scenes'),
    ('Big Dino', ['bdt', 'story'], 'Big Dino · Improve Truck race story'),
    ('Big Dino', ['bdf', 'story'], 'Big Dino · Improve Friends episode story'),
    ('Big Dino', ['ptbr'], 'Big Dino · Check Portuguese reuse'),
    ('LinkedIn', ['deploy', 'nova'], 'LinkedIn · Deploy publication workflow'),
    ('LinkedIn', ['nova', 'repair'], 'LinkedIn · Repair publication workflow'),
    ('LinkedIn', ['publish'], 'LinkedIn · Publish daily update'),
    ('LinkedIn', ['editor'], 'LinkedIn · Repair post editor'),
    ('Big Dino', ['contract', 'local', 'ptbr', 'source', 'truck'], 'Big Dino · Validate Portuguese Truck source contract'),
    ('Big Dino', ['cover', 'truck', 'verified'], 'Big Dino · Verify Truck cover'),
    ('Big Dino', ['cover', 'truck'], 'Big Dino · Review Truck cover'),
    ('Finance', ['build', 'isolated'], 'Finance · Build isolated app'),
    ('Finance', ['integrate', 'ledger'], 'Finance · Integrate finance ledger'),
    ('Finance', ['smoke'], 'Finance · Run app smoke checks'),
    ('Finance', ['fixture'], 'Finance · Validate app fixtures'),
    ('Finance', ['auth', 'finish'], 'Finance · Complete app authentication'),
]
# Explicit role aliases require known task words, never the bot name alone.
ADHOC_ROLE_TITLES = [
    (['rod', 'sync', 'theme'], 'Big Dino · Sync theme changes'),
    (['deploy', 'theme'], 'Deploy theme update'),
    (['nova', 'briefing'], 'Fleet · Prepare briefing'),
    (['nova', 'deploy'], 'Nova · Deploy bot update'),
    (['nova', 'schema'], 'Nova · Work on bot schema'),
    (['nova', 'backup', 'split'], 'Backup · Repair backup splitting'),
    (['nova', 'backup', 'config'], 'Backup · Back up bot configuration'),
    (['nova', 'backup', 'local'], 'Backup · Verify local backups'),
    (['nova', 'backup'], 'Backup · Work on bot backups'),
    (['nova', 'config', 'review'], 'Configuration · Review bot configuration'),
    (['nova', 'config', 'update'], 'Configuration · Update bot configuration'),
    (['nova', 'health', 'report'], 'Fleet · Review health report'),
    (['nova', 'daily', 'report'], 'Fleet · Prepare daily report'),
    (['jarvis', 'receipt', 'preview'], 'Finance · Review receipt preview'),
    (['rod', 'theme', 'selection'], 'Big Dino · Improve theme selection'),
    (['rod', 'theme', 'selector'], 'Big Dino · Improve theme selection'),
    (['rod', 'theme', 'research'], 'Big Dino · Research episode themes'),
    (['public', 'registration', 'rod', 'source'], 'Big Dino · Register public master source'),
    (['deploy', 'selector', 'theme'], 'Deploy theme selector update'),
]
# The cron anti-join needs a task_runs index. Hosts do not agree on the
# name: the current runtime_run index also covers the runtime predicate,
# while an older host carries only a run_id index. Both are accepted, the
# runtime_run one first, and each has its own fixed statement -- no
# statement is ever built from a value read out of the database.
ADHOC_INDEX_RUNTIME_RUN = "idx_task_runs_runtime_run"
ADHOC_INDEX_RUN_ID = "idx_task_runs_run_id"
ADHOC_SQL_RUNTIME_RUN = (
    "SELECT run_id, session_key, occurred_at, action, status "
    "FROM audit_events INDEXED BY idx_audit_events_time "
    "WHERE occurred_at >= ? AND occurred_at <= ? AND kind='agent_run' "
    "AND action IN ('agent.run.started','agent.run.finished') "
    "AND session_key LIKE 'agent:%:explicit:orion%' AND session_key NOT LIKE '%:cron:%' "
    "AND run_id IS NOT NULL AND length(run_id) <= 128 AND length(session_key) <= 512 "
    "AND NOT EXISTS (SELECT 1 FROM task_runs INDEXED BY idx_task_runs_runtime_run "
    "WHERE runtime='cron' AND task_runs.run_id=audit_events.run_id) "
    "ORDER BY occurred_at DESC, sequence DESC LIMIT ?"
)
ADHOC_SQL_RUN_ID = (
    "SELECT run_id, session_key, occurred_at, action, status "
    "FROM audit_events INDEXED BY idx_audit_events_time "
    "WHERE occurred_at >= ? AND occurred_at <= ? AND kind='agent_run' "
    "AND action IN ('agent.run.started','agent.run.finished') "
    "AND session_key LIKE 'agent:%:explicit:orion%' AND session_key NOT LIKE '%:cron:%' "
    "AND run_id IS NOT NULL AND length(run_id) <= 128 AND length(session_key) <= 512 "
    "AND NOT EXISTS (SELECT 1 FROM task_runs INDEXED BY idx_task_runs_run_id "
    "WHERE task_runs.run_id=audit_events.run_id AND runtime='cron') "
    "ORDER BY occurred_at DESC, sequence DESC LIMIT ?"
)

def adhoc_index_names(con):
    # Read-only metadata about the local store. The names never leave the
    # helper and are never emitted: only the fixed constants above can
    # reach a statement.
    return {row[1] for row in con.execute("PRAGMA index_list(task_runs)") if len(row)>4 and row[4]==0}

def adhoc_index_covers_run_id(con,name):
    # Only ever called with this file's own fixed index names.
    try:
        cols=[row[2] for row in con.execute("PRAGMA index_info("+name+")")]
        expected=["runtime","run_id"] if name==ADHOC_INDEX_RUNTIME_RUN else ["run_id"]
        return cols[:len(expected)]==expected
    except sqlite3.Error:
        return False

def adhoc_choose_sql(con):
    # Preferred first, alternative second. A host with no usable anti-join
    # index is unavailable, not empty.
    names=adhoc_index_names(con)
    for name,sql in ((ADHOC_INDEX_RUNTIME_RUN,ADHOC_SQL_RUNTIME_RUN),(ADHOC_INDEX_RUN_ID,ADHOC_SQL_RUN_ID)):
        if name in names and adhoc_index_covers_run_id(con,name):
            return sql
    return None

def adhoc_label(key):
    if not isinstance(key,str): return None
    # Only explicit Orion assignments. Internal/main/chat/subagent/cron
    # metadata does not establish a directly assigned ad hoc task.
    match=re.fullmatch(r"agent:[a-zA-Z0-9_-]+:explicit:orion(?:[-:](.*))?",key)
    if not match: return None
    slug=match.group(1) or ""
    if re.search(r"(?:^|[-:])(?:cron|subagent|internal|watchdog|self-test)(?:[-:]|$)",slug,re.I): return None
    # A date suffix identifies the run, not the task. Non-date numbers,
    # punctuation, email or URL yield a generic fixed label.
    slug=re.sub(r"-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$","",slug)
    if not re.fullmatch(r"[a-z]+(?:-[a-z]+)*",slug) or len(slug)>160:
        return "Orion ad hoc task"
    words=slug.split("-")
    # Never emit any slug fragment. Reject explicit sensitive-looking words.
    # Other alphabetic modifiers are ignored rather than copied: only a fixed
    # known category/action or a rule's required words can select a title.
    if any(re.search(r"secret|password|credential|apikey|bearer|privatekey",w) for w in words):
        return "Orion ad hoc task"
    # Never concatenate arbitrary words: select from fixed categories/actions.
    padded="-"+slug+"-"
    category=next((v for k,v in sorted(ADHOC_CATEGORIES.items(),key=lambda x:-len(x[0])) if "-"+k+"-" in padded),None)
    action=next((v for k,v in sorted(ADHOC_ACTIONS.items(),key=lambda x:-len(x[0])) if "-"+k+"-" in padded),None)
    for family,required,title in sorted(ADHOC_DESCRIPTIVE_TITLES,key=lambda rule:-len(rule[1])):
        if category==family and set(required)<=set(words): return title
    # A known role plus a substantive fixed topic can classify otherwise
    # ambiguous keys; explicit unrelated domains must not be overwritten.
    if category is None:
        for required,title in sorted(ADHOC_ROLE_TITLES,key=lambda rule:-len(rule[0])):
            if set(required)<=set(words): return title
    if category and action: return category+" · "+action
    return category or "Orion ad hoc task"

def adhoc_build(rows,now_ms):
    pairs={}
    for run,key,at,action,status in rows:
        if not isinstance(run,str) or not run or not isinstance(at,int) or not now_ms-ADHOC_WINDOW_MS<=at<=now_ms:continue
        label=adhoc_label(key)
        if label is None:continue
        # A run must have a real start; retain latest matching terminal event.
        entry=pairs.setdefault(run,{"label":label,"key":key,"start":None,"end":None,"status":None,"conflict":False})
        if entry["key"]!=key:
            entry["conflict"]=True
            continue
        if action=="agent.run.started" and status=="started" and entry["start"] is None:entry["start"]=at
        elif action=="agent.run.finished" and entry["end"] is None:
            entry["end"],entry["status"]=at,status
    result=[]
    for run,e in pairs.items():
        start,end,status=e["start"],e["end"],e["status"]
        if start is None or e["conflict"]:continue
        if end is not None and end>=start:
            outcome=status if status in ("succeeded","failed","timed_out","cancelled") else "unknown"
            state="completed" if outcome=="succeeded" else "blocked" if outcome in ("failed","timed_out") else "unknown"
        else:
            end=None;outcome="started";state="running" if now_ms-start<=ADHOC_FRESH_MS else "unknown"
        result.append({"id":hashlib.sha256(run.encode()).hexdigest()[:16],"label":e["label"],
            "state":state,"outcome":outcome,"startedAtMs":start,"endedAtMs":end})
    result.sort(key=lambda r:(r["state"]!="running",-(r["endedAtMs"] or r["startedAtMs"]),r["id"]))
    return result

def read_adhoc_runs(db_path,now_ms):
    # Fixed one-query limit + SQLite VM deadline. Never issue a CLI/RPC call.
    started=time.monotonic();deadline=started+0.25
    con=None
    try:
        uri="file:"+urllib.parse.quote(db_path,safe="/")+"?mode=ro"
        con=sqlite3.connect(uri,uri=True,timeout=0.1)
        con.execute("PRAGMA query_only=ON")
        con.set_progress_handler(lambda: int(time.monotonic()>deadline),2000)
        sql=adhoc_choose_sql(con)
        if sql is None:
            # No usable task_runs anti-join index: unavailable, not zero.
            return None
        rows=con.execute(sql,(now_ms-ADHOC_WINDOW_MS,now_ms,ADHOC_MAX_ROWS+1)).fetchall()
        runs=adhoc_build(rows[:ADHOC_MAX_ROWS],now_ms)
        return {"source":"agent-run-receipts","readAtMs":now_ms,"windowHours":24,
                "truncated":len(rows)>ADHOC_MAX_ROWS or len(runs)>ADHOC_MAX_RUNS,
                "runs":runs[:ADHOC_MAX_RUNS]}
    except (sqlite3.Error,OSError,ValueError):
        # Missing schema/index, read denial or timeout is unavailable, not zero.
        return None
    finally:
        if con is not None:con.close()
# ADHOC_SHARED_END

# --------------------------------------------------------------------------
# recovery progress (optional, bounded, native file)
# --------------------------------------------------------------------------


def recovery_journal_path() -> str:
    """The bot's own recovery journal, discovered from the home directory.

    It is a fixed location on purpose: the reader never takes a path as
    input, so no UI, config field or remote peer can point it elsewhere.
    """
    return os.path.join(home(), ".openclaw", "workspace", "state", "recovery", "journal.jsonl")


def _recovery_job_id(value):
    """An allowlisted recovery job id, or None.

    The id is matched against the shared allowlist. Anything else is
    dropped: the incident is still reportable, it just carries no label.
    """
    if not isinstance(value, str):
        return None
    trimmed = value.strip().lower()
    if trimmed in RECOVERY_JOB_LABELS:
        return trimmed
    return None


def _recovery_label(value):
    """The FIXED label for an allowlisted job id, or None.

    The label is looked up from the allowlist. It is never read from the
    incident, and it is never truncated out of the incident. Truncation
    is a length bound, not a content guarantee: a truncated free-text
    label still carries whatever the writer put in it.
    """
    job_id = _recovery_job_id(value)
    if job_id is None:
        return None
    return RECOVERY_JOB_LABELS[job_id]


def _recovery_enum(value, allowed, default="unknown"):
    """A value from a closed vocabulary. Anything else is 'unknown'.

    An unrecognised value is never guessed from a neighbouring field and
    never silently upgraded to a success state.
    """
    if isinstance(value, str) and value in allowed:
        return value
    return default


def _recovery_int(value, limit):
    """A bounded non-negative integer, or 0.

    A bool is not an integer here: True would otherwise become 1.
    """
    if isinstance(value, bool):
        return 0
    if isinstance(value, int) and 0 <= value <= limit:
        return value
    return 0


def _recovery_attempts(raw):
    """A coherent (attempt, maxAttempts) pair, or (None, None).

    A recovery has a BOUNDED attempt budget by definition. So the attempt
    must never exceed the budget, and neither counter may exceed the
    ceiling. An incoherent pair - attempt 4 of a budget of 2, or an
    attempt with no budget at all - is refused rather than displayed: a
    board that shows "attempt 4 of 2" tells the owner something untrue
    about their own pipeline.

    A counter above the ceiling is not "no attempt known": it is a
    writer whose state cannot be trusted at all. Silently zeroing the
    number would leave the incident on the board as if it were healthy,
    just hiding that the counter said something absurd. So the whole
    entry is refused instead - the caller drops it.
    """
    raw_attempt = raw.get("attempt")
    raw_budget = raw.get("maxAttempts")
    has_attempt = raw_attempt is not None
    has_budget = raw_budget is not None

    def bounded(value, limit):
        """A counter in range, or None when it must refuse the entry."""
        if isinstance(value, bool) or not isinstance(value, int):
            return None
        if value < 0 or value > limit:
            return None
        return value

    if has_attempt:
        attempt = bounded(raw_attempt, RECOVERY_MAX_ATTEMPT)
        if attempt is None:
            return None, None
    else:
        attempt = None
    if has_budget:
        max_attempts = bounded(raw_budget, RECOVERY_MAX_MAX_ATTEMPTS)
        if max_attempts is None:
            return None, None
    else:
        max_attempts = None
    # A MISSING budget is not a contradiction: the writer simply did not
    # declare one. The attempt is real and is kept, and the budget stays
    # unknown. Refusing the whole entry for that would drop a genuine
    # incident off the board, which is worse than showing an unknown.
    if (
        attempt is not None
        and max_attempts is not None
        and attempt > max_attempts
    ):
        return None, None
    return attempt, max_attempts


def _recovery_bool(value):
    """A STRICT boolean.

    Only a real bool counts. bool("false") is True, so accepting a
    string here would let a writer assert `verified` with the literal
    text "false" - and more importantly would let a NON-boolean truthy
    value promote an incident to verified.
    """
    return value is True


def _recovery_utc(value):
    """A strict UTC ISO-8601 timestamp, or None.

    Only a well-formed UTC instant is accepted. A date-only string, a
    local-time string without an offset, or a free-form date is
    refused rather than reinterpreted.
    """
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > 40:
        return None
    if not _RECOVERY_UTC_RE.match(text):
        return None
    try:
        parsed = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _recovery_entry(raw):
    """Map one journal row onto the bounded dashboard shape.

    Only the fields listed here are carried across. Any other key in the
    row - a log line, a file path, a URL, a title, a secret - is dropped
    here and can never reach the dashboard.
    """
    if not isinstance(raw, dict):
        return None
    key = raw.get("incidentKey")
    if not isinstance(key, str) or not _RECOVERY_DIGEST_RE.match(key.strip()):
        # A key that is not an opaque digest is not displayed at all. It is
        # REFUSED, not sanitised: a sanitised key could still carry content.
        return None
    status = _recovery_enum(raw.get("status"), RECOVERY_STATUSES, "detected")
    verified = _recovery_bool(raw.get("verified"))
    if status == "verified" and not verified:
        # A "verified" STATUS without the owner asserting the verified
        # FLAG is not proof. The status is downgraded rather than trusted,
        # so a writer cannot claim a finished recovery by writing one word.
        status = "classified"
    attempt, max_attempts = _recovery_attempts(raw)
    if attempt is None and max_attempts is None and (
        raw.get("attempt") is not None or raw.get("maxAttempts") is not None
    ):
        # The attempt counters are incoherent or out of range. The whole
        # entry is REFUSED rather than displayed with the numbers wiped,
        # because showing the incident as healthy would hide the fact
        # that the writer reported something absurd.
        return None
    entry = {
        "incidentKey": key.strip(),
        "jobId": _recovery_job_id(raw.get("jobId")),
        "jobLabel": _recovery_label(raw.get("jobId")),
        "phase": _recovery_enum(raw.get("phase"), RECOVERY_PHASES),
        "status": status,
        "classifiedAs": _recovery_enum(raw.get("classifiedAs"), RECOVERY_CLASSES),
        "safeCause": _recovery_enum(raw.get("safeCause"), RECOVERY_CAUSES),
        "attempt": attempt,
        "maxAttempts": max_attempts,
        "detectedAt": _recovery_utc(raw.get("detectedAt")),
        "updatedAt": _recovery_utc(raw.get("updatedAt")),
        "nextCheckAt": _recovery_utc(raw.get("nextCheckAt")),
        "autoRecoverAllowed": _recovery_bool(raw.get("autoRecoverAllowed")),
        "verified": verified,
    }
    return entry


def _recovery_recency(entry):
    """Sort key for two observations of the same incident.

    The newest ACTUAL timestamp wins. When neither row carries a usable
    timestamp the rows are indistinguishable, so the tie is broken on
    the incident key so the result is deterministic.
    """
    stamp = entry.get("updatedAt") or entry.get("detectedAt") or ""
    return (stamp, entry.get("incidentKey") or "")


def _recovery_is_newer(candidate, incumbent):
    # Is 'candidate' a newer observation of the incident than 'incumbent'?
    #
    # The newest ACTUAL timestamp wins. When neither row carries a usable
    # timestamp they are indistinguishable by time, so the tie is broken by
    # READ ORDER: the journal is append-only, so the row read FIRST is the
    # newer one. (The reader walks the journal backward, so 'read first' is
    # the last line in the file.)
    #
    # Returning True for an exact tie would let the OLDER row overwrite the
    # NEWER one, because the older row is the one read second.
    cand_stamp = candidate.get("updatedAt") or candidate.get("detectedAt")
    inc_stamp = incumbent.get("updatedAt") or incumbent.get("detectedAt")
    if cand_stamp and inc_stamp:
        if cand_stamp != inc_stamp:
            return cand_stamp > inc_stamp
    elif cand_stamp:
        return True
    elif inc_stamp:
        return False
    # No usable timestamp on either side: identical by time, so keep the
    # incumbent, which was read first and therefore came from the later
    # line in the append-only journal.
    return False


def read_recovery():
    """Read the bot's recovery journal. Returns None when there is none.

    This is the same shape as the adhoc-run receipt block: an optional
    native source that is absent, unreadable or malformed simply yields
    nothing. It never raises into the snapshot and never disturbs the
    rest of the envelope.

    The file is opened with O_NOFOLLOW and confirmed to be a regular
    file, so a symlink, fifo, socket or device is refused rather than
    read. Only the tail is read, hard-capped.
    """
    path = recovery_journal_path()
    raw_bytes = b""
    start = 0
    try:
        # O_NONBLOCK: opening a FIFO for reading blocks until a writer
        # opens it. With no writer the open would hang forever, so the
        # collector's poll would never return. The non-blocking open
        # fails immediately instead, and the fstat refuses it anyway.
        fd = os.open(
            path,
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0),
        )
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None
            if info.st_size <= 0:
                return None
            if info.st_size > RECOVERY_MAX_BYTES:
                start = info.st_size - RECOVERY_MAX_BYTES
                handle.seek(start)
            raw_bytes = handle.read(RECOVERY_MAX_BYTES + 1)
            if start:
                # The tail may have started mid-record.
                raw_bytes = raw_bytes.split(b"\n", 1)[-1]
    except OSError:
        return None
    if not raw_bytes:
        return None
    if len(raw_bytes) > RECOVERY_MAX_BYTES:
        return None

    try:
        text = raw_bytes.decode("utf-8", "replace")
    except Exception:
        return None

    newest = {}
    order = []
    rows = 0
    malformed = 0
    lines = text.splitlines()
    # Walk BACKWARD so the newest rows are seen first; the row cap then
    # bounds the work at the newest end.
    for line in reversed(lines):
        if rows >= RECOVERY_MAX_ROWS:
            break
        # The malformed-line budget is a separate bound: a file that is
        # mostly unparseable is abandoned rather than walked to the end.
        if malformed >= RECOVERY_MAX_MALFORMED:
            break
        line = line.strip()
        if not line:
            continue
        rows += 1
        try:
            parsed = json.loads(line)
        except Exception:
            # A torn final line is skipped, not fatal.
            malformed += 1
            continue
        entry = _recovery_entry(parsed)
        if entry is None:
            malformed += 1
            continue
        key = entry["incidentKey"]
        if key not in newest:
            order.append(key)
            newest[key] = entry
        else:
            # Same key seen again. The newest ACTUAL timestamp wins, so a
            # stale row can never overwrite a newer state just because it
            # was read first. On an exact tie the incumbent is kept,
            # because the journal is append-only and the reader walks it
            # backward: the incumbent was read from a LATER line.
            if _recovery_is_newer(entry, newest[key]):
                newest[key] = entry

    if not newest:
        return None

    incidents = [newest[k] for k in order]
    # Terminal incidents are history. Only the in-flight statuses count
    # as active; anything else is stale or unknown and is not shown as
    # work in progress.
    active = [e for e in incidents if e["status"] in RECOVERY_ACTIVE_STATUSES]
    recent = [e for e in incidents if e["status"] in RECOVERY_TERMINAL_STATUSES]
    active.sort(key=_recovery_recency, reverse=True)
    recent.sort(key=_recovery_recency, reverse=True)
    active = active[:RECOVERY_MAX_ACTIVE]
    recent = recent[:RECOVERY_MAX_RECENT]
    if not active and not recent:
        return None
    return {"active": active, "recent": recent}


def envelope(
    now_ms: int,
    jobs,
    truncated: bool,
    gateway: dict,
    resources: dict,
    error,
    usage=None,
    usage_error=None,
):
    return {
        "ok": error is None,
        "readAtMs": now_ms,
        "hostname": socket.gethostname()[:120],
        "platform": sys.platform[:64],
        "jobs": jobs,
        "truncated": truncated,
        "gateway": gateway,
        "resources": resources,
        "logs": read_log_summary(),
        "usage": usage,
        "usageError": usage_error,
        "recovery": read_recovery(),
        "error": error,
    }


def main() -> int:
    now_ms = int(time.time() * 1000)
    db_path = state_db_path()

    jobs = []
    truncated = False
    error = None
    try:
        if not os.path.exists(db_path):
            raise FileNotFoundError("state database not found")
        rows = read_rows(db_path, MAX_ROWS)
        truncated = len(rows) > MAX_ROWS
        jobs = [to_job(row) for row in rows[:MAX_ROWS]]
    except Exception as exc:
        error = short_error(exc, db_path)
        jobs = []
        truncated = False

    gateway = read_readyz()
    resources = read_load()
    resources.update(read_mem())
    resources.update(read_disk())
    cpu = read_cpu()
    resources["cpuPercent"] = cpu

    usage, usage_error = read_usage(now_ms)
    payload = envelope(now_ms, jobs, truncated, gateway, resources, error, usage, usage_error)
    payload["adhocRuns"] = read_adhoc_runs(db_path, now_ms)
    payload, encoded = fit_bytes(payload, MAX_BYTES)
    sys.stdout.write(encoded)
    return 0


if __name__ == "__main__":
    sys.exit(main())
