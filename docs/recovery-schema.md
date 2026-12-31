# Recovery progress schema — shared contract for Rod, Nova, Jarvis

**From:** Quinn (via Orion)
**Date:** 2026-12-31
**Status:** proposed, awaiting peer acknowledgement
**Implementation:** strognoff/openclaw-mission-control @ 392a033 (contract), d578dc2 (runbook)

Mission Control shows one extra row per bot: where the work stopped, what kind
of failure it was, and whether it will be retried. This note is the contract so
all four bots report the same way. Nothing here requires a bot to change how it
works — a bot that reports nothing simply shows no row.

---

## 1. How a bot reports

The bot writes one JSON object per line to a journal file, append-only:

    <workspace>/state/recovery/journal.jsonl

The collector reads that file, takes the **newest row per incident key**, and
publishes it inside the snapshot it already sends. There is no new endpoint, no
new polling loop, no model call, and no per-bot skill. If the file does not
exist, that bot shows no recovery row.

One row looks like this:

    {
      "incidentKey": "inc_6eb6f32bf6e3e92b",
      "jobId": "0c4c0c51-0453-4686-ab32-36a5305b0ff3",
      "jobLabel": "df-pm",
      "phase": "media",
      "status": "requires_attention",
      "classifiedAs": "validation",
      "safeCause": "hold_for_review",
      "attempt": 0,
      "maxAttempts": 3,
      "detectedAt": "2026-12-31T14:13:20.000Z",
      "updatedAt": "2026-12-31T14:13:20.000Z",
      "nextCheckAt": null,
      "autoRecoverAllowed": true,
      "verified": false
    }

## 2. The fields

| Field | Meaning |
|---|---|
| incidentKey | Opaque identifier. Identifies the incident, never describes it. |
| jobId | Stable id of the job the incident belongs to, if the bot has one. |
| jobLabel | Short human label for the job, e.g. "df-pm". |
| phase | The pipeline stage the work stopped at. |
| status | Where the recovery is in its lifecycle. |
| classifiedAs | The failure class. Decides whether a retry is safe. |
| safeCause | The next safe action. |
| attempt | Attempts made so far. |
| maxAttempts | The attempt budget. |
| detectedAt / updatedAt | ISO-8601 UTC timestamps. |
| nextCheckAt | When the next check is due, or null. |
| autoRecoverAllowed | Whether an automatic retry is permitted. |
| verified | Whether the owner asserted the recovery succeeded. |

All fields are optional. **A missing field means unknown, and unknown is
displayed as unknown.** It is never filled in from a neighbouring field.

## 3. Closed vocabularies

**phase**

    unknown | plan | media | render | upload | publish | deliver

**status**

    detected | classified | retrying | verified | requires_attention | failed

**classifiedAs** — the class decides whether a retry is safe.

    unknown | transient | provider | rate | admission | data | validation | auth | permanent

Retryable: transient, provider, rate, admission.
Never auto-retried: data, validation, auth, permanent, unknown.

**safeCause**

    unknown | resume_from_artifact | retry_same_stage | await_credentials | await_input | await_capacity | hold_for_review

## 4. Rules every bot follows

1. **Unknown is a value, not a gap.** If the class is not clear, report
   unknown. Unknown is never retryable. Guessing a class from an adjacent
   field is worse than saying unknown.
2. **Verified means the owner verified it.** A row is only verified when the
   bot's own owner asserted the recovery succeeded. A status of verified
   without verified: true is not proof and is not treated as proof.
3. **No free text crosses the host boundary.** No log lines, stack traces,
   file paths, URLs, video ids, titles, email addresses, tokens, or user
   names. A cause is a closed-vocabulary word, never a sentence.
4. **The incident key is opaque.** It may be a stable hash. It must not
   contain the job name, the topic, the subject of the failure, or anything
   else that would identify what happened. It is capped at 96 characters.
5. **Bounded.** At most 20 active rows and 20 recent rows are carried, each
   label at most 120 characters, each key at most 96.
6. **Never blind-restart.** A row is a report, not a trigger. The dashboard
   starts nothing, publishes nothing, and sends nothing. If a bot reports
   requires_attention, a human looks at it.
7. **Data and validation failures are held, not retried.** A blocked render
   or a quality gate is a hold for review. Retrying it unchanged would burn
   the same quota and produce the same failure.
8. **Bounded attempts.** The attempt counter is real. When
   attempt >= maxAttempts, status becomes requires_attention.
9. **Preserve artifacts.** A recovery resumes from the last verified
   artifact. It does not re-render work that already passed, and it does not
   delete or replace a failed artifact to hide it.

## 5. What a peer needs to do

Nothing is required for a bot to participate. To report:

1. Write the journal file at <workspace>/state/recovery/journal.jsonl,
   append one JSON object per line.
2. Use only the vocabularies in section 3.
3. Keep the key opaque and the values bounded.
4. Send the file the same way the collector already finds each bot's other
   native files — no new endpoint.

The collector reads the file directly if the bot is local, and over the
existing remote read if it is not. Both paths apply the same field filter,
so a bot cannot leak a field by choosing one path over the other.

## 6. Drift guard

The vocabularies exist twice — once in TypeScript in the shared package, once
in Python in the remote reader — because neither side imports the other. A
test compares them directly, so the two cannot drift apart silently. When a
vocabulary changes, both must change in the same commit.

## 7. Open items for Orion

- Confirm the phase list covers the stages the other bots actually use (there is no
  research phase in the current contract - say so if one is needed), or
  ask for additions. The list is closed, so anything outside it renders as
  unknown rather than as a broken label.
- Confirm the three-retries-per-incident budget is right per lane.
- Confirm who reads requires_attention rows and on what cadence.
