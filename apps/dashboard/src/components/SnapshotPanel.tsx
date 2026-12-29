"use client";

/**
 * Snapshot panel — the collector view.
 *
 * Renders one card per agent from the latest collector snapshot:
 * health (ok / stale / unreachable / unknown), the collection timestamp,
 * host resources, the count of scheduled jobs, and the reduced log
 * summaries.
 *
 * Log summaries carry NO message text — only level, category and a
 * fingerprint — so nothing sensitive can be rendered here even by
 * accident.
 *
 * The panel refreshes when the SSE stream reports a snapshot update, and
 * on a slow timer as a fallback.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import type { SnapshotRecord } from "@openclaw-mc/shared";

const HEALTH_STYLE: Record<string, string> = {
  ok: "bg-emerald-500/10 text-emerald-200 ring-emerald-500/30",
  stale: "bg-amber-500/10 text-amber-200 ring-amber-500/30",
  unreachable: "bg-rose-500/10 text-rose-200 ring-rose-500/30",
  unknown: "bg-ink-800 text-ink-300 ring-ink-700",
};

function stripTrailingSlash(value: string): string {
  let out = value;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

function apiPrefix(): string {
  return stripTrailingSlash(
    process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents",
  );
}

function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "--";
  const gib = value / 1024 ** 3;
  if (gib >= 1) return gib.toFixed(1) + " GiB";
  return (value / 1024 ** 2).toFixed(0) + " MiB";
}

function relativeAge(iso: string | null | undefined): string {
  if (!iso) return "never";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "unknown";
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return secs + "s ago";
  if (secs < 3600) return Math.round(secs / 60) + "m ago";
  return Math.round(secs / 3600) + "h ago";
}

function Sparkline({ points }: { points: number[] }) {
  const usable = points.filter((p) => Number.isFinite(p));
  if (usable.length < 2) {
    return <div className="h-8 text-[10px] text-ink-500">not enough data</div>;
  }
  const max = Math.max(100, ...usable);
  const width = 120;
  const height = 28;
  const step = width / (usable.length - 1);
  const pointsAttr = usable
    .map((p, i) => `${(i * step).toFixed(1)},${(height - (p / max) * height).toFixed(1)}`)
    .join(" ");
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img">
      <polyline
        points={pointsAttr}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        className="text-sky-400"
      />
    </svg>
  );
}

export function SnapshotPanel({
  initialSnapshots,
}: {
  initialSnapshots: SnapshotRecord[];
}) {
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>(initialSnapshots);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`${apiPrefix()}/snapshots?limit=120`, {
        cache: "no-store",
      });
      if (!res.ok) {
        setFailed(true);
        return;
      }
      const body = (await res.json()) as { snapshots: SnapshotRecord[] };
      setSnapshots(body.snapshots ?? []);
      setRefreshedAt(new Date().toISOString());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    const onSnapshot = () => {
      void refresh();
    };
    window.addEventListener("mc:snapshot", onSnapshot);
    const timer = window.setInterval(() => {
      void refresh();
    }, 30000);
    return () => {
      window.removeEventListener("mc:snapshot", onSnapshot);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const { latest, series } = useMemo(() => {
    const latestMap = new Map<string, SnapshotRecord>();
    const seriesMap = new Map<string, SnapshotRecord[]>();
    // Newest first from the API; the first hit per agent is the latest.
    for (const snap of snapshots) {
      if (!latestMap.has(snap.agentId)) latestMap.set(snap.agentId, snap);
      const list = seriesMap.get(snap.agentId) ?? [];
      list.push(snap);
      seriesMap.set(snap.agentId, list);
    }
    return { latest: [...latestMap.values()], series: seriesMap };
  }, [snapshots]);

  if (latest.length === 0) {
    return (
      <section className="space-y-4">
        <header>
          <h2 className="text-lg font-semibold tracking-tight text-ink-100">
            Collector snapshots
          </h2>
          <p className="mt-1 text-sm text-ink-400">
            No snapshot received yet. The collector publishes one roughly
            every minute.
          </p>
        </header>
        <div className="mc-card p-6 text-sm text-ink-500">
          {failed
            ? "The snapshot API is not reachable from the dashboard."
            : "Waiting for the first snapshot."}
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-ink-100">
            Collector snapshots
          </h2>
          <p className="mt-1 text-sm text-ink-400">
            Pulled read-only from each agent host. Nothing here is an AI
            summary — it is measured state.
          </p>
        </div>
        <p className="text-xs text-ink-500">
          {refreshedAt
            ? `Panel refreshed ${relativeAge(refreshedAt)}`
            : "Awaiting first live refresh"}
        </p>
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        {latest.map((snap) => {
          const history = (series.get(snap.agentId) ?? [])
            .slice()
            .reverse()
            .map((s) => s.resources?.cpuPercent)
            .filter((x): x is number => typeof x === "number" && Number.isFinite(x));
          const logCounts = new Map<string, number>();
          for (const log of snap.logs) {
            logCounts.set(log.category, (logCounts.get(log.category) ?? 0) + log.count);
          }
          const topLogs = [...logCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6);
          const cpu = snap.resources?.cpuPercent;
          const age = Date.now() - Date.parse(snap.collectedAt);
          const health = Number.isFinite(age) && age > 180000 ? "stale" : snap.health;
          const runningCount = snap.jobs.filter(j => j.running).length;

          return (
            <article key={snap.agentId} className="mc-card p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink-100">{snap.name}</h3>
                  <p className="mt-0.5 font-mono text-xs text-ink-500">
                    {snap.hostname} · {snap.platform}
                  </p>
                </div>
                <span
                  className={`mc-pill ${
                    HEALTH_STYLE[health] ?? HEALTH_STYLE.unknown
                  }`}
                >
                  {health}
                </span>
              </div>

              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                <div>
                  <dt className="text-ink-500">Collected</dt>
                  <dd className="text-ink-300">{relativeAge(snap.collectedAt)}</dd>
                </div>
                <div>
                  <dt className="text-ink-500">Gateway</dt>
                  <dd className="text-ink-300">
                    {snap.gateway?.status ?? "unknown"}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-500">CPU</dt>
                  <dd className="text-ink-300">
                    {cpu === null || cpu === undefined ? "--" : cpu + " %"}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-500">RAM</dt>
                  <dd className="text-ink-300">
                    {formatBytes(snap.resources?.ramUsedBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-500">Disk</dt>
                  <dd className="text-ink-300">
                    {formatBytes(snap.resources?.diskUsedBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-500">Jobs</dt>
                  <dd className="text-ink-300">
                    {snap.jobs.length}
                    {runningCount ? " (" + runningCount + " running)" : ""}
                  </dd>
                </div>
              </dl>

              <div className="mt-4 flex items-end justify-between gap-4">
                <div>
                  <p className="text-[10px] uppercase tracking-wider text-ink-500">
                    CPU trend
                  </p>
                  <Sparkline points={history} />
                </div>
                <div className="text-right">
                  <p className="text-[10px] uppercase tracking-wider text-ink-500">
                    Log groups
                  </p>
                  {topLogs.length === 0 ? (
                    <p className="mt-1 text-xs text-ink-500">none</p>
                  ) : (
                    <div className="mt-1 flex flex-wrap justify-end gap-1">
                      {topLogs.map(([category, count]) => (
                        <span
                          key={category}
                          className="mc-pill bg-ink-800 text-ink-300 ring-ink-700"
                        >
                          {category} {count}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <details className="mt-4 text-xs text-ink-300">
                <summary className="cursor-pointer font-medium">Scheduled jobs ({snap.jobs.length})</summary>
                <div className="mt-2 divide-y divide-ink-700/50">
                  {snap.jobs.map(job => <div key={job.id} className="py-2">
                    <p className="font-medium">{job.name} · {job.status ?? "unknown"}</p>
                    <p className="text-ink-500">Last: {relativeAge(job.lastRunAt)} · Next: {job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : "unknown"}</p>
                    {job.running && <p>Active: {job.activeDurationMs === null ? "unknown" : Math.round(job.activeDurationMs / 1000) + "s"}</p>}
                    {!job.running && job.lastDurationMs !== null && <p>Last duration: {Math.round(job.lastDurationMs / 1000)}s</p>}
                  </div>)}
                </div>
              </details>
              {snap.errorReason ? (
                <p className="mt-3 text-xs text-amber-300">{snap.errorReason}</p>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}