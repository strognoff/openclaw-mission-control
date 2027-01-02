"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import type { Agent } from "@openclaw-mc/shared";
import { ACTIVITY_TONES, deriveLiveAgentState, type LiveAgentState } from "@/lib/live-state";
import { useAgents, useLiveAgentStates, useNow } from "@/components/LiveStreamProvider";
import { OfficeFallback } from "@/components/OfficeFallback";
import { RolePixelCharacter } from "@/components/RolePixelCharacter";
import type { Office } from "@/lib/appearance";

interface Props { hrefBase?: string; office?: Office; onOfficeChange?: (office: Office) => void }
const CAST = [
  { name: "Jarvis", color: "#5db5ed", dark: "#285582", light: "#d2f0ff", icon: "J", desk: [26, 48], idle: [31, 56], artDesk:[33, 68], artIdle:[31, 76] },
  { name: "Nova", color: "#f2c955", dark: "#a97528", light: "#fff1b6", icon: "N", desk: [40, 36], idle: [44, 45], artDesk:[41, 51], artIdle:[42, 62] },
  { name: "Quinn", color: "#a090fa", dark: "#594a9f", light: "#e3dcff", icon: "Q", desk: [62, 43], idle: [57, 53], artDesk:[56, 56], artIdle:[55, 68] },
  { name: "Rod", color: "#ed9b4f", dark: "#964d32", light: "#ffe2ad", icon: "R", desk: [77, 56], idle: [69, 64], artDesk:[69.5, 73.5], artIdle:[65, 83] },
] as const;
type Cast = typeof CAST[number];

/** Stable slots regardless of activity, arrival, or snapshot ordering. */
export function officeSlots(agents: Agent[]) {
  const remaining = [...agents].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const assigned = CAST.map((cast) => {
    const index = remaining.findIndex(a => a.name.trim().toLowerCase() === cast.name.toLowerCase());
    return index < 0 ? { cast, agent: undefined } : { cast, agent: remaining.splice(index, 1)[0] };
  });
  return assigned.map(slot => ({ ...slot, agent: slot.agent ?? remaining.shift() })).filter((slot): slot is {cast: Cast; agent: Agent} => !!slot.agent);
}

function OfficeCharacter({ agent, cast, state, hrefBase, privateArt }: { agent: Agent; cast: Cast; state: LiveAgentState; hrefBase: string; privateArt: boolean }) {
  const working = state.activity === "running";
  const stale = state.activity === "stale" || state.activity === "unavailable";
  const concern = !stale && (state.gateway === "degraded" || state.gateway === "unreachable" || state.failedRunCount > 0);
  const [x, y] = working || stale ? (privateArt ? cast.artDesk : cast.desk) : (privateArt ? cast.artIdle : cast.idle);
  return (
    <Link href={`${hrefBase}/${agent.id}`} className="office-pixel-agent" data-testid={`office-character-${agent.id}`}
      data-activity={state.activity} data-concern={concern ? "true" : "false"}
      style={{left: `${x}%`, top: `${y}%`, "--agent-color": cast.color} as React.CSSProperties}
      aria-label={`${agent.name} — ${state.activity}`} title={`${agent.name} — ${state.detail}`}>
      <span className="office-pixel-sprite"><RolePixelCharacter cast={cast}/></span>
      {working && <span className="office-pixel-work-signal" aria-hidden="true"><i/><i/><i/></span>}
      {concern && <span className="office-pixel-warning" aria-label="Needs attention">!</span>}
      <span className="office-pixel-name"><b>{agent.name}</b><small>{state.headline}</small></span>
    </Link>
  );
}

