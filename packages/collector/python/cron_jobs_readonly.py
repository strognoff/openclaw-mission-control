#!/usr/bin/env python3
"""Bounded, read-only reader for the OpenClaw cron job table.

Why this exists
---------------
``openclaw cron list --json`` answers the same question, but it costs about
1.6 s per call on the gateway host and it returns free-form host text (job
descriptions, payloads) that the collector must never forward. This helper
reads the same runtime facts straight from the state database, selecting
only the allowlisted columns.

Guarantees
----------
* the database is opened read-only (``file:...?mode=ro``) and pinned with
  ``PRAGMA query_only=ON`` -- this process has no write path at all;
* only the columns named in ``STATE_PATHS`` are read; ``job_json``,
  ``description`` and ``payload`` are never selected;
* the connection is always closed;
* the output is capped in rows and in bytes;
* any failure is reported as a short, path-free label. Nothing is guessed,
  back-filled or carried over from an earlier run.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time

# Runtime state fields that may leave the host, in the order the collector
# expects them. Nothing else from ``state_json`` is read.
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
DEFAULT_TIMEOUT_S = 0.2


def build_query(guard_json: bool) -> str:
    """SELECT over the allowlisted columns only."""
    cols = ["job_id", "name", "enabled"]
    for path in STATE_PATHS:
        if guard_json:
            # A single malformed state_json must not cost us the other
            # jobs: the row degrades to unknown instead of failing the read.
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


def short_error(exc: BaseException, db_path: str) -> str:
    """A short, path-free label for a failure."""
    message = str(exc).replace(db_path, "<db>")
    message = " ".join(message.split())
    label = type(exc).__name__ + ": " + message if message else type(exc).__name__
    return label[:MAX_ERROR]


def to_job(row, now_ms: int) -> dict:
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
    if running:
        # An in-flight run dominates the job's *current* status, but it
        # must not overwrite the previous run's facts: lastRunAtMs and
        # lastDurationMs keep describing the last COMPLETED run. The
        # in-flight run is reported separately as runningAtMs, and its
        # elapsed time is measured by the caller from that timestamp.
        status = "running"
    else:
        status = (
            last_status
            if isinstance(last_status, str) and last_status
            else "unknown"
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


def read_rows(db_path: str, max_rows: int, timeout_s: float):
    """Read the enabled jobs. The connection is always closed."""
    uri = "file:" + db_path.replace("?", "%3f").replace("#", "%23") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=timeout_s)
    try:
        con.execute("PRAGMA query_only=ON")
        try:
            con.execute("SELECT json_valid('{}')").fetchone()
            guard_json = True
        except sqlite3.Error:
            guard_json = False
        cursor = con.execute(build_query(guard_json), (max_rows + 1,))
        rows = cursor.fetchall()
    finally:
        con.close()
    return rows


def envelope(ok: bool, now_ms: int, rows, truncated: bool, error):
    return {
        "ok": ok,
        "readAtMs": now_ms,
        "rows": rows,
        "truncated": truncated,
        "error": error,
    }


def fit_bytes(payload: dict, max_bytes: int):
    """Drop rows from the tail until the encoded envelope fits the cap."""
    encoded = json.dumps(payload, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > max_bytes and payload.get("adhocRuns") is not None:
        payload["adhocRuns"] = None
        encoded = json.dumps(payload, separators=(",", ":"))
    while len(encoded.encode("utf-8")) > max_bytes and payload["rows"]:
        payload["rows"].pop()
        payload["truncated"] = True
        encoded = json.dumps(payload, separators=(",", ":"))
    return payload, encoded


from adhoc_runs_readonly import read_adhoc_runs

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Read enabled cron jobs from the OpenClaw state DB, read-only."
    )
    parser.add_argument("--db", required=True, help="Path to openclaw.sqlite")
    parser.add_argument("--max-rows", type=int, default=MAX_ROWS)
    parser.add_argument("--max-bytes", type=int, default=MAX_BYTES)
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_S,
        help="SQLite busy timeout in seconds",
    )
    parser.add_argument(
        "--now-ms",
        type=int,
        default=None,
        help="Epoch milliseconds used to measure a running job's duration",
    )
    args = parser.parse_args(argv)

    now_ms = args.now_ms if args.now_ms is not None else int(time.time() * 1000)
    max_rows = max(1, min(args.max_rows, MAX_ROWS))
    max_bytes = max(1024, min(args.max_bytes, MAX_BYTES))

    try:
        if not os.path.exists(args.db):
            raise FileNotFoundError("state database not found")
        rows = read_rows(args.db, max_rows, args.timeout)
        truncated = len(rows) > max_rows
        jobs = [to_job(r, now_ms) for r in rows[:max_rows]]
        payload = envelope(True, now_ms, jobs, truncated, None)
        payload["adhocRuns"] = read_adhoc_runs(args.db, now_ms)
        payload, encoded = fit_bytes(payload, max_bytes)
    except Exception as exc:  # reported as a label, never raised
        payload = envelope(False, now_ms, [], False, short_error(exc, args.db))
        encoded = json.dumps(payload, separators=(",", ":"))

    sys.stdout.write(encoded)
    return 0


if __name__ == "__main__":
    sys.exit(main())