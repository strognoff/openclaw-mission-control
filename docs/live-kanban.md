# Live activity: the Kanban board

The live activity section has two readings of the same data:

| View | Question it answers |
| --- | --- |
| **Timeline** | *What changed?* — the original observed-difference stream, unchanged. |
| **Kanban** | *What is every bot's work doing right now?* — one card per job, on status swimlanes. |

Both read the same stored snapshot rows the dashboard already holds, through
the same `<LiveStreamProvider>` state. Switching between them costs **no**
extra request, **no** extra poll and **no** API change: the board is derived
in the browser from data that is already there.

The board is **read-only**. Cards are not draggable, nothing is written, and
no state is persisted about them.

## The lanes

| Lane | Label | Meaning |
| --- | --- | --- |
| `scheduled` | Scheduled | Enabled, and we know when it runs next — or that it is waiting. |
| `running` | Running | A run is in flight right now. |
| `completed` | Completed | The last observed run succeeded. |
| `failed` | Blocked | The last observed run failed. |
| `unknown` | Stale / Unknown | No status the stored evidence supports. |

The order follows the life of a job. The fifth lane is the important one:
when the evidence does not support a claim, the card says so explicitly
instead of being parked in a lane that would imply something we do not
know.

## Lane capacity — the count is the truth

A lane's count is the number of jobs the lane really holds, **never** the
number of cards that happened to be rendered. The board renders up to
**100 cards per lane** by default, which is enough for a whole fleet. A
lane with more than that says so explicitly — "showing 100 of 143" — rather
than quietly dropping the rest, and offers a **show all** button that
reveals the rest of the lane.

The expansion is **client-only**: it re-uses the cards the board already
holds in memory, so it costs no request, no poll and no API call. Even
expanded, a lane stays bounded (500 cards), and a lane that exceeds even
that keeps the same "showing N of M" note, so the number on the board is
never a claim the board cannot back.

Each lane keeps its own bounded scroll height, so a lane holding a hundred
cards scrolls inside itself instead of stretching the page.

## Status mapping

A status is claimed only when the stored evidence supports it. The rules are
applied in this order, first match wins:

| Order | Condition | Status |
| --- | --- | --- |
| 1 | the owning observation is not fresh (stale or unavailable) | `unknown` |
| 2 | the stored job record says a run is in flight (`running: true`) | `running` |
| 3 | the stored last-run status is a recognised failure, **or** the collector stored an unclassifiable failure label | `failed` |
| 4 | the stored last-run status is a recognised success **and** the collector recorded a valid completion time | `completed` |
| 5 | the job is enabled **and** a next-run time is known **or** the status says it is queued/pending | `scheduled` |
| 6 | none of the above | `unknown` |

### The native status vocabulary

The collector stores the scheduler's own runtime status verbatim, so the
board understands exactly these labels:

| Label | Means |
| --- | --- |
| `ok`, `success`, `succeeded` | the run succeeded |
| `error`, `failed`, `failure`, `timeout`, `aborted` | the run failed |
| `skipped`, `cancelled`, `canceled`, `missed`, `deferred` | the run did not happen — neither a success nor a failure |
| `queued`, `pending` | the job is waiting to run |
| `unknown`, `none` | no outcome was recorded |

### Two rules that are easy to get wrong

**A completion time is not proof of success.** `lastRunAt` records *when*
the last run happened, not *how* it went: the same field carries the time
of a run that was skipped or cancelled, and it is present on a record whose
status the collector could not determine. Completed therefore needs **both**
a recognised success status and a valid completion time. A record with a
null status, an unknown status, or a skipped/cancelled status is never shown
as completed, however recent its `lastRunAt` is.

**Enabled is not proof of a schedule.** `enabled` says only that the
scheduler has not retired the job. Scheduled therefore needs a **concrete
next-run time** or an **explicit queued/pending status**. An enabled job
with neither is reported as unknown — we know it is not retired, and that is
all we know.

Three consequences worth stating plainly:

- **A run in flight outranks the previous run's failure label.** The label
  describes the last *completed* run, not the one currently in progress.
