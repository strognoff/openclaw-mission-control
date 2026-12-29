#!/usr/bin/env python3
"""Bounded, read-only reader for the OpenClaw session usage store.

Why this exists
---------------
The OpenClaw runtime keeps its own per-agent usage counters in a SQLite
agent store: ``session_usage_quarters`` (tokens and cost per source and
15-minute bucket), ``session_usage_models`` (tokens and cost per source,
bucket, provider and model) and ``session_usage_sources`` (which source a
bucket belongs to). Those are the runtime's own measured counters, so they
are the only honest source for token and cost reporting.

This helper reads exactly two aggregates out of them - the current UTC day
and the current UTC month - plus a per-model breakdown of the day. It is
the same shape of helper as ``cron_jobs_readonly.py``: a short, bounded,
read-only Python program whose stdout is one JSON envelope.

Guarantees
----------
* the agent database is opened read-only (``file:...?mode=ro``) and pinned
  with ``PRAGMA query_only=ON`` -- this process has no write path at all;
* only aggregate columns are selected, never a session id, a transcript, a
  prompt, a message or a tool payload;
* every query is bounded to a time range and every result is capped in rows
  and in bytes;
* usage rows that carry no timestamp (``quarter_time = -1``) are excluded
  from both windows and counted separately, so they are never silently
  folded into a total;
* a failure is reported as a short, path-free label. Nothing is guessed,
  back-filled or carried over from an earlier run, and a missing usage
  store is reported as "unknown" rather than as zero.

The cost figures this helper reports are the runtime's own cost counters.
OpenClaw prices usage from its per-model price table and never reports
provider invoicing, so the amount is an estimate; the coverage counters
(``missing_cost_entries``, ``cache_unmeasured_input``) say how much of the
window could be priced at all.
"""

from __future__ import annotations

import argparse
import datetime
import glob
import json
import os
import re
import sqlite3
import sys
import time

MAX_MODELS = 20
MAX_BYTES = 64 * 1024
MAX_ERROR = 160
MAX_AGENT_DBS = 8
DEFAULT_TIMEOUT_S = 0.2
USAGE_QUERY_BUDGET_S = 0.4

# The usage tables live in the per-agent store, not in the gateway state
# database. These are the exact aggregate SELECTs; the remote helper keeps
# an identical copy (see test/usage-helper-sync.test.ts).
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


def utc_now(now_ms: int) -> datetime.datetime:
    """The current UTC instant, from the injected clock."""
    return datetime.datetime.fromtimestamp(now_ms / 1000.0, datetime.timezone.utc)


def window_bounds(now: datetime.datetime):
    """The current UTC calendar day and month, as half-open millisecond ranges."""
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    day_end = day_start + datetime.timedelta(days=1)
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    if now.month == 12:
        month_end = datetime.datetime(now.year + 1, 1, 1, tzinfo=datetime.timezone.utc)
    else:
        month_end = datetime.datetime(now.year, now.month + 1, 1, tzinfo=datetime.timezone.utc)
    return (
        int(day_start.timestamp() * 1000),
        int(day_end.timestamp() * 1000),
        int(month_start.timestamp() * 1000),
        int(month_end.timestamp() * 1000),
    )


def _number(value):
    """A finite float, or None. Never turns an unknown into a zero."""
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        if number != number or number in (float("inf"), float("-inf")):
            return None
        return number
    return None


def _sum_or_unknown(value, count):
    """A summed column: zero when the window is empty, unknown when unmeasured.

    An empty window is a measured zero (nothing happened). A window with rows
    whose column is NULL is *not* measured, and stays unknown.
    """
    if count == 0:
        return 0.0
    return _number(value)


def _coverage(missing, unmeasured):
    """Whether the window's usage could be priced completely."""
    if missing is None and unmeasured is None:
        return "unknown"
    if missing == 0 and unmeasured == 0:
        return "complete"
    return "partial"


def _cost(amount, missing, unmeasured):
    """The cost block for a window."""
    return {
        "amount": amount,
        "currency": "USD",
        "basis": "runtime-estimated",
        "coverage": _coverage(missing, unmeasured),
        "missingCostEntries": None if missing is None else int(missing),
        "cacheUnmeasuredInputTokens": None if unmeasured is None else unmeasured,
    }


def _tokens(inp, out, cache_read, cache_write, total):
    """The token block for a window."""
    return {
        "input": inp,
        "output": out,
        "cacheRead": cache_read,
        "cacheWrite": cache_write,
        "total": total,
    }


