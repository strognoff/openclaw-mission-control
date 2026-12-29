# Token and cost reporting

Mission Control V2 shows what each host spent — in tokens and in money — for
the current UTC day and the current UTC month, per host and for the fleet.

The figures come from the OpenClaw runtime's own session usage store. They
are read by the existing bounded, read-only collector poll: no new agent, no
model call, no provider query, no change to any bot, and no database
migration.

## Source of truth

The runtime keeps its own counters in a per-agent SQLite store:

| Table | What it holds |
| --- | --- |
| `session_usage_quarters` | tokens and cost per source and 15-minute bucket |
| `session_usage_models` | tokens and cost per source, bucket, provider and model |
| `session_usage_sources` | which source a bucket belongs to |

Those are the runtime's own measured counters, so they are the only honest
source for token and cost reporting. The gateway state database
(`~/.openclaw/state/openclaw.sqlite`) has **no** token or cost table; the
`task_runs.detail_json` blob holds `usage` for cron runs only, has no cost
field, and is not used here.

The store is read through two bundled Python helpers:

- `packages/collector/python/usage_readonly.py` — the local host, run by the
  collector's local probe;
- `packages/collector/python/remote_snapshot_readonly.py` — the same read,
  embedded in the single remote program the collector already pipes over SSH.

The two keep byte-identical SQL (asserted by
`packages/collector/test/usage-helper-sync.test.ts`), so a host read over
SSH reports exactly what a local read reports.

## Windows

Two windows, both half-open (`startAt` inclusive, `endAt` exclusive) and
both in **UTC**:

- `day` — the current UTC calendar day;
- `month` — the current UTC calendar month.

Each window carries its own `startAt`/`endAt`, so the period a figure
covers is never ambiguous. The host's read instant is `asOf`, and the
window's timezone is stated explicitly (`"UTC"`).

The fleet's `asOf` is the **oldest** `asOf` among the hosts that
answered: a combined figure is only as fresh as its stalest input.

Rows with no timestamp (`quarter_time = -1`) are excluded from both windows
and counted separately as `untimedRows`, so they are never silently folded
into a total.

## Tokens, and which kind

Every window breaks the total down:

| Field | Meaning |
| --- | --- |
| `input` | prompt tokens |
| `output` | completion tokens |
| `cacheRead` | tokens read from the prompt cache |
| `cacheWrite` | tokens written to the prompt cache |
| `total` | the sum of the four |

Token counts are **measured**. They are counters, not estimates.

## Cost: measured or estimated?

The amount is **estimated**, always, and the payload says so:

- `cost.basis` is always `"runtime-estimated"`;
- `cost.currency` is always `"USD"`.

OpenClaw prices usage from its own per-model price table and never reports
provider invoicing, so a Mission Control figure is *the runtime's estimate of
what the fleet spent*. It is not a bill, and it must not be presented as one.
The API rejects any other currency or basis outright — the dashboard cannot
show a figure whose provenance it cannot vouch for.

The distinction that matters in practice: **a token count is measured; a cost
is a price applied to a measured count.** There is no provider invoicing
behind either one.

## Coverage

`cost.coverage` says how much of a window could be priced at all:

| Coverage | Meaning | Shown as |
| --- | --- | --- |
| `complete` | every usage entry in the window had a resolved cost | "Fully priced" |
| `partial` | some entries could not be priced, so the amount is a **lower bound** | "Partially priced" |
| `unknown` | the window's cost could not be determined | "Pricing unknown" |

Coverage is derived from the runtime's own counters —
`missing_cost_entries` and `cache_unmeasured_input` — and never from
`pricing_fingerprint`. A fingerprint does not indicate a coverage gap: an
unpriced *source* still carries a real cost, because the runtime priced it
from the model's price table.

The counters travel with the figure so a reader can see why an amount is a
lower bound: `missingCostEntries` (entries with no resolved price) and
`cacheUnmeasuredInputTokens` (cache reads that were not measured for cost).

## Unknown is never zero

This is the rule the whole feature is built around, and it is enforced at
four different layers:

| Situation | Stored | Rendered |
| --- | --- | --- |
| the host used nothing in the window | `0` | `0` |
| the window's cost could not be determined | `null` | `—` (em dash) |
| the host reported no usage at all | `usage: null` | "Not reported" |
| the fleet could only be summed from some hosts | partial coverage | "Partially priced" + the host count |

The distinction that is easy to get wrong: **an empty window is a measured
zero, not an unknown.** A window with no usage rows really did cost nothing;
a window whose cost column was not measured is an unknown. The helpers make
that distinction explicitly (a row count of zero means "measured zero", a
null column with rows means "unknown").

When any host in a fleet figure has an unknown cost, the fleet cost is
unknown too — a partial sum must not be presented as the fleet's cost. The
per-host cards still show each host's own figure, and the fleet line names
the hosts that said nothing.

## The fleet aggregate

The fleet figure is the sum of the hosts that answered, plus an explicit
count of the ones that did not:

- `agentsTotal` — hosts the API reports;
- `agentsReporting` — hosts that reported usage;
- `agentsMissing` — hosts that reported nothing;
- `day` / `month` — the summed totals, with the summed coverage.

A fleet figure summed from only some of the hosts is **partial by
construction**, even when every host that answered priced its usage
completely.

## Which hosts can be covered

**All of them, without new infrastructure.** The collector already polls
every host over SSH by piping one bundled Python program
(`python3 -`) into the remote shell. The usage read lives inside that same
program, so it arrives over the existing connection, on the existing
schedule, with the existing credentials. No second connection, no new
schedule, no new credential, no extra host.

