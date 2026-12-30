"""Only synthetic SQLite metadata, no network or actual host data."""
import pathlib,sys,tempfile,sqlite3
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/"python"))
import adhoc_runs_readonly as a
NOW=1798641600000

# Two task_runs index shapes are in the wild. The runtime_run index serves
# the runtime and the run_id predicate together; the older run_id index
# serves only the run_id one. A host with either must produce the same
# receipts -- the anti-join is what excludes cron runs, and it must not
# depend on which index the host happens to carry.
PREFERRED_INDEX="CREATE INDEX idx_task_runs_runtime_run ON task_runs(runtime,run_id);"
LEGACY_INDEX="CREATE INDEX idx_task_runs_run_id ON task_runs(run_id);"

SCHEMA="""CREATE TABLE audit_events(run_id TEXT,session_key TEXT,occurred_at INTEGER,action TEXT,status TEXT,kind TEXT,sequence INTEGER);
 CREATE INDEX idx_audit_events_time ON audit_events(occurred_at DESC,sequence DESC);
 CREATE TABLE task_runs(runtime TEXT,run_id TEXT);
 """

def seed(con):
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

def make_db(path,indexes):
 con=sqlite3.connect(path)
 con.executescript(SCHEMA+"".join(indexes))
 seed(con);con.commit();con.close()
 return path

def scenario(indexes):
 """Same seed, one task_runs index shape: the receipts must not change."""
 with tempfile.TemporaryDirectory() as td:
  p=make_db(str(pathlib.Path(td)/"state.sqlite"),indexes)
  before=pathlib.Path(p).read_bytes()
  r=a.read_adhoc_runs(p,NOW);assert r is not None
  by={x["id"]:x for x in r["runs"]}
  def get(run):return by[a.hashlib.sha256(run.encode()).hexdigest()[:16]]
  assert len(by)==5
  assert get("one")["label"]=="LinkedIn · delivery" and get("one")["state"]=="completed"
  assert get("two")["label"]=="Orion ad hoc task" and get("two")["state"]=="blocked"
  assert get("three")["state"]=="blocked" and get("running")["state"]=="running" and get("stale")["state"]=="unknown"
  # The cron run stays excluded by the anti-join in every index shape: the
  # task_runs row with runtime='cron' removes that receipt entirely.
  assert "Finance · review" not in [x["label"] for x in r["runs"]]
  assert pathlib.Path(p).read_bytes()==before
  return r

def chosen(indexes):
 """Which fixed statement the helper picks for a given index shape."""
 with tempfile.TemporaryDirectory() as td:
  p=str(pathlib.Path(td)/"state.sqlite")
  con=sqlite3.connect(p)
  con.executescript("CREATE TABLE task_runs(runtime TEXT,run_id TEXT);"+"".join(indexes))
  sql=a.adhoc_choose_sql(con)
  con.close()
  return sql

# The preferred index shape.
preferred=scenario([PREFERRED_INDEX])
# The legacy run_id index shape: the same receipts, no runtime_run index.
legacy=scenario([LEGACY_INDEX])
assert legacy["runs"]==preferred["runs"]
# Both indexes present: the preferred runtime_run statement is the one used.
both=scenario([PREFERRED_INDEX,LEGACY_INDEX])
assert both["runs"]==preferred["runs"]
# The statement is chosen by verified index, never assembled from the store.
assert chosen([PREFERRED_INDEX])==a.ADHOC_SQL_RUNTIME_RUN
assert chosen([LEGACY_INDEX])==a.ADHOC_SQL_RUN_ID
assert chosen([PREFERRED_INDEX,LEGACY_INDEX])==a.ADHOC_SQL_RUNTIME_RUN
assert chosen([])is None
assert chosen(["CREATE INDEX idx_task_runs_run_id ON task_runs(runtime,run_id);"]) is None
assert chosen(["CREATE INDEX idx_task_runs_runtime_run ON task_runs(run_id,runtime);"]) is None
assert chosen(["CREATE INDEX idx_task_runs_run_id ON task_runs(run_id) WHERE runtime='cron';"]) is None
# No usable anti-join index: unavailable, not zero.
with tempfile.TemporaryDirectory() as td:
 p=make_db(str(pathlib.Path(td)/"state.sqlite"),[])
 assert a.read_adhoc_runs(p,NOW) is None
# A missing store stays missing: the read never creates it.
with tempfile.TemporaryDirectory() as td:
 assert a.read_adhoc_runs(str(pathlib.Path(td)/"missing.sqlite"),NOW) is None
 assert not pathlib.Path(td,"missing.sqlite").exists()
