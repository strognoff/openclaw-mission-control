import {describe,it,expect,vi} from "vitest";
import {SshSource, buildSshArgv, hostKeyFingerprint, verifyHostKeyPin, parseRemoteEnvelope, mapRemoteGateway} from "../src/sources/ssh-source.js";
const now=Date.now();
const blob=Buffer.from("fixture-ed25519-key").toString("base64");
const pin=hostKeyFingerprint(blob)!;
const host={id:"rod",name:"Rod",address:"100.64.0.1",user:"fixture",hostKeyFingerprint:pin,credentialId:"ssh-rod"};
const kh=host.address+" ssh-ed25519 "+blob;
const fixed = JSON.stringify({ok:true, readAtMs:now, hostname:"fixture",platform:"linux",jobs:[],gateway:{observed:true,ready:true,coreReady:null},resources:{},error:null});
function source(text=fixed,known=kh) {
  const transport=vi.fn(async(_request: import("../src/sources/ssh-source.js").SshExecRequest)=>({code:0,stdout:text,stderr:"private secret",timedOut:false,truncated:false}));
  return {transport, s:new SshSource({host,transport,credentialsDirectory:"/run/credentials/fixture",readKnownHosts:async()=>known,readScript:async()=>"fixture readonly script",statFile:async()=>({uid:0,mode:0o755})})};
}
describe("bounded SSH source",()=>{
 it("requires exact literal address, fixed identity and credential id",()=>{
   expect(()=>new SshSource({host:{...host,address:"bot.ts.net"}})).toThrow();
   expect(()=>new SshSource({host:{...host,id:"other"}})).toThrow();
   expect(()=>new SshSource({host:{...host,credentialId:"api-key"}})).toThrow();
 });
 it("pins exactly one ed25519 key",()=>{
   expect(verifyHostKeyPin(kh,host.address,22,pin).ok).toBe(true);
   expect(verifyHostKeyPin(kh+"\n"+kh,host.address,22,pin).ok).toBe(false);
   expect(verifyHostKeyPin(kh.replace("ssh-ed25519","ssh-rsa"),host.address,22,pin).ok).toBe(false);
 });
 it("never connects on pin mismatch",async()=>{
   const {s,transport}=source(fixed,kh.replace(blob,"YmFk"));
   await expect(s.poll({now,signal:new AbortController().signal})).rejects.toThrow();
   expect(transport).not.toHaveBeenCalled();
 });
 it("uses only fixed remote command and credential identifier",async()=>{
   const {s,transport}=source();
   const snap=await s.poll({now,signal:new AbortController().signal});
   expect(snap.status).toBe("IDLE");
   expect(snap.gateway?.coreReady).toBeNull();
   const arg=transport.mock.calls[0]![0] as any;
   expect(arg.argv.at(-1)).toBe("python3 -");
   expect(arg.argv).toContain("NumberOfPasswordPrompts=1");
   expect(arg.argv).toContain("StrictHostKeyChecking=yes");
   expect(arg.argv).toContain("ForwardAgent=no");
   expect(arg.env.MC_SSH_CREDENTIAL_ID).toBe("ssh-rod");
   expect(Object.keys(arg.env)).not.toContain("MC_ADMIN_KEY");
   expect(JSON.stringify(snap)).not.toContain("private secret");
 });
 it("rejects stale and malformed snapshots, redacts remote errors",()=>{
   expect(parseRemoteEnvelope(JSON.stringify({ok:true,readAtMs:now-121000,jobs:[]}),4096,now).ok).toBe(false);
   expect(parseRemoteEnvelope(JSON.stringify({ok:true,readAtMs:now}),4096,now).ok).toBe(false);
   const p=parseRemoteEnvelope(JSON.stringify({ok:false,readAtMs:now,jobs:[],error:"secret fixture"}),4096,now);
   expect(p.error).not.toContain("secret fixture");
   expect(mapRemoteGateway({observed:true,ready:true,coreReady:false})?.status).toBe("degraded");
 });
});