def iso_ms(ms: int) -> str:
    """An ISO 8601 UTC timestamp."""
    return (
        datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _text(value):
    """A non-empty string, or None. Empty means "missing value" upstream."""
    if isinstance(value, str) and value.strip():
        return value[:120]
    return None


def _window(period, start_ms, end_ms, row, calls):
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
        "startAt": iso_ms(start_ms),
        "endAt": iso_ms(end_ms),
        "tokens": _tokens(
            _sum_or_unknown(inp, count),
            _sum_or_unknown(out, count),
            _sum_or_unknown(cache_read, count),
            _sum_or_unknown(cache_write, count),
            _sum_or_unknown(total, count),
        ),
        "cost": _cost(
            _sum_or_unknown(cost, count),
            _sum_or_unknown(missing, count),
            _sum_or_unknown(unmeasured, count),
        ),
        "calls": calls,
    }


def _merge_window(target, other):
    """Fold one window's numbers into another."""
    for key in ("input", "output", "cacheRead", "cacheWrite", "total"):
        if target["tokens"][key] is None or other["tokens"][key] is None:
            target["tokens"][key] = None
        else:
            target["tokens"][key] += other["tokens"][key]
    for key in (
        "amount",
        "missingCostEntries",
        "cacheUnmeasuredInputTokens",
    ):
        if target["cost"][key] is None or other["cost"][key] is None:
            target["cost"][key] = None
        else:
            target["cost"][key] += other["cost"][key]
    target["cost"]["coverage"] = _coverage(
        target["cost"]["missingCostEntries"],
        target["cost"]["cacheUnmeasuredInputTokens"],
    )
    if target["calls"] is None or other["calls"] is None:
        target["calls"] = None
    else:
        target["calls"] += other["calls"]


def read_agent_databases(state_db_path, agents_root, explicit_db):
    """Find the agent databases to read.

    The runtime records where its per-agent stores live in the state
    database's ``agent_databases`` table, so that is the primary source. A
    bounded scan of the agents directory is the fallback. The paths are
    discovered, never supplied by a caller that could redirect them.
    """
    if explicit_db:
        return [explicit_db]

    found = []
    scope = os.path.realpath(agents_root) if agents_root else os.path.realpath(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(state_db_path or ""))), "agents"))
    def admit(candidate):
        real = os.path.realpath(candidate)
        if os.path.commonpath((scope, real)) == scope and not os.path.islink(candidate) and os.path.isfile(real) and real not in found:
            found.append(real)
    if state_db_path and os.path.exists(state_db_path):
        try:
            uri = (
                "file:"
                + state_db_path.replace("?", "%3f").replace("#", "%23")
                + "?mode=ro"
            )
            con = sqlite3.connect(uri, uri=True, timeout=DEFAULT_TIMEOUT_S)
            try:
                con.execute("PRAGMA query_only=ON")
                openclaw_root = os.path.dirname(
                    os.path.dirname(os.path.abspath(state_db_path))
                )
                for (path,) in con.execute(
                    "SELECT path FROM agent_databases ORDER BY agent_id LIMIT ?",
                    (MAX_AGENT_DBS,),
                ):
                    if not isinstance(path, str) or not path:
                        continue
                    candidate = (
                        path
                        if os.path.isabs(path)
                        else os.path.join(openclaw_root, path)
                    )
                    admit(candidate)
            finally:
                con.close()
        except Exception:
            found = []

    if not found and agents_root and os.path.isdir(agents_root):
        for candidate in sorted(
            glob.glob(os.path.join(agents_root, "*", "agent", "*.sqlite"))
        )[:MAX_AGENT_DBS]:
            admit(candidate)

    return found


def read_usage(db_path: str, now_ms: int, max_models: int, timeout_s: float, deadline=None):
    """Read one agent database's day and month usage."""
    day_start, day_end, month_start, month_end = window_bounds(utc_now(now_ms))
    uri = "file:" + db_path.replace("?", "%3f").replace("#", "%23") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=timeout_s)
    try:
        con.execute("PRAGMA query_only=ON")
        deadline = deadline if deadline is not None else time.monotonic() + USAGE_QUERY_BUDGET_S
        con.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
        day_row = con.execute(
            USAGE_QUARTER_AGGREGATE, (day_start, day_end)
        ).fetchone()
        month_row = con.execute(
            USAGE_QUARTER_AGGREGATE, (month_start, month_end)
        ).fetchone()
        day_calls = _number(
            con.execute(USAGE_CALL_AGGREGATE, (day_start, day_end)).fetchone()[0]
        )
        month_calls = _number(
            con.execute(USAGE_CALL_AGGREGATE, (month_start, month_end)).fetchone()[0]
        )
        model_rows = con.execute(
            USAGE_MODEL_AGGREGATE, (day_start, day_end, max_models + 1)
        ).fetchall()
        untimed = con.execute(USAGE_UNTIMED_COUNT).fetchone()[0]
    finally:
        con.close()
    return day_row, month_row, day_calls, month_calls, model_rows, untimed


