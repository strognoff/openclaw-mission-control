/** Minimal, optional Eilik feed of existing collector observations; no extra polls. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AgentSnapshot, JobSummary } from "@openclaw-mc/shared";
import { isLiteralCgnatAddress } from "@openclaw-mc/collector";

export const EILIK_BOTS = ["jarvis","nova","quinn","rod"] as const;
type BotId = typeof EILIK_BOTS[number];
type Health = "healthy"|"degraded"|"blocked"|"unknown";
type Transition = "blocked"|"recovered";
type Bot = {id:BotId;health:Health;status:Health;collected_at:number};
type Event = {bot_id:BotId;transition:Transition;event_id:string;occurred_at:number;status:Transition};
type Known = {bot:Bot;gateway:"ready"|"not_ready"|"unknown";jobs:Map<string,{failed:boolean;last:string}>};
const MAX_AGE=180, EVENT_AGE=600, MAX_EVENTS=32, MAX_JOBS=256;
const isBot=(v:string):v is BotId => (EILIK_BOTS as readonly string[]).includes(v);
const epoch=(v:string)=>Date.parse(v)/1000;
const finite=(v:number)=>Number.isFinite(v);
const quiet=/\b(?:heartbeat|watchdog|keepalive|maintenance|cleanup|poller|monitor|memory.check|retry|backup)\b/i;
const important=(j:JobSummary)=>j.enabled&&!j.running&&!!j.lastRunAt&&finite(epoch(j.lastRunAt))&&(!quiet.test(j.name)||/daily finance update|weekly finance review|big dino pt-br reuse/i.test(j.name));
const failure=(s:string|null)=>["error","failed","blocked","timeout"].includes((s??"").toLowerCase());
const success=(s:string|null)=>["ok","succeeded","success","completed"].includes((s??"").toLowerCase());

export class EilikFeed {
  private known=new Map<BotId,Known>();
  private events:Event[]=[];
  constructor(private readonly clock=()=>Date.now()/1000){}
  markUnknown(id:string) {
    if(!isBot(id))return;
    const now=this.clock();
    this.known.set(id,{bot:{id,health:"unknown",status:"unknown",collected_at:now},gateway:"unknown",jobs:new Map()});
  }
  private add(id:BotId,transition:Transition,key:string,observed:number) {
    const event_id=createHash("sha256").update(id+"|"+transition+"|"+key).digest("hex");
    if(this.events.some(e=>e.event_id===event_id))return;
    this.events.push({bot_id:id,transition,event_id,occurred_at:observed,status:transition});
    this.events=this.events.filter(e=>observed-e.occurred_at<=EVENT_AGE).slice(-MAX_EVENTS);
  }
  observe(s:AgentSnapshot) {
    const id=s.agentId;
    if(!isBot(id))return;
    const now=this.clock(), at=epoch(s.collectedAt);
    if(!finite(at)||at>now+5||now-at>MAX_AGE||s.health!=="ok"){this.markUnknown(id);return;}
    const prior=this.known.get(id);
    if(prior&&at<prior.bot.collected_at)return;
    const comparable=prior&&prior.bot.health!=="unknown"&&at-prior.bot.collected_at<=MAX_AGE?prior:undefined;
    const gateway=s.gateway?.ready===true&&s.gateway.status==="ready"?"ready":
      (s.gateway?.ready===false||["degraded","unreachable"].includes(s.gateway?.status??""))?"not_ready":"unknown";
    const jobs=new Map<string,{failed:boolean;last:string}>();
    for(const j of s.jobs.slice(0,MAX_JOBS)) {
      // An in-flight run does not overwrite known last completed evidence.
      if(j.running&&j.enabled){const old=comparable?.jobs.get(j.id);if(old)jobs.set(j.id,old);continue;}
      if(!important(j)||(!failure(j.status)&&!success(j.status)))continue;
      const current={failed:failure(j.status),last:j.lastRunAt!};
      jobs.set(j.id,current);
      const old=comparable?.jobs.get(j.id);
      if(old&&epoch(current.last)>epoch(old.last)&&current.failed!==old.failed)
        this.add(id,current.failed?"blocked":"recovered","job:"+j.id+"|"+current.last,now);
    }
    if(comparable&&gateway!=="unknown"&&comparable.gateway!=="unknown"&&gateway!==comparable.gateway)
      this.add(id,gateway==="ready"?"recovered":"blocked","gateway|"+s.collectedAt,now);
    const health:Health=gateway==="not_ready"?"degraded":[...jobs.values()].some(j=>j.failed)?"blocked":gateway==="ready"?"healthy":"unknown";
    this.known.set(id,{bot:{id,health,status:health,collected_at:Math.min(at,now)},gateway,jobs});
  }
  view() {
    const now=this.clock();
    const bots=EILIK_BOTS.map(id=>this.known.get(id)?.bot);
    if(bots.some(b=>!b||now-b.collected_at>MAX_AGE))return null;
    this.events=this.events.filter(e=>e.occurred_at<=now&&now-e.occurred_at<=EVENT_AGE).slice(-MAX_EVENTS);
    return {version:1,generated_at:now,bots,events:this.events};
  }
}
export function allowed(method:string|undefined,path:string|undefined,remote:string|undefined,peer:string) {
  return method==="GET"&&path==="/eilik-status"&&remote===peer;
}
export function validatedBind(host:string,peer:string) {
  if(!isLiteralCgnatAddress(host)||!isLiteralCgnatAddress(peer)||host===peer)throw Error("invalid tailnet feed config");
  return {host,peer};
}
/** Only a literal, private, separately bound tailnet endpoint. No proxy/auth bypass. */
export async function startEilikServer(host:string,peer:string,feed:EilikFeed,port=8795) {
  validatedBind(host,peer);
  const server=createServer({requestTimeout:4000,headersTimeout:3000,keepAliveTimeout:1000,maxHeaderSize:4096},(req,res)=>{
    // Socket peer is authenticated by Tailscale/WireGuard; forwarded headers ignored.
    const good=allowed(req.method,req.url,req.socket.remoteAddress,peer);
    const view=good?feed.view():null;
    res.writeHead(good?(view?200:503):403,{"content-type":"application/json","cache-control":"no-store","connection":"close"});
    res.end(JSON.stringify(view??{error:good?"unavailable":"forbidden"}));
  });
  server.maxConnections=4;
  server.maxRequestsPerSocket=1;
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(port,host,()=>{server.removeListener("error",reject);resolve();});});
  return {close:()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();})};
}
