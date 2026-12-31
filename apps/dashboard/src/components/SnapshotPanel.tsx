"use client";

import { useMemo } from "react";
import type { SnapshotRecord } from "@openclaw-mc/shared";
import {
  useAgents,
  useLiveAgentStates,
  useNow,
  useSnapshotError,
  useSnapshots,
} from "@/components/LiveStreamProvider";
import { deriveLiveAgentState } from "@/lib/live-state";
import { formatTokenCount, formatUsd } from "@/lib/usage";
import { TokenCostPanel } from "@/components/TokenCostPanel";

/**
 * Presentation metadata for the known crew. The roster itself is NOT
 * hardcoded: it comes from the agents the API actually reports, so an agent
 * that exists is shown and an agent that does not exist is not invented.
 */
const crew:Record<string,{role:string;accent:string}> = {
  quinn:{role:"Publishing & intelligence",accent:"#a78bfa"},
  rod:{role:"Big Dino production",accent:"#fb923c"},
  nova:{role:"Automation & operations",accent:"#38bdf8"},
  jarvis:{role:"Finance & everyday planning",accent:"#34d399"},
};
const tones:Record<string,string> = {
  ok:"bg-emerald-500/10 text-emerald-200 ring-emerald-500/30",
  stale:"bg-amber-500/10 text-amber-200 ring-amber-500/30",
  unreachable:"bg-rose-500/10 text-rose-200 ring-rose-500/30",
  unknown:"bg-ink-800 text-ink-300 ring-ink-700",
};
function bytes(n:number|null|undefined) {
  if(n===null||n===undefined||!Number.isFinite(n))return "—";
  return (n/1024**3).toFixed(1)+" GiB";
}
function pct(n:number|null|undefined,total:number|null|undefined){
  return n!==null&&n!==undefined&&total&&total>0&&Number.isFinite(n)&&Number.isFinite(total)?Math.min(100,Math.max(0,100*n/total)):null;
}
function clock(iso:string|null|undefined) {
  if(!iso || !Number.isFinite(Date.parse(iso))) return "—";
  return new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/London",day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(iso));
}
function elapsed(ms:number|null|undefined){
  if(ms===null||ms===undefined||!Number.isFinite(ms))return "—";
  const sec=Math.max(0,Math.round(ms/1000));
  return sec<60?sec+"s":Math.floor(sec/60)+"m "+String(sec%60).padStart(2,"0")+"s";
}
function age(iso:string|undefined,now:number|null) {
  if (!iso||now===null) return iso?"Observed":"Awaiting first snapshot";
  return elapsed(Math.max(0,now-Date.parse(iso)))+" ago";
}
function statLabel(s:string|null|undefined){return (s||"unknown").replace(/_/g," ");}
function errorStatus(s:string|null|undefined){return ["error","failed","failure","timeout"].includes((s||"").toLowerCase());}
function Metric({label,value,percent,accent}:{label:string;value:string;percent:number|null;accent:string}){
  return <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-3">
    <p className="text-[10px] uppercase tracking-widest text-slate-400">{label}</p>
    <p className="mt-2 whitespace-nowrap font-mono text-sm font-semibold text-slate-100">{value}</p>
    <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-slate-800">
      {percent!==null && <div className="h-full rounded-full" style={{width:percent+"%",background:accent}}/>}
    </div>
  </div>;
}
function Sparkline({points,accent}:{points:number[];accent:string}) {
  const usable=points.filter(Number.isFinite);
  if(usable.length<2)return <p className="text-xs text-slate-500">More samples needed</p>;
  const w=140,h=28,max=Math.max(100,...usable);
  return <svg role="img" aria-label="CPU trend, measured samples" width={w} height={h} viewBox={`0 0 ${w} ${h}`}><polyline points={usable.map((p,i)=>`${i*w/(usable.length-1)},${h-p*h/max}`).join(" ")} fill="none" stroke={accent} strokeWidth="1.6"/></svg>;
}
export function SnapshotPanel() {
  // The provider owns the single snapshot poller; this panel renders the
  // stored observations it has and derives every figure from them.
  const snapshots=useSnapshots();
  const now=useNow();
  const snapshotError=useSnapshotError();
  const states=useLiveAgentStates();
  const agents=useAgents();
  // The real roster, in the order the API reports it.
  const fleet=useMemo(()=>agents.map(a=>({
    id:a.id,
    name:a.name||a.id,
    role:crew[a.id]?.role??"Agent",
    accent:crew[a.id]?.accent??"#94a3b8",
  })),[agents]);
  const {latest,series}=useMemo(()=>{
    const latest=new Map<string,SnapshotRecord>(),series=new Map<string,SnapshotRecord[]>();
    for(const s of snapshots){
      if(!latest.has(s.agentId))latest.set(s.agentId,s);
      const list=series.get(s.agentId)??[];list.push(s);series.set(s.agentId,list);
    }
    return{latest,series};
  },[snapshots]);
  const current=fleet.map(f=>latest.get(f.id));
  // Live state per agent, derived from the newest stored observation.
  // An agent with no observation at all is "unavailable", never "idle".
  const live=fleet.map(f=>states.get(f.id)??deriveLiveAgentState(undefined,now));
  const fresh=live.filter(s=>s.availability==="fresh");
  const active=fresh.reduce((n,s)=>n+s.runningCount,0);
  const enabled=fresh.reduce((n,s)=>n+s.enabledJobCount,0);
  const flagged=fresh.reduce((n,s)=>n+s.failedRunCount,0);
  const newest=current.filter((s):s is SnapshotRecord=>!!s).map(s=>s.collectedAt).sort().at(-1);
  return <section className="space-y-6">
    <div id="mc-overview" className="relative overflow-hidden rounded-3xl border border-indigo-500/25 bg-gradient-to-br from-slate-900 via-slate-950 to-indigo-950/50 p-5 shadow-2xl shadow-black/25 sm:p-8">
      <div aria-hidden className="absolute -right-32 -top-32 h-80 w-80 rounded-full bg-indigo-500/10 blur-3xl"/>
      <div className="relative flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[0.28em] text-sky-300">Fleet operations · Live telemetry</p>
          <h2 className="mt-2 text-3xl font-semibold tracking-tight text-white sm:text-4xl">Your crew, at a glance.</h2>
          <p className="mt-2 max-w-xl text-sm text-slate-400">One lightweight, read-only view of the agents the API reports. No model calls or bot modifications for monitoring.</p>
        </div>
        <div className="rounded-xl border border-slate-700/80 bg-slate-950/70 px-4 py-3 text-right">
          <p className="text-xs text-slate-400">Latest observation · UK</p>
          <p suppressHydrationWarning className="mt-1 font-mono text-sm font-medium text-sky-200">{newest?clock(newest):"Awaiting data"}</p>
        </div>
      </div>
      <div className="relative mt-7 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          {label:"Reachable / ready",value:`${fresh.length}/${fleet.length}`,note:"Fresh observations",color:"text-emerald-300"},
          {label:"Running jobs",value:fresh.length?String(active):"—",note:"Only fresh ready hosts",color:"text-sky-300"},
          {label:"Enabled jobs",value:fresh.length?String(enabled):"—",note:"Observed scheduler state",color:"text-indigo-300"},
          {label:"Last-run failures",value:fresh.length?String(flagged):"—",note:"Known failed last runs",color:flagged?"text-amber-300":"text-slate-100"},
        ].map(x=><div key={x.label} className="rounded-xl border border-slate-700/70 bg-slate-950/60 p-4">
          <p className="text-xs text-slate-400">{x.label}</p>
          <p className={`mt-2 text-3xl font-semibold tabular-nums ${x.color}`}>{x.value}</p>
          <p className="mt-1 text-[10px] text-slate-500">{x.note}</p>
        </div>)}
      </div>
      {snapshotError&&<p className="relative mt-4 text-xs text-amber-300">Refresh unavailable; displayed observations can become stale.</p>}
      {snapshots.length===0&&!snapshotError&&<p className="relative mt-4 text-xs text-amber-300">No observations received yet — the fleet state is unavailable, not idle.</p>}
    </div>
    <TokenCostPanel agents={fleet} latest={latest}/>
    <div id="mc-fleet" className="flex items-center justify-between gap-2">
      <div><h3 className="text-xl font-semibold text-slate-100">Agent fleet</h3><p className="mt-1 text-xs text-slate-400">Scheduler and host observations · seconds/minutes, not estimates</p></div>
      <span className="whitespace-nowrap rounded-full border border-slate-700 px-3 py-1.5 text-xs text-slate-400">{fleet.length} agents</span>
    </div>
    <div className="grid gap-5 lg:grid-cols-2">
      {fleet.map(f=>{
        const s=latest.get(f.id),jobs=s?.jobs??[],r=s?.resources;
        const state=states.get(f.id)??deriveLiveAgentState(undefined,now);
        const running=state.runningJobs;
        const upcoming=jobs.filter(j=>j.enabled&&j.nextRunAt).sort((a,b)=>Date.parse(a.nextRunAt!)-Date.parse(b.nextRunAt!))[0];
        const lastRun=jobs.filter(j=>j.lastRunAt).sort((a,b)=>Date.parse(b.lastRunAt!)-Date.parse(a.lastRunAt!))[0];
        const cpu=r?.cpuPercent??null;
        const history=(series.get(f.id)??[]).slice().reverse().map(x=>x.resources?.cpuPercent).filter((x):x is number=>typeof x==="number"&&Number.isFinite(x));
        const current=state.availability==="fresh";
        const sampled=s?.logs?.find(x=>x.category==="sample");
        const errors=s?.logs?.filter(x=>x.level==="ERROR").reduce((n,x)=>n+x.count,0)??0;
        const warns=s?.logs?.filter(x=>x.level==="WARN").reduce((n,x)=>n+x.count,0)??0;
        return <article key={f.id} className="relative overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/70 p-5 shadow-xl shadow-black/20 sm:p-6">
          <div aria-hidden className="absolute inset-x-0 top-0 h-1" style={{background:f.accent}}/>
          <div className="flex items-start justify-between gap-3">
            <div className="flex gap-3"><div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl border border-slate-700 text-xl font-bold" style={{color:f.accent,background:f.accent+"15"}}>{f.name[0]}</div>
              <div><h4 className="text-xl font-semibold text-white">{f.name}</h4><p className="text-xs text-slate-400">{f.role}</p><p className="mt-1 font-mono text-[10px] text-slate-500">{s?.hostname??"Awaiting observation"} · {s?.platform??"unknown"}</p></div>
            </div>
            <div className="text-right"><span className={`mc-pill ${tones[state.availability==="fresh"?"ok":state.availability]??tones.unknown}`}>{state.headline}</span><p suppressHydrationWarning className="mt-2 text-[10px] text-slate-500">{age(s?.collectedAt,now)}</p></div>
          </div>
          <div className="mt-5 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            <p className="text-[10px] uppercase tracking-wider text-slate-400">{current?"Current work":(state.availability==="stale"?"Last known (stale)":"Data unavailable")}</p>
            <p className="mt-1 text-sm font-medium text-slate-100">{state.detail}</p>
            {running.length>0&&<p className="mt-1 text-xs text-sky-300">{running.length} active · {running.map(j=>elapsed(j.activeDurationMs)).join(" / ")}</p>}
            <div className="mt-3 grid grid-cols-2 gap-3 border-t border-slate-800 pt-3">
              <div><p className="text-[10px] uppercase text-slate-500">Next scheduled</p><p className="mt-1 text-xs text-slate-200">{upcoming?.name??"—"}</p><p className="font-mono text-[10px] text-slate-400">{clock(upcoming?.nextRunAt)} UK</p></div>
              <div><p className="text-[10px] uppercase text-slate-500">Last completed run</p><p className="mt-1 text-xs text-slate-200">{lastRun?.name??"—"}</p><p className={`text-[11px] ${errorStatus(lastRun?.status)?"text-rose-300":"text-slate-400"}`}>{statLabel(lastRun?.status)} · {elapsed(lastRun?.lastDurationMs)}{lastRun?.lastRunAt?` · ${clock(lastRun.lastRunAt)} UK`:""}</p></div>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-3 gap-2">
            <Metric label="CPU" value={cpu===null?"—":cpu.toFixed(1)+"%"} percent={cpu} accent={f.accent}/>
            <Metric label="RAM used" value={bytes(r?.ramUsedBytes)} percent={pct(r?.ramUsedBytes,r?.ramTotalBytes)} accent={f.accent}/>
            <Metric label="Disk used" value={bytes(r?.diskUsedBytes)} percent={pct(r?.diskUsedBytes,r?.diskTotalBytes)} accent={f.accent}/>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div><p className="text-[10px] uppercase tracking-wider text-slate-500">CPU trend</p><Sparkline points={history} accent={f.accent}/></div>
            <div className="text-right text-xs text-slate-400"><p>Gateway: {state.gateway}</p><p>Token/cost: {s?.tokens?.usage?formatTokenCount(s.tokens.usage.day.tokens.total)+" tok · "+formatUsd(s.tokens.usage.day.cost.amount):s?.tokens?.totalTokens!=null?formatTokenCount(s.tokens.totalTokens):"not collected"}</p></div>
          </div>
          <div className="mt-4 rounded-lg border border-slate-800 px-3 py-2 text-xs text-slate-400">{sampled?<>Recent log sample · {sampled.count} lines · <span className={errors?"text-rose-300":"text-slate-400"}>{errors} errors</span> · <span className={warns?"text-amber-300":"text-slate-400"}>{warns} warnings</span></>:"Recent log sample unavailable"}</div>
          {s?.errorReason&&<p className="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-300">{s.errorReason}</p>}
          <details className="mt-5 rounded-xl border border-slate-800 bg-slate-950/50 text-xs">
            <summary className="cursor-pointer px-4 py-3 font-medium text-slate-100">{jobs.length} observed jobs · {running.length} running · {jobs.filter(j=>errorStatus(j.status)).length} last-run failures</summary>
            <div className="divide-y divide-slate-800 px-4 pb-2">
              {jobs.map(job=><div key={job.id} className="py-2.5">
                <div className="flex justify-between gap-4"><p className="font-medium text-slate-200">{job.name}</p><span className={errorStatus(job.status)?"shrink-0 text-rose-300":"shrink-0 text-slate-400"}>{statLabel(job.status)}</span></div>
                <p className="mt-1 text-[10px] text-slate-500">Last: {clock(job.lastRunAt)} · Next: {clock(job.nextRunAt)} UK · {job.running?"Active "+elapsed(job.activeDurationMs):"Duration "+elapsed(job.lastDurationMs)}</p>
              </div>)}
            </div>
          </details>
        </article>;
      })}
    </div>
    <p className="text-center text-xs text-slate-500">Passive snapshots roughly every minute. Unknown metrics are never shown as zero. Log counts are from a bounded recent sample, not the full day; costs are not inferred.</p>
  </section>;
}