assert a.adhoc_label("agent:main:explicit:orion-mc-1234567")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-mc-https://a.com")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-mc-secret")=="Orion ad hoc task"
for slug,title in [
 ("finance-import-subscription-evidence","Finance · Import subscription evidence"),
 ("finance-test-protected-app","Finance · Test protected app"),
 ("finance-prepare-production-launcher","Finance · Prepare production launcher"),
 ("bd-improve-theme-selection","Big Dino · Improve theme selection"),
 ("mc-kanban-adhoc","Mission Control · Integrate ad hoc cards"),
 ("mc-prepare-deployment","Mission Control · Prepare dashboard deployment"),
 ("mc-adhoc-jarvis-compatibility","Mission Control · Fix Jarvis ad hoc compatibility"),
 ("mc-one-board","Mission Control · Merge ad hoc cards into Kanban"),
 ("mc-adhoc-legacy-index","Mission Control · Fix legacy audit index"),
 ("linkedin-publisher-fallback","LinkedIn · Improve publisher fallback"),
 ("df-trend-selector","Dark Brief · Improve trending topic selection"),
 ("nova-backup-split","Backup · Repair backup splitting"),
 ("nova-config-review","Configuration · Review bot configuration"),
 ("nova-health-report","Fleet · Review health report"),
 ("nova-linkedin-editor","LinkedIn · Repair post editor"),
 ("rod-theme-selection","Big Dino · Improve theme selection"),
 ("bdt-scene-review","Big Dino · Review Truck race scenes"),
 ("bdf-story","Big Dino · Improve Friends episode story"),
 ("jarvis-receipt-preview","Finance · Review receipt preview"),
 ("finance-receipt-preview","Finance · Review receipt preview"),
 ("rod-sync-theme","Big Dino · Sync theme changes"),
 ("deploy-theme","Deploy theme update"),
 ("local-ptbr-source-truck","Big Dino · Check local Portuguese Truck source"),
 ("audit-schedule-truck","Big Dino · Audit Truck schedule"),
 ("first-schedule-truck","Big Dino · Review Truck scheduling"),
 ("exact-schedule-thumbnail-truck","Big Dino · Review Truck thumbnail and schedule"),
 ("exact-private-truck-upload","Big Dino · Verify private Truck upload"),
 ("briefing-nova","Fleet · Prepare briefing"),
 ("deploy-linkedin-nova","LinkedIn · Deploy publication workflow"),
 ("linkedin-nova-repair","LinkedIn · Repair publication workflow"),
 ("deploy-nova","Nova · Deploy bot update"),
 ("linkedin-publish","LinkedIn · Publish daily update"),
 ("nova-schema","Nova · Work on bot schema"),
 ("finance-secure-staging","Finance · Prepare secure staging"),
 ("evidence-finance-import-private","Finance · Import evidence"),
 ("finance-ledger","Finance · Work on finance ledger"),
 ("auth-finance-tests","Finance · Test app authentication"),
 ("public-registration-rod-source","Big Dino · Register public master source"),
 ("deploy-selector-theme","Deploy theme selector update"),
 ("contract-local-ptbr-source-truck","Big Dino · Validate Portuguese Truck source contract"),
 ("cover-truck","Big Dino · Review Truck cover"),
 ("cover-truck-verified","Big Dino · Verify Truck cover"),
 ("build-finance-isolated","Finance · Build isolated app"),
 ("finance-integrate-ledger","Finance · Integrate finance ledger"),
 ("finance-smoke","Finance · Run app smoke checks"),
 ("finance-fixture","Finance · Validate app fixtures"),
 ("auth-finance-finish","Finance · Complete app authentication"),
]:
 assert a.adhoc_label("agent:main:explicit:orion-"+slug+"-20261230")==title,(slug,a.adhoc_label("agent:main:explicit:orion-"+slug+"-20261230"),title)
assert a.adhoc_label("agent:main:explicit:orion-finance-import-subscription-evidence-alice@example.com")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-finance-import-subscription-evidence-123456")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-mc-one-board-supersecret")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-finance-import-subscription-evidence-credential")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-mc-kanban-adhoc-unknownmodifier")=="Mission Control · Integrate ad hoc cards"
assert a.adhoc_label("agent:main:explicit:orion-unrelated-opaque-task")=="Orion ad hoc task"
for role in ("nova","rod","jarvis"):
 assert a.adhoc_label("agent:main:explicit:orion-"+role+"-unknown-task")=="Orion ad hoc task"
assert a.adhoc_label("agent:main:explicit:orion-nova-backup-password")=="Orion ad hoc task"
print("PASS ad hoc SQLite fixtures: provenance, cron exclusion, no raw labels, timeout/stale, missing store, unchanged DB, legacy run_id index, preferred index choice")
