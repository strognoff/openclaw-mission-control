# Mission Control V2 — recovery progress deploy runbook

**Commit:** 8e75938 (origin/main) — includes 392a033 (feature), 006be89 (hardening),
099c613 (bounded reads + peer allowlist), 8e75938 (native writer)
**Repo:** https://github.com/strognoff/openclaw-mission-control (origin/main = 8e75938)
**Native writer repo:** https://github.com/strognoff/darkbrief-channel (origin/main = da81524)
**Prepared by:** Quinn · 2026-12-31 12:35 UTC

---

## What this deploys

A read-only **Recovery** panel on the existing Mission Control dashboard, showing
stage-aware recovery progress for each bot. The recovery block rides the snapshot
the passive collector already publishes — there is **no new route, no new SSE
channel, no extra poll and no model call**.

## Why it needs root

Two things are root-only:

1. /opt/menuboard-mc-v2 is root-owned (mode 0755).
2. The production SQLite DB /var/lib/menuboard-mc-v2-api/mission-control.db is
   root-only (the unit runs with DynamicUser=yes + StateDirectory= +
   ProtectSystem=strict).

## Safety properties of the change

- **Additive + nullable.** The only schema change is one nullable column:
  Snapshot.recovery String?. Existing rows stay valid; pre-feature snapshots
  still validate against the API schema.
- **No data migration.** No backfill, no rewrite of existing rows.
- **The README forbids prisma db push against an existing production DB.**
  The DB step below is a hand-written ALTER TABLE, not db push.
- **The collector is passive and read-only.** It reads a journal file and
  publishes a snapshot. It starts nothing, writes nothing, republishes nothing.
- **Backfill is not attempted.** Snapshots taken before the deploy have no
  recovery value and render as "no recovery tracked" — correct, not a gap.

---

## Step 0 — pre-flight (read-only, safe)

    cd /opt/menuboard-mc-v2
    git fetch origin
    git log --oneline -1 origin/main      # expect: 8e75938 feat(recovery): add the native recovery writer ...

Confirm the three units are healthy before touching anything:

    systemctl status menuboard-mc-v2-api menuboard-mc-v2-collector menuboard-mc-v2-web --no-pager

**Take a backup of the production DB first.** This is the only irreversible thing
in the runbook, so do it even though the change is additive:

    cp -a /var/lib/menuboard-mc-v2-api/mission-control.db           /var/lib/menuboard-mc-v2-api/mission-control.db.bak-pre-recovery-8e75938

## Step 1 — deploy the new tree

    cd /opt/menuboard-mc-v2
    git checkout 8e75938
    git log --oneline -1               # expect: 8e75938

If /opt/menuboard-mc-v2 is not a git checkout, instead copy the built
artifacts from a clean checkout of 8e75938 — preserve the existing
.orion-* and .rollback-* directories that are already in that tree.

## Step 2 — add the column (additive, non-destructive)

**Do NOT run prisma db push against this DB.** Use a plain ALTER TABLE:

    sqlite3 /var/lib/menuboard-mc-v2-api/mission-control.db       "ALTER TABLE Snapshot ADD COLUMN recovery TEXT;"

Verify it landed and that nothing was dropped:

    sqlite3 /var/lib/menuboard-mc-v2-api/mission-control.db ".schema Snapshot" | grep recovery
    sqlite3 /var/lib/menuboard-mc-v2-api/mission-control.db "PRAGMA integrity_check;"

Expected: recovery TEXT present, integrity_check returns ok.

## Step 3 — regenerate the Prisma client + build

    cd /opt/menuboard-mc-v2
    MC_DATABASE_URL="file:/var/lib/menuboard-mc-v2-api/mission-control.db"       ./runtime/node ./node_modules/prisma/build/index.js generate       --schema ./apps/api/prisma/schema.prisma

Then build the three apps the same way the existing deploy does (see
ops/v2/ in the deployed tree for the exact build invocation).

## Step 4 — restart the three units

    systemctl restart menuboard-mc-v2-api
    systemctl restart menuboard-mc-v2-collector
    systemctl restart menuboard-mc-v2-web

They can be restarted in any order; the collector tolerates the API being
briefly unavailable and retries on its next poll (30s).

## Step 5 — live read-back (no fabricated incidents)

Do **not** hand-write a snapshot to make the panel look populated. The panel must
show what the collector actually publishes.

    # 1. is the collector healthy and polling?
    journalctl -u menuboard-mc-v2-collector -n 40 --no-pager

    # 2. does the API return the new column for existing snapshots?
    #    (recovery should be null/absent for pre-deploy snapshots - that is correct)
    curl -sS -H "authorization: Bearer <api-key from the unit's CREDENTIALS_DIRECTORY>"          http://127.0.0.1:8794/v1/agents/snapshots?limit=1 | head -c 2000

    # 3. is the dashboard serving the panel?
    curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8791/agents/login

The collector will pick up each bot's own recovery journal if that bot writes one
to state/recovery/journal.jsonl. A bot that does not yet write that file will
simply show no recovery entry — which is the correct "unknown", not a fault.

## Step 4b — the native writer (the part that makes the panel real)

Steps 1–4 deploy the READER. Without a writer the panel has nothing to show.
Quinn's writer is deployed **on the bot host, not on the Mission Control host**.

