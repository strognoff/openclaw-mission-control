import {describe,it,expect} from "vitest";
import {EilikFeed,allowed,validatedBind} from "./eilik-feed.js";
import type {AgentSnapshot} from "@openclaw-mc/shared";
const NOW=1798644000;
const IDS=["rod","quinn","nova","jarvis"];
const job=(s:string,t:number,name="Daily production")=>({id:"job-secret-private",name,enabled:true,running:false,status:s,lastRunAt:new Date(t*1000).toISOString()});
function snap(id:string,t:number,jobs:unknown[]=[],gw="ready",health="ok"){
 return {agentId:id,collectedAt:new Date(t*1000).toISOString(),health, gateway:{ready:gw==="ready",status:gw},jobs,task:"SECRET",logs:[{message:"PRIVATE"}]} as unknown as AgentSnapshot;
}
describe("Eilik cache projection",()=>{
 it("first full baseline silent; no raw fields, only four bots",()=>{
  const f=new EilikFeed(()=>NOW);IDS.forEach(id=>f.observe(snap(id,NOW,[job("error",NOW-60)])));
  f.observe(snap("unexpected",NOW));
  const v=f.view()!;expect(v.bots).toHaveLength(4);expect(v.events).toEqual([]);
  expect(JSON.stringify(v)).not.toMatch(/SECRET|PRIVATE|job-secret|Daily production/);
 });
 it("new failure and recovery are once; never claims publication",()=>{
  let n=NOW;const f=new EilikFeed(()=>n);IDS.forEach(id=>f.observe(snap(id,n,[job("ok",n-30)])));
  n+=60;f.observe(snap("rod",n,[job("error",n-10)]));expect(f.view()!.events[0].transition).toBe("blocked");
  f.observe(snap("rod",n,[job("error",n-10)]));expect(f.view()!.events).toHaveLength(1);
  n+=60;f.observe(snap("rod",n,[job("ok",n-5)]));expect(f.view()!.events.map(e=>e.transition)).toEqual(["blocked","recovered"]);
  expect(JSON.stringify(f.view())).not.toMatch(/published|job-secret/);
 });
 it("suppresses routine, running and retrospective failures",()=>{
  let n=NOW;const f=new EilikFeed(()=>n);IDS.forEach(id=>f.observe(snap(id,n,[job("ok",n-20,"heartbeat-main")])));
  n+=30;f.observe(snap("rod",n,[job("error",n-5,"heartbeat-main")]));expect(f.view()!.events).toHaveLength(0);
  n+=30;f.observe(snap("rod",n,[{...job("error",n-10),running:true}]));expect(f.view()!.events).toHaveLength(0);
 });
 it("never says source unreachable means bot offline, and stale/incomplete feed unavailable",()=>{
  let n=NOW;const f=new EilikFeed(()=>n);f.observe(snap("nova",n));expect(f.view()).toBeNull();
  IDS.forEach(id=>f.observe(snap(id,n))); f.markUnknown("rod");expect(f.view()!.bots.find(b=>b?.id==="rod")?.health).toBe("unknown");expect(f.view()!.events).toHaveLength(0);
  n+=181;expect(f.view()).toBeNull();
 });
 it("explicit gateway transition only",()=>{
  let n=NOW;const f=new EilikFeed(()=>n);IDS.forEach(id=>f.observe(snap(id,n)));
  n+=60;f.observe(snap("rod",n,[],"degraded"));expect(f.view()!.events[0].transition).toBe("blocked");
 });
 it("private socket peer exact, GET exact path, not forwarded or query; no wildcard binding",()=>{
  expect(allowed("GET","/eilik-status","100.64.1.2","100.64.1.2")).toBe(true);
  for(const [m,p,r] of [["POST","/eilik-status","100.64.1.2"],["GET","/eilik-status?token=x","100.64.1.2"],["GET","/v1/agents","100.64.1.2"],["GET","/eilik-status","100.64.1.3"]])expect(allowed(m,p,r,"100.64.1.2")).toBe(false);
  expect(()=>validatedBind("0.0.0.0","100.64.1.2")).toThrow();
  expect(()=>validatedBind("100.64.1.2","100.64.1.2")).toThrow();
 });
});
