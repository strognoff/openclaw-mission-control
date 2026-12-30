import { describe,expect,it } from "vitest";
import type { SnapshotRecord } from "@openclaw-mc/shared";
import { deriveAdhocActivity, adhocForLane, mergeLaneActivity } from "@/lib/adhoc-activity";
const NOW=Date.parse("2026-12-30T12:00:00Z");
function snap(agentId:string,readAt=NOW,health="ok",outcome="succeeded"): SnapshotRecord {
  return {agentId,name:agentId,collectedAt:new Date(readAt).toISOString(),health,
    adhocRuns:{source:"agent-run-receipts",readAtMs:readAt,windowHours:24,truncated:false,runs:[
      {id:"abcdef0123456789",label:"Mission Control · review",state:"completed",outcome,startedAtMs:readAt-2000,endedAtMs:outcome==="started"?null:readAt-1000}
    ]}} as SnapshotRecord;
}
describe("ad hoc activity",()=>{
 it("shows separate unique runtime receipts for all four bots, using latest snapshot",()=>{
  const result=deriveAdhocActivity(["a","b","c","d"].map(x=>snap(x)),NOW);
  expect(result.cards).toHaveLength(4);expect(new Set(result.cards.map(c=>c.key)).size).toBe(4);
  expect(result.cards.every(c=>c.state==="completed")).toBe(true);
  expect(deriveAdhocActivity([snap("a",NOW-1000),snap("a")],NOW).cards).toHaveLength(1);
 });
 it("treats stale, timeout and missing data honestly",()=>{
  const old={...snap("a",NOW-3600000,"stale"), jobs:[]} as SnapshotRecord;
  const missing={...snap("b"),adhocRuns:undefined};
  const result=deriveAdhocActivity([old,missing,snap("c",NOW,"ok","timed_out"),snap("d",NOW,"ok","started")],NOW);
  expect(result.cards.map(c=>[c.agentId,c.state])).toEqual([["a","unknown"],["c","blocked"],["d","running"]]);
  expect(result.unavailable).toEqual(["b"]);
 });
});

it("merges the four runtime states into existing lanes without touching scheduled or cron totals",()=>{
 const result=deriveAdhocActivity([snap("a",NOW,"ok","started"),snap("b"),snap("c",NOW,"ok","timed_out"),snap("d",NOW-3600000,"stale")],NOW);
 expect(adhocForLane(result.cards,"scheduled")).toEqual([]);
 expect(["running","completed","failed","unknown"].map(id=>adhocForLane(result.cards,id as any).length)).toEqual([1,1,1,1]);
 const cron=[{startedAt:new Date(NOW-10000).toISOString(),observedAt:new Date(NOW).toISOString()}] as any;
 expect(mergeLaneActivity(cron,result.cards,"running").map(x=>x.kind)).toEqual(["cron","adhoc"]);
 expect(mergeLaneActivity(cron,result.cards,"scheduled").map(x=>x.kind)).toEqual(["cron"]);
 expect(cron).toHaveLength(1);
});