- **A skipped or cancelled run is neither.** It is never Completed and
  never Blocked; with a known next run it is Scheduled, and the card says
  the last run was skipped.
- **A failure label overrides a contradictory success status.** The board
  fails closed.

A job whose last run *failed* stays on the board even if it has since been
disabled, so a blocked job cannot vanish. A job that was disabled with
nothing to report — including one whose last run was merely skipped — is
left off the board and counted in the footer ("N retired jobs not shown").

## Completion times are attributed, never borrowed

`completedAt` is the time the run this card refers to finished. It is set
only when the collector's own recorded completion can be attributed to that
run:

- the run was observed in flight, and the recorded completion time then
  **advanced past** the time observed while it was in flight — that is the
  proof that the new time belongs to this run;
- or the run was already finished when the board first saw it, in which
  case its own recorded completion time is used.

When neither holds — the collector recorded no completion time, or the
recorded time still belongs to the previous run — `completedAt` is `null`.
The snapshot time is **never** substituted for it: the moment an observation
was taken is not the moment a run ended, and presenting one as the other
would invent a fact. The card says "completion time not recorded" instead,
and the transition history records only what was actually observed.

## Stale and unavailable are explicit

Freshness uses the collector's own verdict, and it matches the rule the
agent cards, the office scene and the detail view already use
(`STALE_AFTER_MS` in `src/lib/live-state.ts`), so the board can never
disagree with the rest of the dashboard about whether a host is stale.

- **Stale** — the newest observation is older than the staleness budget. The
  card moves to *Stale / Unknown* and says how old the observation is.
- **Unavailable** — the host was recorded as unreachable, or there is no
  observation at all. The card moves to *Stale / Unknown* and says the data
  is unavailable.
- **Never observed** — a host with no observation owns no cards, and the
  board says so by name rather than silently omitting it.

Historical observations are judged by the collector's verdict at the time
they were taken (an observation taken ten minutes ago was fresh when it was
taken); only the *newest* observation can go stale with the passing of
time.

## Cards, runs and duplicates

| Identity | Form | What it is for |
| --- | --- | --- |
| Card id | `agentId|jobId` | Stable for the life of the job on that agent. React keys on it, so a card that moves from *Scheduled* to *Running* is the same element moving, not a new one appearing. |
| Run id | `agentId|jobId|<marker>` | Stable for one specific run. |

The run marker is assigned once, when the run is first observed, and is
kept for the life of the run — including after it finishes, so a run keeps
one identity from its first sighting to its last:

| Marker | When |
| --- | --- |
| `run:<time>` | the collector's own record of when the in-flight run started. The collector writes `collectedAt` and measures `activeDurationMs` from the same clock instant, so the difference between them is exactly the run's start — stable across refreshes **and** across the bounded sliding window. |
| `prev:<time>` | the fallback when the run's start cannot be derived (the collector stored no elapsed time): the completion time of the **previous** run, which the collector keeps unchanged for the whole duration of the current one. |
| `done:<time>` | a run that was already finished when the board first saw it |
| `none` | the job has never run |

The prefixes keep the cases apart, so two different runs of the same job can
never share an id. Because `run:` is derived from the collector's own
record rather than from our observation history, dropping older
observations out of the bounded window cannot change which run a card
refers to.

**Duplicates are collapsed, not shown twice.** A job that appears twice in
one observation is one job and gets one card. A run that is observed in
several consecutive observations stays one card with one run id. The
transition history is deduplicated the same way, and transition ids are
deterministic (`agentId|collectedAt|jobId|from>to`), so the same pair of
observations always yields the same id.

## Transitions are observed, never invented

A transition exists **only** where two consecutive real observations of the
same job disagree about its status:

- the job has to be present in both observations;
- the derived status has to actually differ;
- the transition is stamped with the observation that carried the change.

Two identical observations produce nothing. A job that only appears in the
newest observation produces nothing — there is no "before" to compare with,
so there is no observed change.

The history is bounded (24 transitions by default) and listed newest first.

## Colours

