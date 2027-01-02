# OpenClaw Mission Control

Live operations dashboard for OpenClaw agents. One screen that shows what
every agent in the fleet is doing — live status, scheduled jobs, gateway
health, host resources, and token/cost usage — refreshed from periodic
read-only snapshots.

**Mission Control V2 is a passive observer.** One collector, hosted on the
gateway host, pulls a bounded snapshot from each agent host over a pinned,
read-only SSH transport and posts it to a private API. It never runs an
agent or a model, never writes to a monitored host, and never changes an
agent's OpenClaw configuration, jobs, prompts or sessions.

> **V2 is the current architecture.** The earlier V1 design — an OpenClaw
> native plugin installed on every agent, pushing events to a public API —
> is **deprecated and is not installed on any agent host**. Do not install
> the plugin to get a dashboard. See [Legacy V1](#legacy-v1-deprecated-not-installed).

---

## Contents

- [How it works](#how-it-works)
- [The collector](#the-collector)
- [Read-only evidence: what may leave a host](#read-only-evidence-what-may-leave-a-host)
- [The allowlist](#the-allowlist)
- [Recovery progress](#recovery-progress)
- [The snapshot API](#the-snapshot-api)
- [Cadence, staleness and retention](#cadence-staleness-and-retention)
- [The dashboard](#the-dashboard)
- [Navigation between sections](#navigation-between-sections)
- [Token and cost](#token-and-cost)
- [Authentication and restricted access](#authentication-and-restricted-access)
- [Production: build, deploy, service boundaries](#production-build-deploy-service-boundaries)
- [Rollback](#rollback)
- [Tests](#tests)
- [Repository layout](#repository-layout)
- [Legacy V1 (deprecated, not installed)](#legacy-v1-deprecated-not-installed)
- [Not yet implemented](#not-yet-implemented)

---

## How it works

```
   ┌──────────────────────────────────────────────────────────────────────────┐
   │                    Gateway host (the collector's host)                   │
   │                                                                          │
   │   ┌────────────────────────────────────────────────────────┐              │
   │   │  menuboard-mc-v2-collector.service  (DynamicUser)     │              │
   │   │  bounded poll, ~1/minute/host, no agent, no model call  │              │
   │   └───────────┬────────────────────────────────────────────┘              │
   │               │ pinned SSH (fixed `python3 -` on stdin,                    │
   │               │ literal tailnet address, pinned host key)                 │
   │               ├──────────────┬──────────────┬──────────────┐               │
   │               ▼              ▼              ▼              ▼               │
   │          agent host     agent host     agent host     agent host           │
   │          (read-only)    (read-only)    (read-only)    (read-only)          │
   │                                                                          │
   │   ┌────────────────────────────────────────────────────────┐              │
   │   │  menuboard-mc-v2-api.service  →  127.0.0.1:8794         │              │
   │   │  Fastify + Prisma + SQLite, snapshot store, SSE broker  │              │
   │   └───────────┬────────────────────────────────────────────┘              │
   │               │ loopback only                                            │
   │   ┌───────────▼────────────────────────────────────────────┐              │
   │   │  menuboard-mc-v2-web.service  →  127.0.0.1:8791         │              │
   │   │  Next.js dashboard, owner-authenticated                  │              │
   │   └───────────┬────────────────────────────────────────────┘              │
   └───────────────┼──────────────────────────────────────────────────────────┘
                   │ nginx: only the /agents prefix is routed here
                   ▼
            owner browser
```

Three services, three loopback ports, one direction of data flow:

| Unit | Role | Bound to |
|---|---|---|
| `menuboard-mc-v2-collector.service` | Pulls snapshots from the agent hosts and pushes them to the API | health endpoint on `127.0.0.1:8793` |
| `menuboard-mc-v2-api.service` | Stores snapshots and serves the read API + SSE | `127.0.0.1:8794` |
| `menuboard-mc-v2-web.service` | Serves the owner-authenticated dashboard | `127.0.0.1:8791` |

Nothing but the dashboard is reachable from outside the host. The API and
the collector's health endpoint are loopback-only by construction (see
[Authentication and restricted access](#authentication-and-restricted-access)).

---

## The collector

The collector is the only component that talks to an agent host. It is
hosted once, on the gateway host, and it polls a fixed set of four agent
ids — `quinn`, `jarvis`, `nova`, `rod` — over SSH.

Design rules, all enforced in code rather than by convention
([`packages/collector/src/sources/ssh-source.ts`](packages/collector/src/sources/ssh-source.ts)):

- **The remote command is fixed.** The collector pipes one bundled Python
  program to `python3 -` on the remote host's stdin. It takes no argument,
  so there is no channel through which a UI, a config field or a remote
  peer could inject a command, a path or a parameter.
- **Only literal tailnet addresses are accepted.** The target must be a
  literal IPv4 address inside the Tailscale CGNAT range. A hostname is
  refused even when it looks like a tailnet name — a name can be
  re-pointed, so it cannot be pinned. An address outside the range is
  refused outright: the pull never leaves the tailnet.
- **The host key is pinned twice.** OpenSSH is told to use a root-owned
  `known_hosts` file with `StrictHostKeyChecking=yes`, and the collector
  independently verifies that entry's SHA256 fingerprint against the
  fingerprint recorded in the config. A mismatch stops the pull *before*
  the connection is made. There is no keyscan trust-on-first-use.
- **Credentials are referenced by id only.** The secret value is read by
  the SSH askpass helper from systemd's credential directory, so it never
  enters the collector's argv, environment, log or the repository. The
  collector never opens the credential directory itself — it passes the id
  and the directory path, nothing else.
- **ssh's stderr is drained and discarded.** It is never captured, logged
  or forwarded into a snapshot, because a raw ssh message can carry a host
  name, a path or a prompt and there is no safe way to redact one here.
- **One attempt per poll**, bounded in time and in output size.

The collector runner lives in
[`apps/collector/src/run.ts`](apps/collector/src/run.ts); the transport,
sources and projection live in
[`packages/collector/`](packages/collector/).

---

## Read-only evidence: what may leave a host

The remote program reads exactly three things, all read-only
([`packages/collector/python/remote_snapshot_readonly.py`](packages/collector/python/remote_snapshot_readonly.py)):

1. **The OpenClaw cron job table** — through a read-only SQLite connection
   (`mode=ro` plus `PRAGMA query_only=ON`), selecting allowlisted columns
   only. The reader has no write path at all.
2. **The host's own `/proc` counters** — load, memory and CPU — plus root
   filesystem usage.
3. **The local gateway's loopback readiness document** — on the fixed,
   verified loopback port that every agent host already serves.

It reads **no configuration file**. The private OpenClaw host config —
which holds the gateway auth token — is never opened, never parsed and
never copied out of. Discovering that port would mean reading that config,
so the port is a verified constant instead.

A field the readiness document does not carry is reported as **unknown**,
never derived from a neighbouring field: a gateway that answers 200
without a core-readiness flag has an unknown core, not a ready one.

The helper writes exactly one JSON envelope on stdout. It never writes a
file, never opens a socket other than to loopback, never follows a
redirect, and never forwards a job description, a job payload, a log line
or a file path. A failure is reported as a short, path-free label; nothing
is guessed and no value is carried over from an earlier run.

The token/cost read rides on the same connection, in the same program
([`packages/collector/python/usage_readonly.py`](packages/collector/python/usage_readonly.py)
for a local host,
[`remote_snapshot_readonly.py`](packages/collector/python/remote_snapshot_readonly.py)
for a remote one). The two are kept byte-identical in their SQL by a test,
so a host read over SSH reports exactly what a local read reports.

---

## The allowlist

Every value that leaves a source passes through one module
([`packages/collector/src/allowlist.ts`](packages/collector/src/allowlist.ts)).
It is a strict, fixed allowlist: **a field that is not named there is
dropped, not forwarded.** This is the single place where "what may leave
the host" is decided.

- Strings pass through the shared sanitiser — token-shaped content
  (`sk-…`, `ghp_…`, JWTs, PEM blocks, `Bearer …`, `password: …`,
  `cookie: …`) is redacted — and are then truncated per field.
- Numbers must be finite; anything else becomes `null`.
- Timestamps must parse as a date; anything else becomes `null`.
- Booleans are strict.
- Arrays are bounded in length; the excess is dropped.
- Unknown keys never appear in the output.

| Bound | Value |
|---|---|
| `MAX_NAME` | 120 |
| `MAX_LABEL` | 200 |
| `MAX_ERROR` | 160 |
| `MAX_JOBS` | 200 |
| `MAX_LOGS` | 40 |
| `MAX_ID` | 128 |
| `MAX_USAGE_MODELS` | 20 |

---

## Recovery progress

The dashboard can show how each bot's own recovery is progressing: which
job stopped, at which pipeline stage, how the failure was classified, how
many attempts have been used, and when the next check is due.

**It rides the existing snapshot.** The recovery block is part of the same
payload the collector already publishes, on the same poll, to the same API
and the same SSE stream. There is no new route, no new connection, no
extra poll and no model call. The dashboard renders it from the
snapshots array the page already holds.

### Where the data comes from

Each bot writes its own recovery journal
(`~/.openclaw/workspace/state/recovery/journal.jsonl`). The read-only
remote reader picks it up on that host during the same SSH pull that
already reads the cron table and the `/proc` counters — a fixed,
discovered path, a hard byte cap, a hard row cap, and a closed
vocabulary. It is optional: a host with no journal simply reports no
recovery block, and a malformed row is skipped rather than breaking the
snapshot.

The reader keeps the **newest row per incident key**, so an incident's
current state is what is shown and older rows are history. When neither
row carries a usable timestamp the tie is broken by read order, because
the journal is append-only and the later line is the newer observation.

**The file is read inside a hard boundary.** The reader opens the path
with `O_NOFOLLOW` and confirms via `fstat` that the handle refers to
a regular file, so a symlink, a fifo, a socket, a device or a directory
is refused rather than read. Only the tail of the file is parsed, the
read is capped (256 KiB / 500 rows locally, 64 KiB / 200 rows remotely),
and the row cap is enforced while walking **backward**, so the newest
rows are the ones that survive the cap.

### What may leave the host

A recovery entry carries exactly these fields and nothing else:

| Field | Meaning |
|---|---|
| `incidentKey` | Opaque identity, shaped `inc_<16 hex>`. It identifies, it never describes. |
| `jobId` | An allowlisted lane id. **The label is looked up, never written.** |
| `phase` | The pipeline stage the work is at. |
| `status` | `detected` / `classified` / `retrying` / `verified` / `requires_attention` / `failed`. |
| `classifiedAs` | `transient` / `provider` / `rate` / `admission` / `data` / `validation` / `auth` / `permanent` / `unknown`. |
| `safeCause` | The safe next action. |
| `attempt`, `maxAttempts` | The attempt budget. |
| `detectedAt`, `updatedAt`, `nextCheckAt` | Strict UTC ISO-8601 timestamps. |
| `autoRecoverAllowed`, `verified` | Real booleans, owner-asserted. |

There is **no free-text field**. A log line, a file path, a URL, a
title, a stack trace and a secret are dropped by the reader before they
can reach the host boundary, and the shared normaliser drops them again
on the way in. Two tests assert the exact allowed field set, so a field
added by mistake fails the suite rather than shipping.

Three properties are enforced strictly rather than leniently, because
each of them was a way for a writer to assert something it had not
earned:

- **The label is looked up, not read.** The writer names a lane by an
  allowlisted `jobId`; the reader maps that id to a fixed label it
  already trusts. A truncation bound is not a content guarantee — a
  truncated free-text label still carries whatever the writer put in it
  — so a writer-supplied label is dropped rather than shortened.
- **The key must be a fixed opaque digest.** A key of any other shape
  is **refused**, not sanitised, because a sanitised key could still
  carry content.
- **Booleans are booleans and timestamps are UTC.** The string
  `"false"` is not a boolean (`bool("false")` is `True` in Python),
  so accepting strings would let a writer assert `verified`. A
  date-only string or a local time with no offset is refused, not
  reinterpreted. A `status` of `verified` without a strictly-true
  `verified` flag is **downgraded to `classified`** — a writer cannot
  claim a finished recovery with one word.

### The rules the panel follows

1. **Unknown is displayed as unknown.** An unrecognised phase, class or
   cause is shown as `unknown`. It is never guessed from a neighbouring
   field and never read as a success.
2. **A recovery is only "verified" when its owner said so.** The
   `verified` flag comes from the owner. A `status` of `verified` without
   that flag is not treated as proof — the anti-double-publish guard
   lives on the owner's side.
3. **Retryable is a property of the class, not of the status.**
   `transient`, `provider`, `rate` and `admission` may be retried
   automatically from the last verified artifact. `data`, `validation`,
   `auth` and `permanent` may not — retrying them repeats the same
   refusal and burns the attempt budget.
4. **The panel is read-only.** It starts nothing, retries nothing and
   writes nothing. It renders what the collector observed.
5. **One implementation of the normaliser.** The collector's projector
   and the API's serializer both call `normaliseRecoverySummary` from
   `packages/shared`, so a value cannot mean one thing inbound and
   another outbound.

### The contract is drift-guarded

The closed vocabularies exist on both sides — TypeScript in
`packages/shared/src/recovery.ts` and Python in
`packages/collector/python/remote_snapshot_readonly.py` — because neither
side imports the other. A test compares them directly, so a change on
one side that is not mirrored on the other fails the suite instead of
silently dropping entries from the dashboard.

The same test now guards the **job allowlist** and the **digest shape**,
and it checks that `docs/recovery-schema.md` — the document the other
three bots implement against — still agrees with the shipped code. A
contract document that has drifted from the code would let a peer bot
write to a contract that is not the one being enforced.

### The peer contract

`docs/recovery-schema.md` is the exact contract for the other three
bots: the journal path, the allowlisted job ids and their labels, the
closed vocabularies, the strict field types, and the append-only write
rule. A script (`scripts/check-recovery-schema-doc.py`) verifies it
against the code.

**A dashboard with no actual writer is not finished.** Quinn's own
writer is `scripts/quinn_recovery_writer.py`. It is called BY a lane's
own runner, at the point where that runner already knows its durable
stage-specific outcome — so it rides the existing entry point, with no
new scheduler job, no extra polling, no model call and no new route.
It classifies the failure and appends a contract-conformant row with
`open(path, "a")` (O_APPEND). It is idempotent, and it reports — it
never starts, restarts, publishes or sends anything.

The Dark Brief PM orchestrator is the reference integration
(`darkbrief-channel/scripts/df_pm_orchestrator.py`): it reports the
outcome immediately before it prints its final JSON, so stdout's last
line is still the JSON the scheduler parses, and a failure to report
never changes the run's exit code.

The contract code itself — the classifier, the closed vocabularies and
the reporting API — lives in this repository at
`packages/collector/python/recovery_writer.py`, so the writer and the
reader can never drift apart. A peer bot implements the same contract
described in `docs/recovery-schema.md`; the exact journal path, the
allowlisted job ids, the vocabularies, the strict field types and the
append-only write rule are all specified there.

---

## The snapshot API

`apps/api` is a Fastify service over Prisma/SQLite. It binds to
`127.0.0.1:8794` and is not exposed publicly. The collector pushes
snapshots to it; the dashboard reads from it through its own server-side
proxy.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | none | Liveness probe (loopback only in production) |
| `POST` | `/v1/agents/snapshots` | admin key | Ingest a snapshot batch (what the collector calls) |
| `GET` | `/v1/agents/snapshots` | admin key | Recent snapshots |
| `GET` | `/v1/agents/:id/snapshots` | admin key | One agent's snapshot history |
| `GET` | `/v1/agents` | admin key | Agent list |
| `GET` | `/v1/agents/:id` | admin key | One agent with its recent events and runs |
| `GET` | `/v1/agents/events/recent` | admin key | Most recent events across the fleet |
| `GET` | `/v1/agents/events/stream` | admin key | SSE live feed |

`MC_ADMIN_KEY` is the only ingest credential. It is presented as a bearer
token and is never written to the database, the config file or a log.

Ingested snapshots are validated against
[`apps/api/src/snapshot-schema.ts`](apps/api/src/snapshot-schema.ts),
which rejects anything whose provenance the dashboard cannot vouch for —
in particular a cost in a currency other than USD, or a cost whose basis
is not `runtime-estimated`.

The event-ingest endpoints that the legacy V1 plugin used
(`/v1/agents/register`, `/v1/agents/events`, `/v1/agents/heartbeat`,
`/v1/agents/admin/keys`) still exist in the API but are **not part of V2**:
no agent calls them, and the dashboard's proxy refuses to forward to them
(see [Authentication and restricted access](#authentication-and-restricted-access)).

---

## Cadence, staleness and retention

The collector's scheduler
([`packages/collector/src/collector.ts`](packages/collector/src/collector.ts))
guarantees, in order of importance:

1. **Bounded work.** Each source is polled on a fixed cadence with a
   per-poll timeout. Nothing can run away.
2. **No overlap.** A source is never polled while its previous poll is
   still running — even if that poll ignored its abort signal. A source
   that hangs is skipped, not doubled up.
3. **Backoff on failure.** A failing source is retried with exponential
   backoff up to a ceiling, so a dead remote host cannot become a hot loop.
4. **Jitter.** The interval is randomised so several sources — and
   several collectors — never synchronise into a thundering herd.
5. **Honest freshness.** Health is derived from what actually happened.

| Setting | Default | Meaning |
|---|---|---|
| `intervalSeconds` | 60 | Poll cadence per host |
| `jitterMs` | 15 000 | Random extra delay per poll |
| `timeoutMs` | 20 000 | A poll that takes longer is abandoned, not waited on |
| `staleAfterMs` | 180 000 | A snapshot older than this is reported `stale`, not `ok` |

Snapshot health is one of four values, and each means something specific:

| Health | Meaning |
|---|---|
| `ok` | The last attempt succeeded and the data is inside the freshness budget |
| `stale` | The last attempt succeeded, but the data is older than the budget |
| `unreachable` | The last attempt failed |
| `unknown` | Never attempted — no claim is made |

A failed pull publishes an explicit `unreachable` snapshot with the reason
`Snapshot pull failed; gateway state unknown`. It is never recorded as a
green first paint, and an error is never carried over from an earlier run.

**Retention.** The API runs an in-process retention sweep that deletes
event rows older than `MC_RETENTION_DAYS` (default 30) every
`MC_RETENTION_INTERVAL_MS` (default 1 hour). The sweep is guarded by a
file lock so several API processes on one box do not all run it. Run rows
are kept indefinitely. An offline reaper marks an agent offline once no
heartbeat has arrived for `MC_OFFLINE_AFTER_MS` (default 90 s).

**Cost.** The token/cost read adds ≈ 2.7 ms of SQL and ≈ 50 ms of wall
clock per host per poll — roughly a 0.08 % duty cycle on one core. It is
index-only range scans against covering indexes, against a store the read
does not write. Measured numbers are in
[`docs/token-cost.md`](docs/token-cost.md).

The measured cost of the *whole* collector poll, including what it
inherits from the OpenClaw CLI, is in
[`docs/baseline.md`](docs/baseline.md) — including the known open item
there about the gateway-status subprocess inflating the day log.

---

## The dashboard

`apps/dashboard` is a Next.js 14 App Router app built with
`output: "standalone"` and served under the `/agents` base path. It is
owner-authenticated; unauthenticated visitors never receive agent data.

Views:

- **Overview** — a snapshot panel with the current per-agent state, the
  agent office and detail view, and the live activity feed.
- **Agent detail** — `/agents/<agent-id>` — one agent's snapshot, jobs,
  gateway summary, resources and recent activity.
- **Live activity** — a chronological stream fed by SSE, so the page
  updates without a manual refresh. A shared SSE provider serves the
  overview and the per-agent views. The section has two readings of the
  same stored data: a **timeline** of observed changes and a **Kanban
  board** of current job status (see below).

The browser never holds the API admin key. Data is fetched same-origin
through a server-side proxy that attaches the key server-side.

---

### Navigation between sections

The overview is one long page — the fleet snapshot, the token and cost
disclosure, the agent fleet, the agent office disclosure and the live
activity board (timeline / Kanban). A compact bar at the top of the
content links to those sections so the page can be reached without
scrolling it by hand.

```
Overview  Token & cost  Fleet & jobs  Agent office  Live activity
```

| Section | Anchor | What it points at |
|---|---|---|
| Overview | `#mc-overview` | the snapshot hero |
| Token & cost | `#mc-token-cost` | the token and cost disclosure |
| Fleet & jobs | `#mc-fleet` | the agent fleet and its cards |
| Agent office | `#mc-agents` | the agent office and detail view disclosure |
| Live activity | `#mc-live-activity` | the live activity board (timeline / Kanban) |

Behaviour:

- **Desktop** — the links sit in one compact row that sticks to the top of
  the window while the page scrolls. The bar is **horizontal, never a side
  column**, so the Kanban board still gets the full width of the window.
- **Narrow window** — the links collapse behind a "Sections" button that
  reports its state with `aria-expanded`; Escape closes the menu and puts
  the focus back on the button.
- **Active section** — the link of the section being read is marked with
  `aria-current="true"` and is highlighted; the mark follows the reader
  as the page scrolls. The reading line sits at the top of the reading
  area — the larger of the bottom of the bar and the `scroll-padding-top`
  offset that decides where an anchor lands — so a section that has just
  been followed is the one that is marked.
- **Collapsed sections** — following a link to a section that starts closed
  (token & cost, agent office) opens it, because an anchor into a closed
  disclosure would land on an empty box.
- **Keyboard and links** — every link is a real link with a real `href`, so
  it can be copied, opened in a new tab and reached with the keyboard. The
  hash stays in the address bar, and the back and forward buttons work.

What it deliberately does not do:

- it adds **no page, no route and no request** — every link is an anchor
  into the page that is already rendered;
- it opens **no stream and polls nothing** — the live activity board keeps
  its own single cached SSE connection;
- it makes **no model call and exposes no data** — the sections it links
  to are the sections the page already shows;
- it leaves `/agents/login` and `/agents/<agent-id>` untouched: the bar
  belongs to the overview, not to the layout, so the authentication
  surface is unchanged.

The section list lives in `apps/dashboard/src/lib/dashboard-sections.ts`
and is used by both the bar and the page, so a link can never point at an
anchor that does not exist. The browser suite that covers it is
`apps/dashboard/tests/section-nav.spec.ts`:

```bash
cd apps/dashboard
npm run build:test
npx playwright test --config playwright.nav.config.ts
```

It runs the built dashboard against the fixture API at 1440px, 1920px and
390px wide and asserts the links, the sticky bar, the scroll position
below the bar, the active-section mark, the collapsed sections, the
keyboard path, that the page never scrolls sideways, and that the Kanban
board keeps the full width of the window.

---

### Isometric Pixel Office

The Office tab renders stable named pixel robots with original browser-only SVG
sprites and an isometric cutaway office. Working robots move to their desks and
type; idle robots relax; stale and unavailable observations are visually muted.
A separate warning marker identifies observed last-run failures or gateway
degradation, not an invented live job. The roster uses the existing
`useLiveAgentStates` and shared snapshot stream, with no extra bot requests or
model calls; reduced-motion, keyboard links, and mobile details are supported.

The default original vector office is in source. A private deployment can
optionally provide a locally generated 1536×864 WebP scene at
`/opt/menuboard-mc-v2/runtime/pixel-office.webp` (or
`MC_PIXEL_OFFICE_ART`). The authenticated asset route verifies the same signed
owner session and reads only that fixed configured file; absent art falls back
to the original vector scene. Private local model output is not distributed in
this public repository. The live sprite animation remains browser-only.

### Isolated build retention (Quinn)

`ops/v2/cleanup-isolated-builds.py` defaults to a dry run. On Quinn, a local
user timer runs it daily with a 24-hour age guard and the optional 8-GiB npm
content-cache threshold. It only removes ignored `node_modules` and dashboard
`.next` directories inside verified isolated Mission Control Git worktrees.
It keeps the latest build, skips active worktrees, rejects symlinked or tracked
paths, and leaves source, videos, credentials, sessions, databases, production
and production rollbacks untouched. It does not poll bots or invoke models.
Run `python3 ops/v2/test_cleanup_isolated_builds.py` for guard tests.

### Live activity: the Kanban board

The live activity section has two readings of the same stored data:

- **Timeline** — what changed, as a stream of observed differences (the
  original view, unchanged).
- **Kanban** — current run outcomes on Running, Completed, Blocked and
  Stale / Unknown lanes, plus a separate Scheduled lane showing only the next
  verified execution per bot (maximum four cards). A recurring job can have
  a successful/failed/running occurrence and a later scheduled occurrence
  at the same time. Unique observed jobs and displayed next executions are
  counted separately; the future occurrence has its own ID.

Both views read the same snapshot rows the dashboard already holds, through
the same live-stream provider. Switching between them costs no extra
request, no extra poll and no API change, and the board is read-only —
cards are not draggable and nothing is written.

A status is only claimed when the stored evidence supports it, and the
board fails closed rather than guessing:

- **Completed** needs both a recognised success status and a valid
  completion time. A completion time on its own is never enough — the same
  field also carries skipped and cancelled runs, and records whose outcome
  could not be determined.
- **Scheduled** needs an enabled job, a fresh usable snapshot and a valid
  timezone-qualified next-run time strictly after now, its recorded last run
  and any active run start. Queued/pending without a verified future time is
  not a scheduled execution. Overdue, stale, disabled and unknown times are
  labelled separately; no future time is inferred from an old schedule.
  The Scheduled lane and the next-run-per-bot strip are chronological; the
  lane never expands to all future jobs. Both use absolute date and time in
  Europe/London (GMT/BST, including DST).
- A run that was skipped or cancelled is neither completed nor blocked, and
  a failure label overrides a contradictory success status.

Anything else — a stale or unavailable observation, a host never observed at
all, or a record that supports none of the above — is shown as explicitly
unknown rather than guessed at, and each bot keeps one colour everywhere it
appears. The completion time on a card is the collector's own recorded
completion for that run, and is left empty when it cannot be attributed;
the snapshot time is never substituted for it.

**The lane count is the truth.** The Scheduled lane counts the next
verified execution shown per bot, up to four; the other lanes count observed
job outcomes. Lane sums can include a job twice (last outcome and next
execution); the separate unique-job count never does. Counts never depend
on the number of cards rendered. The other lanes render up to 100 cards;
a lane holding more says so
explicitly ("showing 100 of 143") instead of quietly dropping the rest, and
offers a **show all** button that reveals the remainder. The expansion is
client-only — it re-uses the cards the board already holds in memory, so it
costs no request, no poll and no API call. Even expanded, a lane stays
bounded, and a lane that exceeds that bound keeps the same "showing N of M"
note, so the number on the board is never a claim the board cannot back.
Each lane scrolls inside its own bounded height rather than stretching the
page. The Kanban **Cards per column** control starts at six whole cards, with 8,
10 or 12-card height options and **Reset height**. The selection persists
locally in the browser; the lanes keep their own vertical scrolling and
the control never requests extra bot data. The Live Activity **Fullscreen** control expands the existing panel
using native browser fullscreen, with a fixed accessible fallback for browsers
that do not support it. Escape/Exit restores focus and normal layout; the same
live stream and board are reused.

**Ad hoc activity** shows bounded, recent explicit Orion-task run receipts
from each host's local runtime audit database in the same Running, Completed,
Blocked, and Stale / Unknown lanes as cron jobs, with highlighted Ad hoc
cards and separate receipt counts. Scheduled remains next-per-bot only;
its count and the unique cron count exclude ad hoc receipts. The most recent
10 receipts per bot are bounded (active first); no extra board or poll.
The collector reads only structured timing/status metadata in the same
collection and SSH call. Task titles are selected from fixed safe task-specific rules (known domain
and topic words); unknown modifiers are never echoed;
no raw identifiers, prompts or log bodies are included. A run marked finished
successfully is a runtime outcome, not proof that its deliverable was verified.
Stale/unconfirmed receipts are explicit. Direct chat work is not inferred
without reliable provenance. Older snapshots without this optional field
show ad hoc data unavailable, never a made-up zero.

**The board fills the window.** The dashboard uses the full width of the
browser window — the only gutter is the page's own responsive padding — so
the board is not a narrow column floating in a wide empty margin. From a
desktop window up (1024px and wider) the five lanes share that width
equally and no lane is left clipped behind a scrollbar. Below that, the
lanes keep a fixed width and the board scrolls sideways on purpose, because
five lanes cannot be read side by side on a narrow screen. The page itself
never scrolls sideways in either case: the horizontal scroll belongs to the
board, not to the document.

Full details — the status mapping and the native status vocabulary, the
lane capacity rules, the run identities, the observed-only transition rules,
the duplicate handling and the keyboard and mobile behaviour — are in
[`docs/live-kanban.md`](docs/live-kanban.md).

---

## Token and cost

The dashboard shows what each host spent — in tokens and in money — for
the current UTC day and the current UTC month, per host and for the fleet.

- **Token counts are measured.** They come from the OpenClaw runtime's own
  session-usage store, not from an estimate.
- **Cost is always an estimate**, and the payload says so: `basis` is
  always `runtime-estimated`, `currency` is always `USD`. It is the
  runtime's price applied to a measured count, never a provider invoice.
- **Coverage is stated, not implied.** `complete` ("fully priced"),
  `partial` (the amount is a lower bound) or `unknown` ("pricing
  unknown"), together with the counters that explain why.
- **Unknown is never zero.** A host that used nothing shows `0`; a host
  whose cost could not be determined shows `—`; a host that reported
  nothing shows "not reported". A fleet figure summed from only some
  hosts is partial by construction.

The full contract, the coverage rules, the failure modes and the measured
cost of the read are in [`docs/token-cost.md`](docs/token-cost.md).

---

## Authentication and restricted access

Two credentials, with different jobs:

| Credential | Held by | Purpose |
|---|---|---|
| `MC_ADMIN_KEY` | API service, collector service, dashboard **server** only | Ingest and read the snapshot API |
| `MC_OWNER_TOKEN` | Dashboard service only | Proving to the dashboard that the caller is the owner |

**The admin key never reaches the browser.** The dashboard's proxy attaches
it server-side, on the way to the API.

**Owner sign-in.** The owner presents `MC_OWNER_TOKEN` once at the login
form. The server exchanges it for a signed, short-lived session cookie
(`mc_owner_session`, 8 h TTL, HMAC-SHA256 over version + expiry + nonce,
`HttpOnly`, `SameSite=Strict`, `Secure` in production). The raw token is
never stored in a cookie, never committed and never exposed as a
`NEXT_PUBLIC_*` value.

Two-stage gating, on purpose: the Edge middleware checks only whether a
session cookie is *present* — it cannot see runtime-injected server
environment, and baking a secret into a bundle is exactly what this
avoids. The authoritative signature and expiry check runs in the Node
runtime against `MC_OWNER_TOKEN`.

**The proxy is GET-only with an exact path allowlist**
([`apps/dashboard/src/app/api/v1/agents/[...path]/route.ts`](<apps/dashboard/src/app/api/v1/agents/[...path]/route.ts>)):

- no mutation verbs — the module exports no other method, so mutations are
  answered 405 by the router itself;
- no admin, register or ingest paths;
- no traversal: a segment must be a plain identifier — never `.`, never
  `..`, never a percent sign, never a separator;
- the resolved path is rebuilt from scratch, so the upstream URL can never
  escape the API prefix;
- only a `limit` query parameter is forwarded, and only with a numeric
  value.

**SSE is proxied the same way.** A browser `EventSource` cannot set an
`Authorization` header, and the old `?token=` workaround leaked the admin
key into URLs — browser history, nginx access logs, referrers. The browser
now opens a same-origin stream and the server attaches the key.

**The API base must be loopback.** `normaliseApiBase()` rejects any
`MC_API_URL` that is not an `http` URL on `127.0.0.1` or `::1`, or that
carries a username, password, query or fragment, or a path other than
`/v1/agents`.

**Network restriction.** All three services run with `IPAddressDeny=any`
and `IPAddressAllow=localhost`. The collector additionally needs egress to
the four agent hosts, so it carries a generated drop-in that adds exactly
those four verified `/32` tailnet addresses and nothing else. The drop-in
must be validated for real systemd enforcement before production.

---

## Production: build, deploy, service boundaries

The authoritative deployment contract is
[`ops/v2/README.md`](ops/v2/README.md). This section is the short version.

### Service boundaries

All three units live in [`ops/v2/`](ops/v2/):

| File | Purpose |
|---|---|
| `menuboard-mc-v2-collector.service` | The bounded pull collector |
| `menuboard-mc-v2-api.service` | The private snapshot API |
| `menuboard-mc-v2-web.service` | The owner-authenticated dashboard |
| `run-collector.sh`, `run-api.sh`, `run-web.sh` | Exec wrappers that read credentials and exec the runtime |
| `init-db.sh` | One-shot creation of a fresh SQLite database |

Each unit is hardened the same way: `DynamicUser=yes`, `UMask=0077`,
`NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`,
`PrivateTmp=yes`, `ProtectKernelTunables`, `ProtectKernelModules`,
`ProtectControlGroups`, `RestrictSUIDSGID`, a restricted
`RestrictAddressFamilies`, and a `MemoryMax`/`CPUQuota` ceiling.

The working directory is an immutable, root-owned `/opt/menuboard-mc-v2`
tree. **No writable bot source is executed by these services.**

### Credentials

| Path | Mode | Contents |
|---|---|---|
| `/etc/menuboard-mc-v2/credentials/` | `0700`, root-owned | Directory |
| `/etc/menuboard-mc-v2/credentials/collector-config` | `0400`, root-owned | The four-host collector config (ids, addresses, pinned fingerprints, credential ids — no secrets) |
| `/etc/menuboard-mc-v2/credentials/api-key` | `0400`, root-owned | The API admin key |
| `/etc/menuboard-mc-v2/credentials/owner-token` | `0400`, root-owned | The dashboard owner token |
| `/etc/menuboard-mc-v2/credentials/ssh-<agent>` | `0400`, root-owned | One SSH credential per agent host |
| `/etc/menuboard-mc-v2/ssh_known_hosts` | `0644`, root-owned | Exactly the four verified ed25519 host keys |
| `/etc/menuboard-mc-v2/ssh_askpass.sh` | `0755`, root-owned | The askpass helper |

Credentials are loaded with systemd's `LoadCredential=`, so the values
exist only in a protected per-service directory. **Only the collector
receives the four SSH credentials.** The API and dashboard services receive
the API key; the dashboard additionally receives the owner token. The
collector refuses to start if its credential mount is not the exact
root-owned path with the exact expected mode.

Never commit any of these files. The database, the real credentials, the
host configuration and the build output are deployment-only state and do
not belong in Git.

### Build

Use a **verified release binary** at `runtime/node` (Node 24.24.0 or a
later patched 24.x), and build **separately** from any legacy bot or
website checkout — the V2 tree must not share writable source with a
running bot. When producing the dashboard's standalone build, copy the
Next.js `static` and `public` directories into the standalone app path.

### Deploy order

1. Start the **private** services first.
2. Check they are ready.
3. Confirm exactly four snapshots arrive, and confirm credential isolation
   from the normal bot account.
4. Confirm the API and the health endpoint are private.
5. **No route changes yet.** First pass the loopback owner sign-in, the
   wrong-token and forged-cookie checks, the GET-only proxy check and the
   SSE check.
6. Only then change nginx: back up the exact existing vhost, change **only**
   the `/agents` upstream to the dashboard port, run `nginx -t`, reload, and
   re-check the other site routes.
7. The legacy public `/v1/agents` route must **not** expose V2. The V2 API
   is on a different port and the legacy backend stays masked.

### Database

Bootstrap a **new** SQLite database only. Never run `prisma db push`
against an existing production database — `init-db.sh` creates the file
once and refuses to touch an existing one.

---

## Rollback

Every step is independent and reversible, and nothing here requires a
rebuild. Roll back in reverse order of deployment.

1. **Stop the collector.** This halts telemetry immediately. The API and
   the dashboard keep serving whatever was last collected.
2. **Restore the previous nginx configuration** from the exact backup taken
   before the change, run `nginx -t`, then reload. This restores the
   previous routing for the `/agents` prefix.
3. **Stop the API and dashboard services.** The `/agents` page will 502
   until they are started again. No other site is affected — they are
   separate vhosts.
4. **Roll back the code** by checking out the previous good commit in the
   V2 tree, reinstalling runtime dependencies, rebuilding the API and the
   dashboard, and restarting the two V2 services.

Rules that matter:

- **Do not restart or alter any bot.** A Mission Control rollback touches
  the three V2 services and nginx. Nothing else.
- **Keep the V2 private data for diagnosis** unless you have a specific
  reason to discard it.
- **Never send the owner token into shared output**, a ticket, or a chat.
- Rotating the admin key or the owner token is a separate, explicit step —
  it is not part of a rollback.

The legacy V1 rollback procedure — for the push architecture that is no
longer deployed — is kept for historical reference in
[`docs/rollback.md`](docs/rollback.md).

---

## Tests

```bash
npm install          # once, at the root
npm test             # Vitest, in every workspace
npm run lint         # ESLint, in every workspace
npm run build        # compiles the API, the dashboard and the plugin
npx tsc --noEmit -p packages/collector/tsconfig.json   # type-check one workspace
```

| Area | Where |
|---|---|
| Allowlist projection | `packages/collector/test/allowlist.test.ts` |
| Poll scheduler (cadence, no-overlap, backoff, health) | `packages/collector/test/collector.test.ts` |
| SSH transport (address pinning, fingerprint pinning, fixed argv) | `packages/collector/test/ssh-source.test.ts` |
| Remote source (tailnet enforcement, GET-only, size cap) | `packages/collector/test/remote-source.test.ts` |
| Cron SQLite source | `packages/collector/test/cron-sqlite.test.ts` |
| Local probe | `packages/collector/test/local-source.test.ts` |
| Gateway probe | `packages/collector/test/gateway-probe.test.ts` |
| Log summaries and tail | `packages/collector/test/log-summary.test.ts`, `log-tail.test.ts` |
| Usage read (envelope, helper against a real fixture) | `packages/collector/test/usage-sqlite.test.ts` |
| Local/remote helper SQL parity | `packages/collector/test/usage-helper-sync.test.ts` |
| Snapshot schema (new and legacy shapes) | `apps/api/src/snapshot-schema.test.ts` |
| API routes | `apps/api/src/server.test.ts` |
| Dashboard formatting and live-state derivation | `apps/dashboard/tests/*.test.ts` |
| Kanban board (status mapping and the evidence rules behind it, run identity, observed-only transitions) | `apps/dashboard/tests/kanban.test.ts` |
| Kanban lane capacity (true lane count, the render cap, client-only expansion) | `apps/dashboard/tests/kanban-board-volume.spec.ts` |
| Kanban responsive layout (full-width board, equal lanes, deliberate board-only scroll on a phone) | `apps/dashboard/tests/kanban-responsive.spec.ts` |
| Section navigation (links, sticky bar, active section, collapsed sections, keyboard, no sideways scroll, board keeps full width) | `apps/dashboard/tests/section-nav.spec.ts` |
| Dashboard rendering (Playwright) | `apps/dashboard/tests/*.spec.ts` |

CI (`.github/workflows/ci.yml`) runs on every push and pull request to
`main`: install, Prisma generate, type-check, lint, unit tests, and builds
of the API, the dashboard and the plugin, on Node 24.x. The Playwright
suite runs on every push, and on pull requests that carry the
`run-playwright` label.

---

## Repository layout

```
openclaw-mission-control/
├── apps/
│   ├── api/                # Fastify + Prisma + SQLite: snapshot store, read API, SSE
│   ├── collector/          # Collector runner: config, health server, snapshot push
│   └── dashboard/          # Next.js 14 App Router: owner-authenticated UI
├── packages/
│   ├── collector/          # V2 collector library: transports, sources, allowlist
│   ├── shared/             # Shared types + sanitiser (the privacy spine)
│   ├── plugin/             # LEGACY V1 OpenClaw native plugin — not installed
│   └── eslint-config/      # Shared ESLint config
├── ops/
│   ├── v2/                 # Current: the three V2 units, exec wrappers, db bootstrap
│   ├── systemd/            # LEGACY V1 unit templates
│   └── nginx/              # nginx vhost snippets (legacy V1 shapes)
├── docs/
│   ├── baseline.md         # Measured cost of the collector poll
│   ├── live-kanban.md      # The Kanban board: status mapping, runs, transitions
│   ├── token-cost.md       # Token and cost contract, coverage and failure modes
│   ├── install.md          # LEGACY V1 plugin install guide
│   └── rollback.md         # LEGACY V1 push-deployment rollback
├── .github/workflows/ci.yml
├── package.json            # npm workspaces root
├── tsconfig.base.json
├── SPEC.md                 # The original spec (kept for reference)
├── README.md               # ← you are here
└── LICENSE                 # MIT
```

---

## Legacy V1 (deprecated, not installed)

V1 was a **push** architecture: an OpenClaw native plugin
(`packages/plugin`) was installed on every agent, sanitised its hook
events and POSTed them to a public `/v1/agents` API, where agents
self-registered and minted their own keys.

**V1 is deprecated and is not installed on any agent host.** V2 does not
install plugins or skills, and does not change OpenClaw services, jobs,
configuration, prompts or sessions on any monitored host. If you are
following an old guide that says to run
`openclaw plugins install …openclaw-mission-control`, stop — that path is
no longer how the dashboard gets its data.

The V1 code and its documentation are kept in the repository for
historical reference:

| Artefact | What it was |
|---|---|
| [`packages/plugin/`](packages/plugin/) | The V1 OpenClaw native plugin |
| [`packages/plugin/docs/hook-mapping.md`](packages/plugin/docs/hook-mapping.md) | How V1 mapped OpenClaw hooks to spec events |
| [`packages/plugin/docs/decisions.md`](packages/plugin/docs/decisions.md) | The V1 decisions log, including the hook limitations V1 worked around and the V1-era roadmap |
| [`docs/install.md`](docs/install.md) | The V1 plugin install guide |
| [`docs/rollback.md`](docs/rollback.md) | The V1 push-deployment rollback |
| [`ops/systemd/`](ops/systemd/) | The V1 unit templates |
| [`SPEC.md`](SPEC.md) | The original product spec |

---

## Not yet implemented

The following are **not** part of this release and are not documented
anywhere as if they were:

- **Commands back to bots.** There is no write path from the dashboard to
  any agent. The collector and the API are read-only towards the fleet by
  design.
- **Multi-process SSE.** The live feed is served by an in-process broker,
  so running more than one API instance would need a shared pub/sub backend.
- **Per-agent retention overrides.** Retention is one fleet-wide window
  (`MC_RETENTION_DAYS`); there is no per-host knob yet.

---

## License

MIT. See [LICENSE](./LICENSE).

## Contributing

- `npm install` once at the root.
- Tests: `npm test`. Lint: `npm run lint`. Build: `npm run build`.
- Conventional commits. PRs land via squash.
### Optional physical Eilik status feed
The collector can project its already collected in-memory snapshots into a fixed four-bot, sanitized read-only feed. Off by default; when explicitly enabled, only a literal private Quinn tailnet address and exact Nova socket peer are allowed. GET /eilik-status on the separate private listener (8795); no public nginx route, owner token, raw job identifiers, logs or credentials. Initial baseline is quiet, only a new meaningful observed failure/recovery generates an opaque event. Unknown or stale data does not prove a bot is down. No added host polling, model calls, or publication claims.

### Login appearance and pixel office (dashboard-only)

Each successful owner login now changes both the dashboard palette (Midnight, Slate, Forest, Plum, Ember) and the room (Classic, Atrium, Workshop) without immediately repeating the browser's last choice. The server issues a separate random cosmetic login marker only after valid authentication; the signed HttpOnly owner session and token remain unchanged and never reach JavaScript. Browser storage consumes that marker once. Reload, navigation, failed login, a copied query string, and SSE events do not re-roll visual preferences. Explicit Grid/Office and room choices remain browser-local.

The two new rooms and four role-specific pixel characters are original local vector artwork; Classic retains the private generated backdrop and existing fallback. Jarvis uses a calculator and glasses, Nova an operations hardhat/tablet, Quinn a reporter headset and microphone, Rod an orange cap/camera. The original fixed slot map, activity-derived movement, accessible detail links and reduced-motion behavior remain unchanged. Appearance is entirely client-side and adds no collector polls, model calls, bot skills or writes. Palette text contrast is regression-tested against the dashboard card surface.