The per-agent stores are discovered on the remote host, not supplied by the
caller: the runtime records them in the state database's
`agent_databases` table, with a bounded scan of the agents directory as a
fallback. The number of stores that were summed is reported as
`agentDatabases`.

What is **not** covered, and is reported honestly rather than guessed:

- a host the collector does not poll at all — it has no snapshot, so it has
  no usage: "not reported";
- a host whose OpenClaw predates the session usage tables — the helper
  reports `agent usage store not found` and the snapshot carries no usage:
  "not reported";
- a host that reported usage it could not price — tokens are shown, cost is
  `—`.

None of these become a zero.

## Safety of the read

- the agent store is opened read-only (`file:...?mode=ro`) and pinned with
  `PRAGMA query_only=ON` — the reader has no write path at all;
- only aggregate columns are selected. No session id, no transcript, no
  prompt, no message, no tool payload — asserted on the extracted SQL by
  `test/usage-helper-sync.test.ts`;
- every query is bounded to a time range, and the model list is capped at
  `USAGE_MAX_MODELS = 20` with a `truncated` flag when more exist;
- the helper's stdout is capped (`USAGE_MAX_BYTES = 64 KiB`);
- failures are short, path-free labels (`error`), never a guess, a
  back-fill, or a value carried over from an earlier run;
- no credential, no environment value and no raw content is read.

## What it costs

Measured on the development host (2026-12-29) against a 525,545,472-byte
agent store and a 124,518,400-byte state store, median of seven runs:

| Statement | Time |
| --- | --- |
| quarters aggregate, day | 0.229 ms |
| quarters aggregate, month | 1.415 ms |
| calls aggregate, day | 0.051 ms |
| calls aggregate, month | 0.330 ms |
| models aggregate + group, day | 0.670 ms |
| untimed row count | 0.005 ms |
| `agent_databases` discovery lookup | 0.005 ms |
| **total SQL per agent store per poll** | **≈ 2.7 ms** |

The whole helper — interpreter start-up, all of the above, the JSON
envelope — takes **0.04–0.05 s** of wall clock end to end.

**60-second schedule impact:** the collector polls roughly once per minute
per host (`intervalSeconds: 60`, plus up to 15 s of jitter). The added cost
is therefore about **50 ms of one core every 60 s — a duty cycle of roughly
0.08%** — plus ~2.7 ms of SQLite work per agent store, against a store that
is not written by this read.

`EXPLAIN QUERY PLAN` shows the time-bounded aggregates running as
`SEARCH ... USING COVERING INDEX session_usage_quarters_by_time` and
`session_usage_models_by_time`: index-only range scans, no table access. The
models aggregate additionally builds a temp B-tree for `GROUP BY` and
`ORDER BY`, over one day of rows.

The remote path adds no extra work of its own beyond the same queries: it
runs inside the remote program the collector already streams.

## Failure modes

| Symptom | Cause | Effect on the dashboard |
| --- | --- | --- |
| `usage: null` on a host | no usage store, or the helper could not read it | "Not reported" |
| `cost.amount: null` | the window's cost could not be determined | `—`, "Pricing unknown" |
| `coverage: "partial"` | some entries could not be priced | the amount is a lower bound, and says so |
| `truncated: true` | more than 20 models in the window | the model list is capped, and says so |
| `untimedRows > 0` | usage rows with no timestamp | excluded from the windows, counted separately |

## Where the code lives

| Piece | Path |
| --- | --- |
| contract types | `packages/shared/src/snapshot.ts` |
| local read-only helper | `packages/collector/python/usage_readonly.py` |
| remote read-only helper | `packages/collector/python/remote_snapshot_readonly.py` |
| collector wrapper | `packages/collector/src/sources/usage-sqlite.ts` |
| collector wiring | `packages/collector/src/sources/linux-probe.ts`, `src/sources/ssh-source.ts` |
| allowlist projection | `packages/collector/src/allowlist.ts` |
| API schema | `apps/api/src/snapshot-schema.ts` |
| presentation helpers | `apps/dashboard/src/lib/usage.ts` |
| panel | `apps/dashboard/src/components/TokenCostPanel.tsx` |

## Tests

| Test | Covers |
| --- | --- |
| `packages/collector/test/usage-sqlite.test.ts` | envelope parsing, helper arguments, the helper against a real SQLite fixture |
| `packages/collector/test/usage-helper-sync.test.ts` | the two helpers keep identical SQL, the same bounds, and select no transcript or prompt column |
| `packages/collector/test/allowlist.test.ts` | the usage block survives projection, an unknown stays unknown, a broken block is dropped |
| `apps/api/src/snapshot-schema.test.ts` | the new shape and the legacy shape both validate; a wrong currency or basis is rejected |
| `apps/dashboard/tests/usage.test.ts` | the formatting and summing rules, including unknown-is-not-zero |
| `apps/dashboard/tests/token-cost.spec.ts` | the rendered panel: fully priced, partly priced, unknown cost, not reported |

The discovered SQLite files are confined to the agent-store directory and deduplicated. A shared 400 ms query deadline across the usage reads aborts expensive aggregate scans instead of delaying the normal collector poll. The aggregate is then unavailable for that poll; the other telemetry remains available.

Some hosts have multiple agent stores, including stores predating usage rollups. The collector keeps readable stores, counts unavailable stores separately, and labels any combined cost as partial. When none are readable the host remains not reported.
