"use client";

/**
 * LiveAgentHero — client wrapper for the per-agent page header.
 *
 * Reads the live agent record from <LiveStreamProvider> so the status pill,
 * current task/activity/tool, and "last heartbeat" fields update without
 * a page reload whenever a new SSE event arrives for this agent.
 *
 * It also reads the *derived* live state for this agent (see
 * @/lib/live-state), which is computed from the newest stored collector
 * observation. That block is what makes the detail view honest:
 *
 *   - gateway readiness, as recorded by the collector,
 *   - which scheduled jobs were actually running, and how many,
 *   - the real last completed run and its timestamp,
 *   - when this agent was last observed, and how old that is,
 *   - "no running jobs" versus "data unavailable" as distinct states.
 *
 * Falls back to the server-rendered `initialAgent` if the provider doesn't
 * have the record (e.g. SSE not connected yet, or the agent was removed
 * upstream).
 */

import type { Agent } from "@openclaw-mc/shared";
import { ClientTime } from "@/components/ClientTime";
import {
  durationHuman,
  isOnlineStatus,
} from "@/lib/format";
import {
  ACTIVITY_TONES,
  GATEWAY_TONES,
  formatDuration,
} from "@/lib/live-state";
import { useAgent, useLiveAgentState } from "@/components/LiveStreamProvider";

export interface RunSummary {
  id: string;
  status: string;
  durationMs: number | null;
  toolCallCount: number;
  errorSummary: string | null;
}

interface Props {
  initialAgent: Agent;
  lastRun: RunSummary | null;
}

export function LiveAgentHero({ initialAgent, lastRun }: Props) {
  const live = useAgent(initialAgent.id) ?? initialAgent;
  const state = useLiveAgentState(initialAgent.id);
  const tone = state ? ACTIVITY_TONES[state.activity] : ACTIVITY_TONES.unavailable;
  const gateway = state ? GATEWAY_TONES[state.gateway] : GATEWAY_TONES.unknown;
  const online = isOnlineStatus(live.currentStatus);

  return (
    <header className="mc-card p-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-3">
            <span className="text-3xl">🦊</span>
            <div>
              <h1 className="text-2xl font-semibold text-ink-50">
                {live.name}
              </h1>
              <p className="font-mono text-xs text-ink-500">{live.id}</p>
            </div>
          </div>
        </div>
        <span
          className={`mc-pill self-start text-sm ${tone.bg} ${tone.text} ${tone.ring}`}
          title={state?.detail ?? "No observation received for this agent"}
        >
          <span
            className={`h-2 w-2 rounded-full ${tone.dot} ${
              state?.activity === "running" ? "fox-blink" : ""
            }`}
            aria-hidden
          />
          {state?.headline ?? "Unavailable"}
        </span>
      </div>

      {/* Live state, derived from the newest stored observation. */}
      <section
        className="mt-6 rounded-xl border border-ink-800/70 bg-ink-950/40 p-4"
        aria-label="Live state"
      >
        <p className="text-[10px] uppercase tracking-[0.18em] text-ink-500">
          Live state
        </p>
        <p className="mt-1 text-sm text-ink-100">
          {state?.detail ??
            "No observation received for this agent — data unavailable."}
        </p>
        <dl className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field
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
          <Field
            label="Running jobs"
            value={
              state
                ? state.runningCount > 0
                  ? `${state.runningCount} · ${state.runningJobs
                      .map((j) => j.name)
                      .join(" · ")}`
                  : state.availability === "fresh"
                    ? "0 · no scheduled job running"
                    : state.availability === "stale"
                      ? "unknown · observation is stale"
                      : "unknown · data unavailable"
                : "unknown · data unavailable"
            }
          />
          <Field
            label="Last completed run"
            value={
              state?.lastRun ? (
                <>
                  {state.lastRun.name}
                  {state.lastRun.status ? ` (${state.lastRun.status})` : ""}
                  {" · "}
                  <ClientTime iso={state.lastRun.at} />
                  {state.lastRun.durationMs !== null
                    ? ` · ${durationHuman(state.lastRun.durationMs)}`
                    : ""}
                </>
              ) : (
                "No completed run observed"
              )
            }
          />
          <Field
            label="Last observation"
            value={
              state?.lastObservedAt ? (
                <>
                  <ClientTime iso={state.lastObservedAt} />
                  {state.observedAgeMs !== null
                    ? ` · ${formatDuration(state.observedAgeMs)} ago`
                    : ""}
                </>
              ) : (
                "never observed"
              )
            }
          />
        </dl>
      </section>

      <dl className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Task" value={live.currentTask ?? "—"} />
        <Field label="Activity" value={live.currentActivity ?? "—"} />
        <Field label="Tool" value={live.currentTool ?? "—"} />
        <Field
          label="Provider / model"
          value={
            live.provider || live.model
              ? `${live.provider ?? "?"}/${live.model ?? "?"}`
              : "—"
          }
        />
        <Field label="Host" value={live.hostname} />
        <Field label="Platform" value={live.platform} />
        <Field label="OpenClaw" value={live.openclawVersion} />
        <Field
          label="Last heartbeat"
          value={<ClientTime iso={live.lastHeartbeat} />}
        />
        {lastRun ? (
          <>
            <Field label="Last run id" value={lastRun.id} mono />
            <Field
              label="Last run status"
              value={`${lastRun.status} · ${durationHuman(lastRun.durationMs)}`}
            />
            <Field
              label="Last run tool calls"
              value={String(lastRun.toolCallCount)}
            />
            {lastRun.errorSummary ? (
              <Field label="Last error" value={lastRun.errorSummary} />
            ) : (
              <Field label="Last seen" value={<ClientTime iso={live.lastSeen} />} />
            )}
          </>
        ) : (
          <Field label="Last seen" value={<ClientTime iso={live.lastSeen} />} />
        )}
      </dl>
      <p className="mt-4 text-[11px] text-ink-600">
        {online
          ? "Live fields above update from the SSE feed."
          : "Live fields above update from the SSE feed when the agent is reachable."}
      </p>
    </header>
  );
}

function Field({
  label,
  value,
  mono,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wider text-ink-500">{label}</dt>
      <dd
        className={`mt-1 break-words text-sm text-ink-100 ${mono ? "font-mono" : ""}`}
      >
        {value}
      </dd>
    </div>
  );
}
