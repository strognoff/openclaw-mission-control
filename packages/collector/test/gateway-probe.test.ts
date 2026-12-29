import { describe, it, expect } from "vitest";
import { GatewayProbe, parseSystemdShow, parseProcStat } from "../src/sources/gateway-probe.js";
const unit = async () => "ActiveState=active\nSubState=running\nMainPID=0\nNRestarts=2";
describe("passive gateway/readiness", () => {
  it("makes one bounded loopback GET with no credentials or redirects", async () => {
    const calls:string[]=[];
    const probe = new GatewayProbe({run:unit,fetchImpl:async(url,init)=>{
      calls.push(String(url)); expect(init?.method).toBe("GET");expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      return new Response(JSON.stringify({ready:true,coreReady:true}),{status:200});
    }});
    expect((await probe.read()).summary.status).toBe("ready");
    expect(calls).toEqual(["http://127.0.0.1:18789/readyz"]);
  });
  it("does not confuse liveness with readiness",async()=>{
    const probe=new GatewayProbe({run:unit,fetchImpl:async(url)=>String(url).endsWith("readyz")?new Response("unavailable",{status:503}):new Response('{"ok":true,"status":"live"}')});
    expect((await probe.read()).summary.status).toBe("unknown");
  });
  it("reports unreachable and never green if both GETs fail", async()=>{
    const probe=new GatewayProbe({run:unit,fetchImpl:async()=>{throw Error("unavailable")}});
    expect((await probe.read()).summary.status).toBe("unreachable");
  });
  it("refuses outbound hosts and arbitrary URL paths",async()=>{
    let count=0;const fetchImpl=async()=>{count++;return new Response("{}")};
    await new GatewayProbe({host:"example.com",run:unit,fetchImpl}).read();
    expect(count).toBe(0);
    await new GatewayProbe({readyzPath:"/other",healthPath:"/other",run:unit,fetchImpl}).read();
    expect(count).toBe(0);
  });
  it("honors negative readiness and parses numeric OS fields",async()=>{
    const probe=new GatewayProbe({run:unit,fetchImpl:async()=>new Response('{"ready":false,"coreReady":true}')});
    expect((await probe.read()).summary.status).toBe("degraded");
    expect(parseSystemdShow(await unit()).restarts).toBe(2);
    expect(parseProcStat("1 (test) S "+Array(30).fill("1").join(" ")).utimeTicks).toBe(1);
  });
});
