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
