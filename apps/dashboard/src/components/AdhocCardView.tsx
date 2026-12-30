"use client";
import { agentAccent } from "@/lib/agent-colors";
import { type AdhocCard } from "@/lib/adhoc-activity";
import { londonLabelWithAbbreviation } from "@/lib/london-time";

export function AdhocCardView({card}:{card:AdhocCard}) {
  const accent=agentAccent(card.agentId);
  const at=card.endedAtMs??card.startedAtMs;
  const iso=new Date(at).toISOString();
  const status=card.stale ? "Stale observation" : card.state==="running" ? "Started; no finish receipt yet"
    : card.outcome==="succeeded" ? "Runtime finished successfully; deliverable not verified"
    : card.outcome==="timed_out" ? "Runtime timed out"
    : card.outcome==="failed" ? "Runtime failed"
    : card.outcome==="cancelled" ? "Runtime cancelled" : "Outcome unconfirmed";
  return <li data-testid="adhoc-card" data-state={card.state} data-agent={card.agentId} data-accent={accent.name} data-adhoc-key={card.key}
    className={`rounded-lg border border-l-2 border-ink-800/70 ${accent.border} bg-indigo-950/30 p-2 text-xs`}>
    <h5 data-testid="adhoc-task-title" className="min-w-0 break-words font-semibold leading-snug text-ink-100 [overflow-wrap:anywhere]">{card.label}</h5>
    <div className="mt-1 flex flex-wrap items-baseline gap-1">
      <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-200">Ad hoc</span>
      <span className={`rounded px-1.5 py-0.5 text-[10px] ring-1 ${accent.chipBg} ${accent.chipText} ${accent.chipRing}`}>{card.agentName}</span>
    </div>
    <p className="mt-1 text-[11px] text-ink-400">{status}</p>
    <time className="block text-[10px] font-mono text-ink-500" dateTime={iso}>{londonLabelWithAbbreviation(iso)}</time>
  </li>;
}