Each bot gets **one** colour, derived from a hash of its agent id, and uses
it everywhere it appears: the legend swatch, the card's left border and the
card's agent chip. The mapping is a pure hash — nothing is persisted,
nothing is random — so a bot keeps its colour across reloads, across views
and across browsers.

The palette is the one the live activity timeline has always used, moved
into `src/lib/agent-colors.ts` so the two views cannot drift apart. The
timeline's appearance is unchanged.

Every colour is paired with a text label, so the board is never colour-only.

## Accessibility and mobile

- The toggle is a real `tablist`: each view is a tab with `aria-selected`,
  the panel is a `tabpanel` labelled by the active tab, and **arrow keys**
  (plus Home/End) move between the tabs. Only the active tab is in the tab
  order, which is the expected behaviour.
- The chosen view is remembered in `localStorage` under
  `mc:live-activity-view`. The server always renders the Timeline, so the
  first paint never depends on stored state.
- The board is a horizontally scrollable region with `role="region"`, an
  `aria-label` and a tab stop, so it can be reached and scrolled from the
  keyboard alone. On a phone the lanes stay readable and the board scrolls
  sideways rather than squashing.
- Each lane is a labelled region, and each card states its status as text
  alongside the colour.

## Where the code lives

| File | Role |
| --- | --- |
| `src/lib/kanban.ts` | The derivation: status mapping, run identities, transitions, board assembly. Pure — no I/O. |
| `src/lib/agent-colors.ts` | The shared per-agent colour identity. |
| `src/components/LiveKanbanBoard.tsx` | The board itself: legend, lanes, cards, transition history. |
| `src/components/LiveActivityPanel.tsx` | The Timeline/Kanban toggle and the panel that hosts both views. |
| `src/components/OverviewClient.tsx` | Renders `LiveActivityPanel` where the live activity section used to be. |

## Tests

```
npm run test --workspace apps/dashboard          # unit tests (vitest)
npm run test:activity --workspace apps/dashboard  # browser tests (playwright)
```

- `tests/kanban.test.ts` — the status mapping, the stale and unavailable
  rules, card and run identity, duplicate collapsing, observed-only
  transitions, and the bounded output.
- `tests/kanban-board.spec.ts` — the toggle and its keyboard operation,
  the lanes, the explicit stale and never-observed cases, colour
  consistency, the read-only guarantee, the phone layout and the sideways
  scroll, and that the timeline and the token/cost panel still work.
- `tests/kanban-board-volume.spec.ts` — a fleet-sized board: every
  completed job rendered, the lane count truthful, a capped lane saying how
  much of it is shown, the rest of it revealed without a single extra
  request, and the lane still scrolling inside its own bounded height. It
  runs against a second harness (a second dashboard and fixture API) serving
  a deliberately bulky fixture, so the default fixture and every test that
  uses it are untouched.

The browser suite runs against the built dashboard under the `/agents` base
path, backed by the fixture API. No real credential, host or fleet is
involved.

### Evidence regressions

The status rules above are locked down by dedicated regressions, each of
which fails against a board that claims more than the evidence supports:

| Regression | What it pins down |
| --- | --- |
| a null status with a `lastRunAt` | a completion time alone never yields Completed |
| an enabled job with no `nextRunAt` | "enabled" alone never yields Scheduled |
| a skipped or cancelled run | never Completed, never Blocked |
| an active job whose record lost its evidence | unknown, and `completedAt` stays `null` |
| an explicit `ok` / `error` status | the two outcomes the collector really records |
| a run that stops with no recorded completion | `completedAt` is `null`, not the snapshot time |
| older observations leaving the sliding window | the run id does not change |

### Lane capacity regressions

The capacity rules above are locked down by their own regressions, each of
which fails against a board that quietly hides work or miscounts it:

| Regression | What it pins down |
| --- | --- |
| a lane with 61 completed jobs | all 61 are rendered, and the lane's count reads 61 |
| a lane over the cap | the count stays the true total while the render is capped, and the lane says it is capped |
| the same lane expanded | every card is revealed from the data already held — nothing is fetched, nothing is added to the board |
| a lane larger than the expanded cap | the expanded view stays finite, and the count still states the truth |
| every card in the board | it is counted in exactly one lane |
