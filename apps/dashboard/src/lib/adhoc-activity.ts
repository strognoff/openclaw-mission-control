import { ADHOC_FRESH_MS, normaliseAdhocRuns, type AdhocRun, type SnapshotRecord } from "@openclaw-mc/shared";
import { currentAvailability, type KanbanCard, type KanbanStatus } from "./kanban";

export interface AdhocCard extends AdhocRun {
  key: string;
  agentId: string;
  agentName: string;
  stale: boolean;
}
export function deriveAdhocActivity(snapshots: SnapshotRecord[], nowMs: number | null) {
  const latest = new Map<string,SnapshotRecord>();
  for (const snap of snapshots) {
    const at=Date.parse(snap.collectedAt);
    if (!snap.agentId || !Number.isFinite(at)) continue;
    const old=latest.get(snap.agentId);
    if (!old || at>Date.parse(old.collectedAt)) latest.set(snap.agentId,snap);
  }
  const cards: AdhocCard[]=[];
  const available: string[]=[];
  const unavailable: string[]=[];
  const staleAgents: string[]=[];
  let truncated=false;
  for (const snap of latest.values()) {
    const report=normaliseAdhocRuns(snap.adhocRuns);
    const observed=Date.parse(snap.collectedAt);
    if (!report || Math.abs(report.readAtMs-observed)>120_000) {
      unavailable.push(snap.agentId);continue;
    }
    available.push(snap.agentId);
    const stale=nowMs===null || currentAvailability(snap,nowMs)!=="fresh";
    if (stale) staleAgents.push(snap.agentId);
    truncated ||= report.truncated || report.runs.length>10;
    // Bound each bot equally (running first), no new history or poll.
    const ordered=report.runs.slice().sort((a,b)=>Number(b.state==="running")-Number(a.state==="running") ||
      (b.endedAtMs??b.startedAtMs)-(a.endedAtMs??a.startedAtMs));
    for (const run of ordered.slice(0,10)) {
      const state=stale || (run.outcome==="started" && nowMs!==null && nowMs-run.startedAtMs>ADHOC_FRESH_MS)
        ? "unknown" : run.state;
      cards.push({...run,state,key:`${snap.agentId}|${run.id}`,agentId:snap.agentId,agentName:snap.name,stale});
    }
  }
  return {cards,available,unavailable,staleAgents,truncated};
}

/** Existing lane projection; scheduled cards never accept ad hoc receipts. */
export function adhocForLane(cards: AdhocCard[], lane: KanbanStatus): AdhocCard[] {
  if (lane === "scheduled") return [];
  return cards.filter(card => (card.state === "blocked" ? "failed" : card.state) === lane);
}
export type MixedLaneCard = { kind: "cron"; card: KanbanCard } | { kind: "adhoc"; card: AdhocCard };
/** Keep the existing bounded cron list, merging bounded receipts by real run timing. */
export function mergeLaneActivity(cron: KanbanCard[], adhoc: AdhocCard[], lane: KanbanStatus): MixedLaneCard[] {
  const entries: MixedLaneCard[] = cron.map(card => ({kind:"cron",card}));
  const extra=adhocForLane(adhoc,lane);
  if (!extra.length) return entries;
  entries.push(...extra.map(card=>({kind:"adhoc" as const,card})));
  const time=(entry: MixedLaneCard):number => {
    if (entry.kind === "adhoc") return lane === "running" ? entry.card.startedAtMs : entry.card.endedAtMs??entry.card.startedAtMs;
    const c=entry.card;
    return Date.parse((lane==="running"?c.startedAt:c.completedAt??c.lastRunAt)??c.observedAt)||0;
  };
  // Longest active runs first; most recent terminal/unknown evidence first.
  return entries.sort((a,b)=>lane==="running"?time(a)-time(b):time(b)-time(a));
}
