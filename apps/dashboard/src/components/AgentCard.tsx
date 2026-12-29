"use client";

/**
 * AgentCard — compact card showing one agent's live state.
 *
 * The state shown here is *derived* from the newest stored collector
 * observation (see @/lib/live-state): running / idle / stale /
 * unavailable, plus the real last-run timestamp.
 *
 * The previous version read `agent.currentStatus`, which is a single
 * point-in-time column written on ingest. It therefore froze at whatever
 * the collector saw last and could not say "nothing is running" as
 * opposed to "we have no idea". That distinction is preserved here:
 * "no running jobs" and "data unavailable" are different words.
 */

import Link from "next/link";
import type { Agent } from "@openclaw-mc/shared";
import { ClientTime } from "@/components/ClientTime";
import {
  durationHuman,
  isOnlineStatus,
} from "@/lib/format";
import { ACTIVITY_TONES, GATEWAY_TONES } from "@/lib/live-state";
import { useLiveAgentState } from "@/components/LiveStreamProvider";
import {
  ArrowRightIcon,
  ChipIcon,
  HeartbeatIcon,
  ServerIcon,
  WorkingIcon,
} from "@/components/icons";

interface AgentCardProps {
  agent: Agent;
  /** Set when the SSE feed has fresh activity; renders the live badge. */
  livePulse?: boolean;
}

export function AgentCard({ agent, livePulse }: AgentCardProps) {
  const state = useLiveAgentState(agent.id);
  const tone = state
    ? ACTIVITY_TONES[state.activity]
    : ACTIVITY_TONES.unavailable;
  const gateway = state ? GATEWAY_TONES[state.gateway] : GATEWAY_TONES.unknown;
  const online = isOnlineStatus(agent.currentStatus);
  const running = state?.runningJobs ?? [];

  const statusIcon =
    state?.activity === "running" ? (
      <WorkingIcon className="h-3.5 w-3.5" />
    ) : null;

  return (
    <Link
      href={`/${encodeURIComponent(agent.id)}`}
      className="mc-card mc-card-hover group block p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="truncate text-base font-semibold text-ink-50">
              {agent.name}
            </p>
            {livePulse && online ? (
              <span
                aria-hidden
                className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 fox-blink"
              />
            ) : null}
          </div>
          <p className="truncate font-mono text-[11px] text-ink-500">
            {agent.id}
          </p>
        </div>
        <span
          className={`mc-pill ${tone.bg} ${tone.text} ${tone.ring}`}
          title={state?.detail ?? "No observation received for this agent"}
        >
          {statusIcon}
          <span
            className={`h-1.5 w-1.5 rounded-full ${tone.dot} ${
              state?.activity === "running" ? "fox-blink" : ""
            }`}
            aria-hidden
          />
          {state?.headline ?? "Unavailable"}
        </span>
      </div>

      {/* One sentence of real state: what the agent was doing when it was
          last observed, and how old that observation is. */}
      <p className="mt-3 text-xs leading-relaxed text-ink-300">
        {state?.detail ?? "No observation received for this agent — data unavailable."}
      </p>

      <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-3 text-xs">
        <Metric
          icon={<ServerIcon className="h-3.5 w-3.5" />}
          label="Host"
          value={
            <span className="font-mono text-ink-300">
              {agent.hostname || "—"}
            </span>
          }
        />
        <Metric
          icon={<ChipIcon className="h-3.5 w-3.5" />}
          label="Model"
          value={
            <span className="truncate text-ink-300">
              {agent.provider ? `${agent.provider}/` : ""}
              {agent.model ?? "—"}
            </span>
          }
        />
        <Metric
          icon={<HeartbeatIcon className="h-3.5 w-3.5" />}
          label="Last beat"
          value={<span className="text-ink-200"><ClientTime iso={agent.lastHeartbeat} /></span>}
        />
        <Metric
          label="Gateway"
          value={
            <span className={`inline-flex items-center gap-1.5 ${gateway.text}`}>
              <span
                className={`h-1.5 w-1.5 rounded-full ${gateway.dot}`}
                aria-hidden
              />
              {state?.gateway ?? "unknown"}
            </span>
          }
        />
      </dl>

      {/* Real scheduled-job picture: which jobs are running, and the real
          timestamp of the last completed run. */}
      <div className="mt-4 space-y-1.5 border-t border-ink-800/60 pt-3">
        <p className="text-[11px] text-ink-500">
          {running.length > 0
            ? `Running: ${running.map((j) => j.name).join(" · ")}`
            : state?.availability === "fresh"
              ? "No scheduled job running."
              : state?.availability === "stale"
                ? "Last known state is stale — not a current job list."
                : "Job list unavailable — no observation received."}
        </p>
        {state?.lastRun ? (
          <p className="text-[11px] text-ink-500">
            Last run:{" "}
            <span className="text-ink-200">{state.lastRun.name}</span>
            {" · "}
            <ClientTime iso={state.lastRun.at} />
            {state.lastRun.durationMs !== null
              ? ` · ${durationHuman(state.lastRun.durationMs)}`
              : ""}
          </p>
        ) : (
          <p className="text-[11px] text-ink-600">
            No completed run observed yet.
          </p>
        )}
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-ink-800/60 pt-3">
        <span className="text-[11px] text-ink-500">
          {state?.lastObservedAt ? (
            <>
              Last observed{" "}
              <ClientTime iso={state.lastObservedAt} />
            </>
          ) : (
            <span className="text-ink-600">never observed</span>
          )}
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-400 transition-colors group-hover:text-indigo-300">
          open detail
          <ArrowRightIcon className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
        </span>
      </div>
    </Link>
  );
}

function Metric({
  icon,
  label,
  value,
}: {
  icon?: React.ReactNode;
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-[0.14em] text-ink-500">
        {icon}
        {label}
      </dt>
      <dd className="mt-1 truncate text-sm">{value}</dd>
    </div>
  );
}