The contract code (the classifier, the closed vocabularies, the reporting API)
lives in the Mission Control repository:

    packages/collector/python/recovery_writer.py

It must be present on the bot host, because the lane's own runner imports it
so the writer and the reader can never drift apart. Two supported layouts:

- the Mission Control repository is checked out on the bot host (the writer
  finds it via `MC_REPO`, defaulting to
  `~/.openclaw/workspace/.orion-worktrees/mc-recovery-20261231`), or
- a local copy of the contract code sits beside the workspace writer
  (`scripts/df_recovery_classify.py` is the fallback).

Verify the writer is importable and does NOT pollute `sys.path` (it runs inside
another lane's process, and a polluted `sys.path` shadows lane modules with
stale copies):

    python3 - <<'EOF'
    import importlib.util, sys
    before = list(sys.path)
    spec = importlib.util.spec_from_file_location(
        'w', '/home/cechinel/.openclaw/workspace/scripts/quinn_recovery_writer.py')
    m = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = m
    spec.loader.exec_module(m)
    print('added to sys.path:', [p for p in sys.path if p not in before])
    print('classifier:', m.classifier.__file__)
    EOF

Expected: `added to sys.path: []` and the classifier resolving to the Mission
Control contract code.

The Dark Brief PM orchestrator is the reference integration and is already
live in `darkbrief-channel` at `da81524`:

    darkbrief-channel/scripts/df_pm_orchestrator.py

It reports the outcome immediately before it prints its final JSON, so stdout's
last line is still the JSON the scheduler parses. A failure to report never
changes the run's exit code.

**Do not** run the writer manually to populate the panel. The rows must come
from real runs. The journal is append-only; the writer is idempotent, so
re-running it over the same receipts writes nothing new.

To see what the writer would do without writing anything:

    python3 scripts/quinn_recovery_writer.py --dry-run

## Step 6 — rollback (if needed)

    systemctl stop menuboard-mc-v2-api menuboard-mc-v2-collector menuboard-mc-v2-web
    cp -a /var/lib/menuboard-mc-v2-api/mission-control.db.bak-pre-recovery-392a033           /var/lib/menuboard-mc-v2-api/mission-control.db
    cd /opt/menuboard-mc-v2 && git checkout ab362ee
    # then rebuild + restart as in step 3/4

Note: rolling back the code but **not** the column is also safe — the column is
nullable and unused by the old code. Only restore the DB backup if the DB
itself is suspect.

---

## What was verified before this runbook was written

All against a **local verification stack** (fresh throwaway SQLite DB on port
8894, dashboard on 8896) — **not** against production:

- Full chain end to end through the real entry point a user uses:
  journal -> collector reader -> projector -> POST /v1/agents/snapshots (202) ->
  SQLite -> GET /v1/agents/snapshots -> authenticated dashboard render.
- The rendered panel shows: Recovery / 1 tracked / Needs attention / df-pm /
  quinn / stage Media / Class Validation / Attempts 0/3 / Action Held for review.
- Privacy scan of the rendered HTML: no filesystem paths, no stack traces, no
  URLs, no raw error text, no tokens.
- Test counts: shared 34, collector 132, dashboard 127, api 47 — all passing.
- The API read-back returned the newest journal row per incident key
  (requires_attention, not the earlier classified row).
- Current counts on `a4a09af`: shared **71 passing**, collector **178 passing**,
  dashboard **127 passing**, api **51 passing**, the contract writer's own
  suite **11 passing**, and the schema-doc drift check **OK** (19 job ids on
  both sides).
- The API package uses **SQLite**, not Postgres (the datasource provider is
  `sqlite`, and `MC_DATABASE_URL` is `file:./prisma/dev.db`), and the api
  suite **passes**. Run it from `apps/api` — the `prisma db push` inside the
  test uses `cwd: process.cwd()`, so running vitest from the repository root
  fails with 'Could not find Prisma Schema' for every package at once. Run
  each package from its own directory.
- The API recovery persistence path is now covered by its own tests (the 4
  added in `a4a09af`), because no api test previously ever sent a snapshot
  containing a `recovery` field. They go through the real HTTP entry point:
  a recovery block is stored in the `recovery` column and read back
  normalised; a non-digest incident key is refused **on read** (the whole
  entry is dropped and the summary is null, because 'nothing to report' and
  'something we could not read' are deliberately the same answer); a
  stringly-typed `verified` flag is refused at ingest (HTTP 400, nothing
  stored); and a snapshot that says nothing about recovery leaves the column
  null.
- The native writer's end-to-end behaviour was proven against the real
  journal path: a real failure produced one row with the closed vocabularies
  (`phase: media`, `classifiedAs: validation`, `safeCause: hold_for_review`,
  `status: requires_attention`, `verified: false`); a successful run produced
  one `verified` row; a dry run produced **no** row; and the production
  journal stayed byte-identical (9 rows, sha256
  `c79ff9d3be6452cef96bc44edce4073875c5b8712b4fa8d098245c88c9a60fc2`).
- The Dark Brief repository suite: **255 tests, 1 failure** — the one
  failure (`test_gate_fallback_is_explicit_and_evidence_bound`) is
  **pre-existing** and reproduces with all of this work stashed; it is not
  part of this change.

**Not yet verified:** anything against production. This runbook is what makes
that verification possible.
