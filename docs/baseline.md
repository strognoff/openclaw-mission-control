# Measured baseline — Quinn-local pull collector

Measured on the Quinn VPS (gateway host) against real local state.
Read-only: the collector polled local sources and built a snapshot.
Nothing was pushed to any API and no service was restarted.

## Collector cost per poll (5 samples)

| Metric | min | median | max |
| --- | --- | --- | --- |
| wall | 3977.7 ms | 4048.8 ms | 4190.3 ms |
| CPU (user+sys) | 10.9 ms | 11.1 ms | 29.1 ms |

- RSS: 55.8 MB (heapUsed 7.6 MB)
- Snapshot shape: status `IDLE`, 12 jobs mapped, `activity`/`tool` absent,
  resources populated (load 0.26/0.43/0.35, RAM 4.04/16.72 GB, disk 95.9/498.1 GB)
- `cpuPercent` is `null` — honest `unknown`, not a guessed value

## Cost the collector inherits from the OpenClaw CLI

| Call | min | median | max |
| --- | --- | --- | --- |
| `openclaw cron list --json` | 1584.0 ms | 1607.8 ms | 1624.2 ms |
| `openclaw gateway status` | 4062.2 ms | 4077.5 ms | 4097.1 ms |

The collector polls these two concurrently, so the 4.05 s wall time is
almost entirely the `openclaw gateway status` subprocess, not collector
work. The collector's own CPU cost is ~11 ms per poll.

## Rollout blocker: `gateway status` inflates the day log

Every `openclaw gateway status` call re-logs four operator advisories at
ERROR level (`Service config looks out of date or non-standard`, the
exec-isolation advisory, the drain-timeout advisory, and `Previous Gateway
run ended unexpectedly`). At a 60 s poll cadence that is ~240 ERROR lines
per hour added to `~/.openclaw/logs/openclaw-YYYY-MM-DD.log`, which would
swamp error accounting for every other lane and every heartbeat tick.

Options for Orion's review:

1. Read gateway state from the Gateway's own HTTP/loopback endpoint
   instead of shelling out to the CLI.
2. Poll gateway state on a slower cadence than the rest of the snapshot.
3. Keep the CLI call but raise the poll interval to >= 30 min.

Until this is resolved, the collector must not run at a 60 s cadence.

## Token/cost read added by the usage feature

The token/cost read is part of the same poll and costs, measured on the same
host on 2026-12-29 (median of seven runs against a 525,545,472-byte agent
store):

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

The whole helper, interpreter start-up included, takes 0.04–0.05 s of wall
clock. At a 60 s cadence that is roughly a 0.08% duty cycle on one core.
The aggregates run as covering-index range scans
(`session_usage_quarters_by_time`, `session_usage_models_by_time`).

This does not change the blocker above: the `openclaw gateway status`
subprocess still dominates the poll's wall time by two orders of magnitude.

## Baseline vs gateway/cron latency

The heartbeat's own cadence is ~30 min and a heartbeat tick's day-log
footprint is small. A 11 ms CPU / 55.8 MB RSS collector polling every
60 s is well within budget on CPU and memory; the open problem is the
log-volume side effect above, not resource pressure.
