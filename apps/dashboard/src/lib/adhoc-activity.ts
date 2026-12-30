import { ADHOC_FRESH_MS, normaliseAdhocRuns, type AdhocRun, type SnapshotRecord } from "@openclaw-mc/shared";
import { currentAvailability } from "./kanban";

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
  let truncated=false;
  for (const snap of latest.values()) {
    const report=normaliseAdhocRuns(snap.adhocRuns);
    const observed=Date.parse(snap.collectedAt);
    if (!report || Math.abs(report.readAtMs-observed)>120_000) {
      unavailable.push(snap.agentId);continue;
    }
    available.push(snap.agentId);
    const stale=nowMs===null || currentAvailability(snap,nowMs)!=="fresh";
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
  return {cards,available,unavailable,truncated};
}
