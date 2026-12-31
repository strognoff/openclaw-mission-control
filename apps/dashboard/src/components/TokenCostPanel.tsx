"use client";

import { useMemo } from "react";
import type { SnapshotRecord } from "@openclaw-mc/shared";
import {
  coverageLabel,
  fleetUsageView,
  formatCalls,
  formatTokenCount,
  formatUsd,
  usageHeadline,
  usageWindowView,
  type UsageTotals,
} from "@/lib/usage";

export interface TokenCostAgent {
  id: string;
  name: string;
  accent: string;
}

function coverageTone(coverage: UsageTotals["coverage"]): string {
  if (coverage === "complete") return "text-emerald-300";
  if (coverage === "partial") return "text-amber-300";
  return "text-slate-400";
}

/**
 * The disclosure chevron.
 *
 * It turns when the section opens, so the collapsed state is obvious even
 * without reading the label next to it.
 */
function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

function Breakdown({ totals }: { totals: UsageTotals }) {
  const rows: [string, number | null][] = [
    ["Input", totals.input],
    ["Output", totals.output],
    ["Cache read", totals.cacheRead],
    ["Cache write", totals.cacheWrite],
  ];
  return (
    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px]">
      {rows.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-2">
          <dt className="text-slate-500">{label}</dt>
          <dd className="font-mono tabular-nums text-slate-300">{formatTokenCount(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function WindowRow({
  label,
  view,
}: {
  label: string;
  view: ReturnType<typeof usageWindowView>;
}) {
  if (!view) {
    return (
      <div className="border-t border-slate-800 pt-2">
        <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
        <p className="mt-1 text-sm text-slate-400">Not reported by this host</p>
      </div>
    );
  }
  const { totals } = view;
  return (
    <div className="border-t border-slate-800 pt-2">
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-1 font-mono text-sm font-semibold tabular-nums text-slate-100">
        {formatTokenCount(totals.total)}{" "}
        <span className="font-normal text-slate-500">tokens</span>{" "}
        <span className="text-slate-300">{formatUsd(totals.cost)}</span>
      </p>
      <p className={"text-[11px] " + coverageTone(totals.coverage)}>
        {coverageLabel(totals.coverage)} · {formatCalls(totals.calls)} calls
      </p>
      <Breakdown totals={totals} />
    </div>
  );
}

/**
 * Token and cost, per host and for the fleet.
 *
 * The section starts collapsed, because the detail is tall and the page
 * has to stay short on a phone. The collapsed header carries the two
 * facts a glance needs — how many hosts answered, and today's estimated
 * cost — and the detail opens on demand.
 *
 * The figures come from the OpenClaw runtime's own session usage store:
 * the token counts are measured counters and the cost is the runtime's own
 * estimate from its price table. A host that reports nothing is shown as
 * "not reported", never as zero, and the fleet line says how many hosts
 * actually answered.
 */
export function TokenCostPanel({
  agents,
  latest,
}: {
  agents: TokenCostAgent[];
  latest: Map<string, SnapshotRecord>;
}) {
  const entries = useMemo(
    () =>
      agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        usage: latest.get(agent.id)?.tokens?.usage ?? null,
      })),
    [agents, latest],
  );
  const fleet = useMemo(() => fleetUsageView(entries), [entries]);
  const headline = useMemo(() => usageHeadline(fleet), [fleet]);

  return (
    <section className="space-y-4" data-testid="token-cost-panel">
      <details
        id="mc-token-cost"
        className="rounded-2xl border border-slate-800 bg-slate-900/40 [&[open]_.token-cost-chevron]:rotate-90 [&[open]_.token-cost-hide]:inline [&[open]_.token-cost-show]:hidden"
        data-testid="token-cost-details"
      >
        <summary
          className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl px-4 py-3 text-left focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 [&::-webkit-details-marker]:hidden"
          data-testid="token-cost-summary"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ChevronIcon className="token-cost-chevron h-5 w-5 shrink-0 transform text-slate-400 transition-transform duration-200" />
            <span className="text-xl font-semibold text-slate-100">Token &amp; cost</span>
          </span>
          <span className="flex flex-wrap items-center gap-2">
            <span
              className="whitespace-nowrap rounded-full border border-slate-700 px-3 py-1.5 text-xs text-slate-400"
              data-testid="token-cost-coverage"
            >
              {headline.coverage}
            </span>
            <span
              className="whitespace-nowrap rounded-full border border-slate-700 px-3 py-1.5 font-mono text-xs tabular-nums text-slate-300"
              data-testid="token-cost-today"
            >
              {headline.today}
            </span>
            <span className="text-xs text-slate-500">
              <span className="token-cost-show">Show details</span>
              <span className="token-cost-hide hidden">Hide details</span>
            </span>
          </span>
        </summary>

        <div className="space-y-4 px-4 pb-5 pt-4">
          <p className="text-xs text-slate-400">
            Measured tokens from the runtime&apos;s own usage store · cost estimated by the
            runtime&apos;s price table · UTC day and month
          </p>

          <div
            className="grid grid-cols-2 gap-3 lg:grid-cols-4"
            data-testid="fleet-usage"
          >
            {[
              { label: "Today · reported tokens", value: formatTokenCount(fleet.day.total) },
              { label: "Today · estimated cost", value: formatUsd(fleet.day.cost) },
              { label: "Month · reported tokens", value: formatTokenCount(fleet.month.total) },
              { label: "Month · estimated cost", value: formatUsd(fleet.month.cost) },
            ].map((cell) => (
              <div
                key={cell.label}
                className="rounded-xl border border-slate-800 bg-slate-950/60 p-4"
              >
                <p className="text-[10px] uppercase tracking-widest text-slate-400">{cell.label}</p>
                <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-100">
                  {cell.value}
                </p>
              </div>
            ))}
          </div>

          <p className={"text-xs " + coverageTone(fleet.day.coverage)} data-testid="fleet-usage-coverage">
            Fleet coverage: {coverageLabel(fleet.day.coverage)}
            {fleet.agentsMissing > 0
              ? " · " + fleet.agentsMissing + " host" + (fleet.agentsMissing === 1 ? "" : "s") + " reported nothing"
              : ""}
            {fleet.agentsMissing > 0 ? " · totals cover reporting hosts only" : ""}
            {fleet.asOf ? " · as of " + fleet.asOf : ""}
          </p>

          <div className="grid gap-4 lg:grid-cols-2">
            {agents.map((agent) => {
              const usage = latest.get(agent.id)?.tokens?.usage ?? null;
              const day = usageWindowView(usage, "day");
              const month = usageWindowView(usage, "month");
              return (
                <article
                  key={agent.id}
                  className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
                  data-testid={"agent-usage-" + agent.id}
                >
                  <div aria-hidden className="absolute inset-x-0 top-0 h-1" style={{ background: agent.accent }} />
                  <div className="flex items-start justify-between gap-3">
                    <h4 className="text-lg font-semibold text-white">{agent.name}</h4>
                    <span className={"text-[11px] " + coverageTone(day?.totals.coverage ?? "unknown")}>
                      {day ? coverageLabel(day.totals.coverage) : "Not reported"}
                    </span>
                  </div>
                  <div className="mt-3 space-y-3">
                    <WindowRow label="Today (UTC)" view={day} />
                    <WindowRow label="This month (UTC)" view={month} />
                  </div>
                  <p className="mt-3 text-[10px] text-slate-500">
                    {usage
                      ? "As of " + usage.asOf +
                        (usage.agentDatabases ? " · " + usage.agentDatabases + " agent store" + (usage.agentDatabases === 1 ? "" : "s") : "") +
                        (usage.agentDatabasesMissing ? " · " + usage.agentDatabasesMissing + " store(s) unavailable; subtotal only" : "") +
                        (usage.untimedRows ? " · " + usage.untimedRows + " untimed rows excluded" : "")
                      : "This host reported no usage."}
                  </p>
                </article>
              );
            })}
          </div>
        </div>
      </details>
    </section>
  );
}
