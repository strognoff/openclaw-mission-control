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
| `queued` | Queued | Scheduled and waiting for its next run. |
| `running` | Running | A run is in flight right now. |
| `completed` | Completed | The last observed run succeeded. |
| `failed` | Blocked | The last observed run failed. |
| `unknown` | Stale / Unknown | No trustworthy evidence for this job. |

The order follows the life of a job. The fifth lane is the important one:
when the evidence does not support a claim, the card says so explicitly
instead of being parked in a lane that would imply something we do not
know.

## Status mapping

A status is claimed only when the stored evidence supports it. The rules are
applied in this order, first match wins:

| Order | Condition | Status |
| --- | --- | --- |
| 1 | the owning observation is not fresh (stale or unavailable) | `unknown` |
| 2 | the stored job record says a run is in flight (`running: true`) | `running` |
| 3 | the stored last-run status is a failure, **or** the collector stored a failure label | `failed` |
| 4 | a completion time is known (`lastRunAt`) | `completed` |
| 5 | the scheduler still has the job enabled | `queued` |
| 6 | none of the above | `unknown` |

Two consequences worth stating plainly:

- **"Queued" is only claimed when it is known.** A job the scheduler no
  longer runs is not queued; it is either reported as unknown or left off
  the board entirely.
- **A run in flight outranks the previous run's failure label.** The label
  describes the last *completed* run, not the one currently in progress.

A job whose last run *failed* stays on the board even if it has since been
disabled, so a blocked job cannot vanish. A job that was disabled with
nothing to report is left off the board and counted in the footer
("N retired jobs not shown").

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
| Card id | `agentId|jobId` | Stable for the life of the job on that agent. React keys on it, so a card that moves from *Queued* to *Running* is the same element moving, not a new one appearing. |
| Run id | `agentId|jobId|<marker>` | Stable for one specific run. |

The run marker is assigned once, when the run is first observed, and never
changes while the run lives:

| Marker | When |
| --- | --- |
| `prev:<time>` | the completion time of the **previous** run — the collector keeps it unchanged for the whole duration of the current one, so it is stable across refreshes and differs for every run |
| `obs:<time>` | the fallback when the job had never completed a run, so there is no previous completion to anchor on |
| `done:<time>` | a run that was already finished when we first saw it |
| `none` | the job has never run |

The prefixes keep the cases apart, so two different runs of the same job can
never share an id.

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

The browser suite runs against the built dashboard under the `/agents` base
path, backed by the fixture API. No real credential, host or fleet is
involved.
