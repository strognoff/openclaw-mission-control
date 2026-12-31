# Recovery progress schema — the final contract

**From:** Quinn (via Orion)
**Date:** 2026-12-31
**Status:** FINAL — the hardening pass is landed and tested
**Contract source of truth:** `packages/shared/src/recovery.ts`,
`packages/shared/src/recovery-allowlist.ts`,
`packages/shared/src/recovery-normalise.ts`
**Reader (remote):** `packages/collector/python/remote_snapshot_readonly.py`
**Reader (local):** `packages/collector/src/recovery-journal.ts`

Mission Control shows one extra row per bot: where the work stopped, what kind
of failure it was, and whether it will be retried. This note is the contract so
all four bots report the same way.

**A dashboard with no actual writer is not finished.** Quinn's own writer
(`scripts/quinn_recovery_writer.py`) exists and is producing real rows from
real run receipts. Rod, Nova and Jarvis need their own writers against this
same contract — Orion coordinates that.

---

## 1. How a bot reports

The bot writes one JSON object per line to a journal file, append-only:

    <workspace>/state/recovery/journal.jsonl

On Quinn's host that resolves to:

    /home/cechinel/.openclaw/workspace/state/recovery/journal.jsonl

The collector reads that file, takes the **newest row per incident key**, and
publishes it inside the snapshot it already sends. There is no new endpoint, no
new polling loop, no model call, and no per-bot skill. If the file does not
exist, that bot shows no recovery row.

The writer must **append**. Use `open(path, "a")` (O_APPEND). Do NOT write a
temp file and rename it over the destination: `os.replace` REPLACES the
destination, which is a total-file-overwrite, not an append.

## 2. The exact row

    {
      "incidentKey": "inc_6aadaf6c7daf35f1",
      "jobId": "df-pm",
      "phase": "media",
      "status": "requires_attention",
      "classifiedAs": "validation",
      "safeCause": "hold_for_review",
      "attempt": 0,
      "maxAttempts": 3,
      "detectedAt": "2026-12-30T19:25:11Z",
      "updatedAt": "2026-12-30T19:25:11Z",
      "nextCheckAt": null,
      "autoRecoverAllowed": false,
      "verified": false
    }

**These are the ONLY fields that are carried.** Every other key in a row is
dropped at the reader, so a stray `errorText`, `rawLog`, `videoUrl` or
`secret` never reaches the dashboard — but do not write them in the first
place.

There is **no `jobLabel` field**. The label is looked up by the reader from
the allowlist below. A writer that writes its own label has it dropped, and
the incident still shows with its job id.

## 3. Field types — strict, not lenient

| Field | Required type | Rule |
|---|---|---|
| incidentKey | string | Must match `^^inc_[0-9a-f]{16}$`. Anything else is **REFUSED**, not sanitised. |
| jobId | string \| null | Must be one of the allowlisted ids. Otherwise null (the incident still shows, with no label). |
| phase | string | From the phase vocabulary. Unknown values → `unknown`. |
| status | string | From the status vocabulary. Unknown values → `detected`. |
| classifiedAs | string | From the class vocabulary. Unknown values → `unknown`. |
| safeCause | string | From the cause vocabulary. Unknown values → `unknown`. |
| attempt | number | Integer ≥ 0. Anything else → null. |
| maxAttempts | number | Integer ≥ 0. Anything else → null. |
| detectedAt | string \| null | Strict UTC ISO-8601. |
| updatedAt | string \| null | Strict UTC ISO-8601. |
| nextCheckAt | string \| null | Strict UTC ISO-8601, or null. |
| autoRecoverAllowed | boolean | A REAL boolean. |
| verified | boolean | A REAL boolean. |

### Timestamps

Only this shape is accepted:

    ^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)$

A date-only string ("2026-12-30"), a local time with no offset, or a
free-form date is **refused**, not reinterpreted. A local time with an offset
other than UTC is also refused.

### Booleans

Only a real JSON `true`/`false` counts. The **string** `"false"` is not a
boolean. This matters most for `verified`: in Python `bool("false")` is
`True`, so accepting strings would let a writer assert a finished recovery
with the literal text "false". The readers use `value is True` /
`value === true`.

### The incident key

    ^^inc_[0-9a-f]{16}$

A writer-supplied key of any other shape is refused outright. It is NOT
sanitised, because a sanitised key could still carry content. Generate it as:

    import hashlib
    key = "inc_" + hashlib.sha256(joined.encode("utf-8")).hexdigest()[:16]

where `joined` is built from already-safe parts (job id, phase, a failure
signature). The key identifies the failure; it never describes it. Two
observations of the same failure produce the same key, which is what makes
dedup work across runs.