def build_usage(db_path: str, now_ms: int, max_models: int, timeout_s: float, deadline=None):
    """Build the usage payload for one agent database."""
    (
        day_row,
        month_row,
        day_calls,
        month_calls,
        model_rows,
        untimed,
    ) = read_usage(db_path, now_ms, max_models, timeout_s, deadline)

    day_start, day_end, month_start, month_end = window_bounds(utc_now(now_ms))
    day = _window("day", day_start, day_end, day_row, day_calls)
    month = _window("month", month_start, month_end, month_row, month_calls)

    truncated = len(model_rows) > max_models
    models = []
    for row in model_rows[:max_models]:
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
                "provider": _text(provider),
                "model": _text(model),
                "tokens": _tokens(
                    _sum_or_unknown(inp, 1),
                    _sum_or_unknown(out, 1),
                    _sum_or_unknown(cache_read, 1),
                    _sum_or_unknown(cache_write, 1),
                    _sum_or_unknown(total, 1),
                ),
                "cost": _cost(
                    _sum_or_unknown(cost, 1),
                    _sum_or_unknown(missing, 1),
                    _sum_or_unknown(unmeasured, 1),
                ),
                "calls": _number(calls),
            }
        )

    return {
        "day": day,
        "month": month,
        "models": models,
        "truncated": truncated,
        "untimedRows": int(untimed) if untimed is not None else None,
    }


def merge_usage(target, other):
    """Fold a second agent database's usage into the first."""
    _merge_window(target["day"], other["day"])
    _merge_window(target["month"], other["month"])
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


def short_error(exc: BaseException) -> str:
    """A short, path-free label for a failure.

    Absolute paths are replaced wholesale rather than one known path at a
    time: the helper can fail while opening a database, reading the state
    database or scanning the agents directory, and no host path should ever
    reach the snapshot payload.
    """
    message = str(exc)
    message = re.sub(r"/[\\w./@+-]{2,}", "<path>", message)
    message = " ".join(message.split())
    label = type(exc).__name__ + ": " + message if message else type(exc).__name__
    return label[:MAX_ERROR]


def envelope(ok: bool, now_ms: int, usage, error):
    return {
        "ok": ok,
        "readAtMs": now_ms,
        "usage": usage,
        "error": error,
    }


def fit_bytes(payload: dict, max_bytes: int):
    """Drop model rows from the tail until the encoded envelope fits the cap."""
    encoded = json.dumps(payload, separators=(",", ":"))
    while len(encoded.encode("utf-8")) > max_bytes and payload.get("usage"):
        models = payload["usage"].get("models")
        if not models:
            break
        models.pop()
        payload["usage"]["truncated"] = True
        encoded = json.dumps(payload, separators=(",", ":"))
    return payload, encoded


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Read token and cost usage from the OpenClaw agent store, read-only."
    )
    parser.add_argument("--db", default=None, help="Explicit agent database to read")
    parser.add_argument(
        "--state-db",
        default=None,
        help="OpenClaw state database, used to discover the agent databases",
    )
    parser.add_argument(
        "--agents-root",
        default=None,
        help="Fallback directory scanned for agent databases",
    )
    parser.add_argument("--max-models", type=int, default=MAX_MODELS)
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
        help="Epoch milliseconds used for the window boundaries",
    )
    args = parser.parse_args(argv)

    now_ms = args.now_ms if args.now_ms is not None else int(time.time() * 1000)
    max_models = max(1, min(args.max_models, MAX_MODELS))
    max_bytes = max(1024, min(args.max_bytes, MAX_BYTES))

    try:
        db_paths = read_agent_databases(args.state_db, args.agents_root, args.db)
        if not db_paths:
            raise FileNotFoundError("agent usage store not found")
        usage = None
        reported = 0
        deadline = time.monotonic() + USAGE_QUERY_BUDGET_S
        for db_path in db_paths:
            if time.monotonic() > deadline:
                break
            try:
                part = build_usage(db_path, now_ms, max_models, min(args.timeout, DEFAULT_TIMEOUT_S), deadline)
            except (sqlite3.Error, OSError, ValueError):
                continue
            if usage is None:
                usage = part
            else:
                merge_usage(usage, part)
            reported += 1
        if usage is None:
            raise ValueError("no readable usage stores")
        usage["source"] = "session-usage"
        usage["asOf"] = iso_ms(now_ms)
        usage["timezone"] = "UTC"
        usage["agentDatabases"] = reported
        usage["agentDatabasesMissing"] = len(db_paths) - reported
        if reported < len(db_paths):
            for period in ("day", "month"):
                if usage[period]["cost"]["coverage"] == "complete":
                    usage[period]["cost"]["coverage"] = "partial"
        payload = envelope(True, now_ms, usage, None)
        payload, encoded = fit_bytes(payload, max_bytes)
    except Exception as exc:  # reported as a label, never raised
        payload = envelope(False, now_ms, None, short_error(exc))
        encoded = json.dumps(payload, separators=(",", ":"))

    sys.stdout.write(encoded)
    return 0


if __name__ == "__main__":
    sys.exit(main())
