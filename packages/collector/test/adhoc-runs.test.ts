import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normaliseAdhocRuns } from "@openclaw-mc/shared";
import { parseCronEnvelope } from "../src/sources/cron-sqlite.js";
import { parseRemoteEnvelope } from "../src/sources/ssh-source.js";
import { projectSnapshot } from "../src/allowlist.js";

const NOW=Date.parse("2026-12-30T12:00:00Z");
const report={source:"agent-run-receipts",readAtMs:NOW,windowHours:24,truncated:false,runs:[
  {id:"abcdef0123456789",label:"Finance · review",state:"running",outcome:"succeeded",startedAtMs:NOW-2000,endedAtMs:NOW-1000,rawPrompt:"SECRET"},
  {id:"0123456789abcdef",label:"alice@example.com 1234",state:"completed",outcome:"timed_out",startedAtMs:NOW-2000,endedAtMs:NOW-1000,sessionKey:"SECRET"},
]};
describe("ad hoc receipt collection",()=>{
  it("uses an identical bounded Python block and passes read-only SQLite fixtures",()=>{
    const py=new URL("../python/adhoc_runs_readonly.py",import.meta.url);
    const remote=new URL("../python/remote_snapshot_readonly.py",import.meta.url);
    const block=(f:URL)=>readFileSync(f,"utf8").split("# ADHOC_SHARED_BEGIN")[1].split("# ADHOC_SHARED_END")[0];
    expect(block(py)).toBe(block(remote));
    const result=execFileSync("python3",[fileURLToPath(new URL("./adhoc_fixture.py",import.meta.url))],{encoding:"utf8",timeout:10000,env:{...process.env,PYTHONDONTWRITEBYTECODE:"1"}});
    expect(result).toContain("PASS ad hoc SQLite fixtures");
  });
  it("accepts every fixed descriptive Python title and no arbitrary description",()=>{
    const script=fileURLToPath(new URL("../python/adhoc_runs_readonly.py",import.meta.url));
    const titles=JSON.parse(execFileSync("python3",["-c","import runpy,json,sys; d=runpy.run_path(sys.argv[1]); print(json.dumps(sorted(set(r[2] for r in d['ADHOC_DESCRIPTIVE_TITLES']) | set(r[1] for r in d['ADHOC_ROLE_TITLES']))))",script],{encoding:"utf8"})) as string[];
    expect(titles.length).toBeGreaterThan(40);
    for(const title of titles) {
      expect(normaliseAdhocRuns({...report,runs:[{...report.runs[0],label:title}]})?.runs[0]?.label).toBe(title);
    }
    expect(normaliseAdhocRuns({...report,runs:[{...report.runs[0],label:"Finance · Import subscription evidence private-token"}]})?.runs[0]?.label).toBe("Orion ad hoc task");
  });
  it("projects only fixed labels and recomputes states from native receipts",()=>{
    const value=normaliseAdhocRuns(report)!;
    expect(value.runs[0]).toMatchObject({label:"Finance · review",state:"completed",outcome:"succeeded"});
    expect(value.runs[1]).toMatchObject({label:"Orion ad hoc task",state:"blocked",outcome:"timed_out"});
    expect(JSON.stringify(value)).not.toMatch(/alice|SECRET|sessionKey/);
    expect(normaliseAdhocRuns({...report,runs:[{...report.runs[0],id:"raw-native-run-id"}]})?.runs).toHaveLength(0);
    expect(normaliseAdhocRuns(null)).toBeNull();
  });
  it("passes metadata through both existing envelopes and snapshot allowlist, with no new fields on old input",()=>{
    const local=parseCronEnvelope(JSON.stringify({ok:true,rows:[],readAtMs:NOW,adhocRuns:report}),100000,NOW);
    const remote=parseRemoteEnvelope(JSON.stringify({ok:true,jobs:[],readAtMs:NOW,adhocRuns:report}),100000,NOW);
    expect(local.adhocRuns).toEqual(remote.adhocRuns);
    expect(projectSnapshot({agentId:"fixture",adhocRuns:report}).adhocRuns).toEqual(local.adhocRuns);
    expect(parseCronEnvelope(JSON.stringify({ok:true,rows:[],readAtMs:NOW}),10000,NOW).adhocRuns).toBeUndefined();
  });
});