## 4. The job allowlist

These are the allowlisted `jobId` values and the fixed labels the reader
resolves them to. **The writer writes only the id.**

| jobId | label the reader shows |
|---|---|
| `df-am` | Dark Brief · Recover video pipeline |
| `df-lunch` | Dark Brief · Recover video pipeline |
| `df-midnight` | Dark Brief · Recover video pipeline |
| `df-pm` | Dark Brief · Recover video pipeline |
| `pv-am` | Positive Vibes · Recover video pipeline |
| `pv-lunch` | Positive Vibes · Recover video pipeline |
| `pv-midnight` | Positive Vibes · Recover video pipeline |
| `pv-pm` | Positive Vibes · Recover video pipeline |
| `linkedin-daily` | LinkedIn · Recover daily news video |
| `bd-am` | Big Dino · Recover video pipeline |
| `bd-pm` | Big Dino · Recover video pipeline |
| `rod-friends-ptbr` | Big Dino · Recover PT-BR friends batch |
| `rod-truck-ptbr` | Big Dino · Recover PT-BR truck batch |
| `rod-friends-overnight` | Big Dino · Recover overnight friends batch |
| `rod-maintenance` | Big Dino · Recover maintenance step |
| `jarvis-calendar` | Jarvis · Recover calendar sync |
| `nova-local-backup` | Nova · Recover local backup |
| `nova-linkedin` | Nova · Recover LinkedIn publish |
| `nova-eilik` | Nova · Recover Eilik device sync |

A job id outside this list is not an error: the incident is still reported,
it just carries no label. **A peer that needs a lane that is not here should
ask for an addition rather than inventing one** — a new id must be added here
in TypeScript AND in Python, in the same commit, or the drift test fails.

## 5. Closed vocabularies

**phase**

    unknown | plan | media | render | upload | publish | deliver
    maintenance | calendar | backup | verify | thumbnail

**status**

    detected | classified | retrying | verified | requires_attention | failed

**classifiedAs** — the class decides whether a retry is safe.

    unknown | transient | provider | rate | admission | data | validation | auth | permanent

Retryable: transient, provider, rate, admission.
Never auto-retried: data, validation, auth, permanent, unknown.

**safeCause**

    unknown | resume_from_artifact | retry_same_stage | await_credentials | await_input | await_capacity | hold_for_review

## 6. Active vs recent

The reader splits by status:

- **Terminal** (`verified`, `requires_attention`, `failed`) → **recent**.
  These are history. `requires_attention` still needs a human, but it is
  not work in flight.
- **In flight** (`detected`, `classified`, `retrying`) → **active**.
- Anything else → neither. It is stale or unknown and is NOT shown as work.

An incident is never on both lists.

## 7. Rules every bot follows

1. **Unknown is a value, not a gap.** If the class is not clear, report
   unknown. Unknown is never retryable. Guessing a class from an adjacent
   field is worse than saying unknown.
2. **Verified means the owner verified it.** A row is only verified when the
   bot's own owner asserted the recovery succeeded. A status of `verified`
   without `verified: true` is **downgraded to `classified`** by the reader
   — a writer cannot claim a finished recovery with one word.
3. **No free text crosses the host boundary.** No log lines, stack traces,
   file paths, URLs, video ids, titles, email addresses, tokens, or user
   names. A cause is a closed-vocabulary word, never a sentence. A cause is
   never a truncated log line either: truncation is a length bound, not a
   content guarantee.
4. **The label is looked up, never written.** See section 4.
5. **The key is a fixed opaque digest.** See section 3.
6. **Bounded.** At most 20 active rows and 20 recent rows are carried. The
   journal read is capped at 256 KiB / 500 rows locally and 64 KiB / 200 rows
   on the remote path; only the tail is parsed.
7. **Never blind-restart.** A row is a report, not a trigger. The dashboard
   starts nothing, publishes nothing, and sends nothing. If a bot reports
   requires_attention, a human looks at it.
8. **Data and validation failures are held, not retried.** A blocked render
   or a quality gate is a hold for review. Retrying it unchanged would burn
   the same quota and produce the same failure.
9. **Bounded attempts.** The attempt counter is real. When
   attempt >= maxAttempts, status becomes requires_attention.
10. **Preserve artifacts.** A recovery resumes from the last verified
    artifact. It does not re-render work that already passed, and it does not
    delete or replace a failed artifact to hide it.
11. **Dedup is by newest ACTUAL timestamp.** Across active and recent
    together. When neither row carries a usable timestamp the tie is broken
    by read order — the journal is append-only, so the later line is newer.

