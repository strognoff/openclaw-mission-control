"use client";
import { useMemo } from "react";
import { useAgents, useNow, useSnapshots } from "@/components/LiveStreamProvider";
import { agentAccent } from "@/lib/agent-colors";
import { deriveAdhocActivity, type AdhocCard } from "@/lib/adhoc-activity";
import { londonLabelWithAbbreviation } from "@/lib/london-time";

const LANES = [
  ["running","Running"],
  ["completed","Run finished"],
  ["blocked","Run failed / timed out"],
  ["unknown","Unconfirmed / stale"],
] as const;

function RunCard({card}:{card:AdhocCard}) {
  const accent=agentAccent(card.agentId);
  const at=card.endedAtMs??card.startedAtMs;
  const iso=new Date(at).toISOString();
  const status=card.stale ? "Stale observation" : card.state==="running" ? "Started; no finish receipt yet"
    : card.outcome==="succeeded" ? "Runtime finished successfully; deliverable not verified"
    : card.outcome==="timed_out" ? "Runtime timed out"
    : card.outcome==="failed" ? "Runtime failed"
    : card.outcome==="cancelled" ? "Runtime cancelled" : "Outcome unconfirmed";
  return <li data-testid="adhoc-card" data-state={card.state} data-agent={card.agentId}
    className={`rounded-lg border border-l-2 border-indigo-500/40 ${accent.border} bg-indigo-950/30 p-2 text-xs`}>
    <div className="flex flex-wrap items-baseline gap-1">
      <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-200">Ad hoc</span>
      <span className={accent.chipText}>{card.agentName}</span>
      <span className="font-semibold text-ink-100">{card.label}</span>
    </div>
    <p className="mt-1 text-[11px] text-ink-400">{status}</p>
    <time className="block text-[10px] font-mono text-ink-500" dateTime={iso}>{londonLabelWithAbbreviation(iso)}</time>
  </li>;
}

/** Separate bounded runtime receipts. They never enter cron lane counts. */
export function AdhocActivity() {
  const snapshots=useSnapshots(), now=useNow(), agents=useAgents();
  const activity=useMemo(()=>deriveAdhocActivity(snapshots,now),[snapshots,now]);
  const missing=agents.filter(a=>!activity.available.includes(a.id));
  return <section aria-label="Ad hoc task activity" data-testid="adhoc-activity" className="mc-card mt-3 min-w-0 p-3">
    <h4 className="text-sm font-semibold text-indigo-200">Ad hoc activity · last 24h</h4>
    <p className="mt-1 text-[11px] text-ink-400">Native Orion-assigned run receipts, separate from scheduled cron jobs. Runtime success is not proof of a completed deliverable.</p>
    {activity.cards.length===0 && <p className="mt-2 text-xs text-ink-500">{activity.available.length ? "No qualifying ad hoc receipts in the available observations." : "Ad hoc observations unavailable."}</p>}
    {missing.length>0 && <p className="mt-1 text-[11px] text-ink-500">{missing.map(a=>a.name).join(", ")}: ad hoc observation unavailable</p>}
    {activity.truncated && <p className="mt-1 text-[11px] text-ink-500">Recent receipts capped for display.</p>}
    <div className="mt-3 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
      {LANES.map(([id,label])=>{
        const cards=activity.cards.filter(c=>c.state===id);
        return <section key={id} aria-label={`Ad hoc ${label}`} className="min-w-0 rounded-lg border border-ink-800/70 p-2">
          <h5 className="text-xs font-medium text-ink-300">{label} · {cards.length}</h5>
          <ul className="mc-scroll mt-2 flex max-h-80 flex-col gap-2 overflow-y-auto">
            {cards.map(card=><RunCard key={card.key} card={card}/>)}
            {!cards.length&&<li className="text-[11px] text-ink-600">No observed runs here</li>}
          </ul>
        </section>;
      })}
    </div>
  </section>;
}
