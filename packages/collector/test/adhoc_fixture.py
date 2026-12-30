"""Only synthetic SQLite metadata, no network or actual host data."""
import pathlib,sys,tempfile,sqlite3
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/"python"))
import adhoc_runs_readonly as a
NOW=1798641600000
with tempfile.TemporaryDirectory() as td:
 p=str(pathlib.Path(td)/"state.sqlite")
 con=sqlite3.connect(p)
 con.executescript("""CREATE TABLE audit_events(run_id TEXT,session_key TEXT,occurred_at INTEGER,action TEXT,status TEXT,kind TEXT,sequence INTEGER);
 CREATE INDEX idx_audit_events_time ON audit_events(occurred_at DESC,sequence DESC);
 CREATE TABLE task_runs(runtime TEXT,run_id TEXT);
 CREATE INDEX idx_task_runs_runtime_run ON task_runs(runtime,run_id);
 """)
 def event(run,key,at,action,status):
  con.execute("INSERT INTO audit_events VALUES(?,?,?,?,?,'agent_run',?)",(run,key,at,action,status,con.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0]))
 def pair(run,key,status="succeeded"):
  event(run,key,NOW-2000,"agent.run.started","started")
  event(run,key,NOW-1000,"agent.run.finished",status)
 pair("one","agent:main:explicit:orion-linkedin-delivery-20261230")
 pair("two","agent:main:explicit:orion-finance-review-alice@example.com","timed_out")
 pair("three","agent:main:explicit:orion-mc-fullscreen","failed")
 pair("cron","agent:main:cron:abc")
 pair("native-cron","agent:main:explicit:orion-finance-review")
 con.execute("INSERT INTO task_runs VALUES('cron','native-cron')")
 pair("internal","agent:main:explicit:orion-internal-watchdog")
 pair("chat","agent:main:telegram:direct:123456")
 pair("main","agent:main:main")
 event("stale","agent:main:explicit:orion-cleanup-audit",NOW-a.ADHOC_FRESH_MS-1,"agent.run.started","started")
 event("running","agent:main:explicit:orion-mc-scheduled",NOW-1000,"agent.run.started","started")
 event("orphan","agent:main:explicit:orion-foo",NOW-1000,"agent.run.finished","succeeded")
 event("collision","agent:main:explicit:orion-mc-check-20261230",NOW-2000,"agent.run.started","started")
 event("collision","agent:main:explicit:orion-mc-check-20261229",NOW-1000,"agent.run.finished","succeeded")
 event("old","agent:main:explicit:orion-mc-review",NOW-a.ADHOC_WINDOW_MS-1,"agent.run.started","started")
 con.commit();con.close();before=pathlib.Path(p).read_bytes()
 r=a.read_adhoc_runs(p,NOW);assert r is not None
 by={x["id"]:x for x in r["runs"]}
 def get(run):return by[a.hashlib.sha256(run.encode()).hexdigest()[:16]]
 assert len(by)==5
 assert get("one")["label"]=="LinkedIn · delivery" and get("one")["state"]=="completed"
 assert get("two")["label"]=="Orion ad hoc task" and get("two")["state"]=="blocked"
 assert get("three")["state"]=="blocked" and get("running")["state"]=="running" and get("stale")["state"]=="unknown"
 assert pathlib.Path(p).read_bytes()==before
 assert a.adhoc_label("agent:main:explicit:orion-mc-1234567")=="Orion ad hoc task"
 assert a.adhoc_label("agent:main:explicit:orion-mc-https://a.com")=="Orion ad hoc task"
 assert a.adhoc_label("agent:main:explicit:orion-mc-secret")=="Orion ad hoc task"
 assert a.read_adhoc_runs(str(pathlib.Path(td)/"missing.sqlite"),NOW) is None
 assert not pathlib.Path(td,"missing.sqlite").exists()
print("PASS ad hoc SQLite fixtures: provenance, cron exclusion, no raw labels, timeout/stale, missing store, unchanged DB")