export function OfficeView({ hrefBase = "", office = "classic", onOfficeChange }: Props = {}) {
  const allAgents = useAgents();
  const states = useLiveAgentStates();
  const now = useNow();
  const [privateArt, setPrivateArt] = useState(false);
  const assetBase = (process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents").replace(/\/api\/v1\/agents$/, "");
  const slots = useMemo(() => officeSlots(allAgents), [allAgents]);
  const known = new Set(slots.map(slot => slot.agent.id));
  const others = allAgents.filter(a=>!known.has(a.id));
  if (!allAgents.length) return <div className="mc-card flex min-h-52 items-center justify-center text-sm text-ink-400">The office is empty. Waiting for agent observations.</div>;

  return (
    <div className="mc-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-ink-800/80">
        <div><p className="text-xs uppercase tracking-[.18em] text-indigo-300 font-semibold">OpenClaw · Pixel Office</p><p className="text-xs text-ink-400">Select a teammate to see live job details.</p></div>
        <div className="flex flex-wrap items-center gap-2"><div role="group" aria-label="Office background" className="flex flex-wrap gap-1">{([ ["classic", "Classic"], ["atrium", "Atrium"], ["workshop", "Workshop"] ] as const).map(([id, label]) => <button key={id} type="button" aria-pressed={office === id} onClick={() => onOfficeChange?.(id)} className={`rounded-md border px-2 py-1 text-[11px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300 ${office === id ? "border-indigo-300 bg-indigo-400/20 text-ink-100" : "border-ink-700 text-ink-300 hover:bg-ink-800"}`}>{label}</button>)}</div><span className="text-[11px] text-ink-400">{slots.length} workstations · live observations</span></div>
      </div>
      <div className="office-pixel-scene" data-testid="office-scene" data-office={office} data-art={office === "classic" ? privateArt ? "local" : "vector" : office} role="region" aria-label={`Virtual office with ${slots.length} agents`}>
        {office === "classic" ? (!privateArt && <OfficeFallback/>) : <img src={`${assetBase}/office-${office}.svg`} width={1536} height={864} alt="" aria-hidden="true" className="office-pixel-backdrop" />}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {office === "classic" ? <img src={(process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents").replace(/\/api\/v1\/agents$/, "/api/office-art")} width={1536} height={864} alt="" aria-hidden="true" className="office-pixel-backdrop" style={{visibility:privateArt?"visible":"hidden"}} onLoad={()=>setPrivateArt(true)} onError={()=>setPrivateArt(false)}/> : null}
        {slots.map(({agent,cast}) => <OfficeCharacter key={agent.id} agent={agent} cast={cast} state={states.get(agent.id) ?? deriveLiveAgentState(undefined, now)} hrefBase={hrefBase} privateArt={office === "classic" && privateArt}/>)}
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 p-3">
        {allAgents.map(agent => {
          const s = states.get(agent.id) ?? deriveLiveAgentState(undefined,now);
          const cast = slots.find(x=>x.agent.id===agent.id)?.cast;
          return <Link key={agent.id} href={`${hrefBase}/${agent.id}`} className="min-w-0 rounded-lg bg-ink-950/60 border border-ink-800 hover:border-indigo-400/60 px-3 py-2 focus-visible:ring-2 focus-visible:ring-indigo-400" aria-label={`View ${agent.name} details`}>
            <div className="flex flex-wrap gap-1 items-center justify-between"><span className="font-semibold text-sm truncate" style={{color:cast?.color}}>{agent.name}</span><span className={`text-[10px] uppercase px-1.5 py-0.5 rounded ${ACTIVITY_TONES[s.activity].bg} ${ACTIVITY_TONES[s.activity].text}`}>{s.headline}</span></div>
            <p className="mt-1 text-xs text-ink-300 truncate" title={s.detail}>{s.runningJobs[0]?.name ?? s.detail}</p>
            {s.availability === "fresh" && s.failedRunCount>0 && <p className="text-[10px] text-amber-300 mt-1">{s.failedRunCount} last-run failure{ s.failedRunCount===1?"":"s"}</p>}
          </Link>
        })}
      </div>
      {others.length>0 && <p className="px-4 pb-2 text-xs text-ink-400">{others.length} additional agent(s) in details above.</p>}
      <p className="border-t border-ink-800/80 px-4 py-2 text-[11px] text-ink-400">Animations reflect the latest stored observation, not additional bot requests. An amber ! indicates observed health or last-run issues.</p>
    </div>
  );
}