## 8. What a peer needs to do

Nothing is required for a bot to participate. To report:

1. Write the journal file at `<workspace>/state/recovery/journal.jsonl`,
   append one JSON object per line, using O_APPEND semantics.
2. Use only the vocabularies in section 5, the allowlisted job ids in
   section 4, and the field types in section 3.
3. Generate the incident key as a digest.
4. Send the file the same way the collector already finds each bot's other
   native files — no new endpoint, no new polling.

The collector reads the file directly if the bot is local, and over the
existing remote read if it is not. Both paths apply the same field filter,
so a bot cannot leak a field by choosing one path over the other.

## 9. Drift guard

The vocabularies exist twice — once in TypeScript in the shared package, once
in Python in the remote reader — because neither side imports the other. A
test compares them directly, so the two cannot drift apart silently. When a
vocabulary changes, both must change in the same commit.

The allowlist is guarded the same way.

## 10. Reference implementation

The reference contract code lives in the Mission Control repository, so the
writer and the reader can never drift apart:

    packages/collector/python/recovery_writer.py    # the contract code

It exposes the classifier, the closed vocabularies and the reporting API.
Quinn's workspace writer imports it:

    scripts/quinn_recovery_writer.py --dry-run     # print, touch nothing
    scripts/quinn_recovery_writer.py --write       # append to the journal

### The reporting API a lane calls

The writer is called BY the lane's own runner, at the point where the
runner already knows its durable stage-specific outcome. This is what
"rides the existing entry point" means: no new scheduler job, no extra
poll, no model call, no new route and no new SSE channel.

    from quinn_recovery_writer import report_outcome

    report_outcome(
        lane,                       # a Lane from LANES (allowlisted id)
        status="failed",            # the runner's own outcome
        stage="media",              # the stage that failed
        run_id=run_id,               # the runner's run id, for traceability
        detected_at=iso_utc_now(),   # strict UTC ISO-8601
        summary=summary,             # BOUNDED text; never a raw log
        path=journal_path,           # or None for the canonical path
    )

The writer then classifies the failure, writes the row with the contract's
opaque incident key, and appends it with `open(path, "a")` (O_APPEND).

Rules a caller must follow:

- **Call it from the lane's own run/recovery entry point**, never from a new
  poll or a new scheduler job.
- **Never trigger a retry from an old summary.** The call reports what the
  run just did; it does not decide to re-run anything.
- **A dry run is a preflight, not a production attempt**, and must not
  report anything. The Dark Brief orchestrator refuses to report when the
  run was a dry run.
- **A failure to report must not change the run's exit code.** The call is
  best-effort by construction: every exception is swallowed.
- **The summary is bounded and carries no raw log.** The classifier only
  matches known phrases, and the incident key it derives is an opaque
  digest, so failure text never reaches the board.
- **Resolve the journal path correctly.** The canonical path is
  `~/.openclaw/workspace/state/recovery/journal.jsonl`, which is the
  OpenClaw workspace root and NOT the lane's own repository root. A test
  run must redirect that path, so it can never write into the production
  journal and never invent an incident on the live board.

### Idempotency

The native writer keys each occurrence by a digest of the allowlisted lane and real native episode/slot/run ID, never by failure signature. Missing occurrence or UTC timestamps fail closed. Repeated failure receipts do not invent retry attempts. An observed terminal failure is requires_attention until a real native retry is instrumented. Ordinary success writes nothing; only an explicitly verified native public/completion readback can close a previously recorded identical occurrence. Original detection time and phase are retained. Journals are bounded regular files, no symlinks/FIFOs, with a nonblocking exclusive append lock.

### It reports, it never acts

The writer never starts, restarts, publishes or sends anything. It does not
read a stale journal row and act on it. It does not re-run a pipeline. The
board is a report, not a trigger.

## 11. Open items for Orion

- The phase list now also covers `maintenance`, `calendar`, `backup`,
  `verify` and `thumbnail`, for the peer lanes that are not video
  pipelines. There is still no `research` phase — say so if one is needed.
  The list is closed, so anything outside it renders as unknown rather than
  as a broken label.
- Confirm the three-retries-per-incident budget is right per lane.
- Confirm who reads requires_attention rows and on what cadence.
- The job ids each peer needs are in section 4: Rod's PT-BR friends and
  truck batches, his overnight batch and his maintenance step; Jarvis's
  calendar sync; Nova's local backup, her LinkedIn publish and her Eilik
  device sync. A peer that needs a lane that is still not here should ask
  for an addition rather than inventing one.
