#!/usr/bin/env python3
"""Read only bounded structured agent-run receipts; no prompts or transcripts."""
import hashlib
import re
import sqlite3
import time
import urllib.parse

# ADHOC_SHARED_BEGIN
ADHOC_WINDOW_MS = 24 * 3600 * 1000
ADHOC_FRESH_MS = 30 * 60 * 1000
ADHOC_MAX_ROWS = 400
ADHOC_MAX_RUNS = 40
# Fixed output vocabulary. Never emit a slug, token, raw identifier, URL or name.
ADHOC_CATEGORIES = {
    "mc": "Mission Control", "mission-control": "Mission Control",
    "linkedin": "LinkedIn", "darkbrief": "Dark Brief", "df": "Dark Brief",
    "pv": "Positive Vibes", "positive-vibes": "Positive Vibes",
    "bd": "Big Dino", "big-dino": "Big Dino", "finance": "Finance",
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
ADHOC_SAFE_WORDS = set("mc mission control linkedin darkbrief dark brief df pv positive vibes bd big dino finance cleanup analytics heartbeat recovery repair deploy review audit check fix delivery prevention sync fullscreen scheduled adhoc responsive preflight receipt report source video auth token cost validation kanban display hero candidate image visual gate root cause manager native workflow proposal approved data private bot task".split())
ADHOC_SQL = (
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

def adhoc_label(key):
    if not isinstance(key,str): return None
    # Only explicit Orion assignments. Internal/main/chat/subagent/cron
    # metadata does not establish a directly assigned ad hoc task.
    match=re.fullmatch(r"agent:[a-zA-Z0-9_-]+:explicit:orion(?:[-:](.*))?",key)
    if not match: return None
    slug=match.group(1) or ""
    if re.search(r"(?:^|[-:])(?:cron|subagent|internal|watchdog|self-test)(?:[-:]|$)",slug,re.I): return None
    # A date suffix identifies the run, not the task. Any other number,
    # opaque word, punctuation, email or URL yields a generic fixed label.
    slug=re.sub(r"-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$","",slug)
    if not re.fullmatch(r"[a-z]+(?:-[a-z]+)*",slug) or len(slug)>160:
        return "Orion ad hoc task"
    words=slug.split("-")
    if not set(words)<=ADHOC_SAFE_WORDS: return "Orion ad hoc task"
    # Never concatenate arbitrary words: select from fixed categories/actions.
    padded="-"+slug+"-"
    category=next((v for k,v in sorted(ADHOC_CATEGORIES.items(),key=lambda x:-len(x[0])) if "-"+k+"-" in padded),None)
    action=next((v for k,v in sorted(ADHOC_ACTIONS.items(),key=lambda x:-len(x[0])) if "-"+k+"-" in padded),None)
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
        rows=con.execute(ADHOC_SQL,(now_ms-ADHOC_WINDOW_MS,now_ms,ADHOC_MAX_ROWS+1)).fetchall()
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
