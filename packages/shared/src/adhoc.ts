/** Bounded, revalidated native run-receipt metadata, never task payloads. */
export type AdhocState = "running" | "completed" | "blocked" | "unknown";
export type AdhocOutcome = "started" | "succeeded" | "failed" | "timed_out" | "cancelled" | "unknown";
export interface AdhocRun {
  id: string; // opaque digest, never native run or session ID
  label: string;
  state: AdhocState;
  outcome: AdhocOutcome;
  startedAtMs: number;
  endedAtMs: number | null;
}
export interface AdhocRuns {
  source: "agent-run-receipts";
  readAtMs: number;
  windowHours: 24;
  truncated: boolean;
  runs: AdhocRun[];
}

const CATEGORIES = ["Mission Control","LinkedIn","Dark Brief","Positive Vibes","Big Dino","Finance","Cleanup","Analytics","Heartbeat"];
const ACTIONS = ["recovery","repair","deployment","review","audit","check","delivery","maintenance","sync","fullscreen","schedule","ad hoc","layout","preflight","report","source check","video","authentication","usage","validation"];
const DESCRIPTIVE_TITLES = [
  "Analytics · Improve competitor comparison",
  "Analytics · Improve daily analytics email",
  "Backup · Back up bot configuration",
  "Backup · Repair backup splitting",
  "Backup · Verify local backups",
  "Backup · Work on bot backups",
  "Big Dino · Audit Truck schedule",
  "Big Dino · Check Portuguese reuse",
  "Big Dino · Check local Portuguese Truck source",
  "Big Dino · Improve Friends episode story",
  "Big Dino · Improve Truck race story",
  "Big Dino · Improve episode opening",
  "Big Dino · Improve episode story",
  "Big Dino · Improve story playbook",
  "Big Dino · Improve theme selection",
  "Big Dino · Register public master source",
  "Big Dino · Research episode themes",
  "Big Dino · Review Friends episode scenes",
  "Big Dino · Review Truck cover",
  "Big Dino · Review Truck race scenes",
  "Big Dino · Review Truck scheduling",
  "Big Dino · Review Truck thumbnail and schedule",
  "Big Dino · Review episode thumbnail",
  "Big Dino · Sync theme changes",
  "Big Dino · Validate Portuguese Truck source contract",
  "Big Dino · Verify Truck cover",
  "Big Dino · Verify episode upload",
  "Big Dino · Verify private Truck upload",
  "Cleanup · Verify workspace cleanup audit",
  "Configuration · Review bot configuration",
  "Configuration · Update bot configuration",
  "Dark Brief · Improve trending topic selection",
  "Dark Brief · Improve visual review",
  "Dark Brief · Recover video pipeline",
  "Dark Brief · Repair video pipeline",
  "Dark Brief · Verify credible news sources",
  "Dark Brief · Verify video publication",
  "Deploy theme selector update",
  "Deploy theme update",
  "Finance · Build isolated app",
  "Finance · Complete app authentication",
  "Finance · Configure private app path",
  "Finance · Import Amex statement",
  "Finance · Import evidence",
  "Finance · Import subscription evidence",
  "Finance · Improve transaction search",
  "Finance · Integrate finance ledger",
  "Finance · Prepare production launcher",
  "Finance · Prepare secure staging",
  "Finance · Reconcile finance records",
  "Finance · Review private finance routing",
  "Finance · Review receipt preview",
  "Finance · Run app smoke checks",
  "Finance · Test app authentication",
  "Finance · Test protected app",
  "Finance · Validate app fixtures",
  "Finance · Validate protected app authentication",
  "Finance · Validate transaction totals",
  "Finance · Work on finance ledger",
  "Fleet · Prepare briefing",
  "Fleet · Prepare daily report",
  "Fleet · Review health report",
  "Heartbeat · Review maintenance collision",
  "Heartbeat · Review runtime checklist",
  "LinkedIn · Deploy publication workflow",
  "LinkedIn · Improve publisher fallback",
  "LinkedIn · Publish daily update",
  "LinkedIn · Reconcile delivery receipts",
  "LinkedIn · Recover daily news video",
  "LinkedIn · Repair post editor",
  "LinkedIn · Repair publication workflow",
  "LinkedIn · Review video hero image",
  "LinkedIn · Validate news freshness gate",
  "LinkedIn · Validate render preflight",
  "LinkedIn · Verify caption delivery",
  "LinkedIn · Verify source roundup",
  "Mission Control · Add fullscreen Kanban",
  "Mission Control · Fix Jarvis ad hoc compatibility",
  "Mission Control · Fix legacy audit index",
  "Mission Control · Improve responsive dashboard",
  "Mission Control · Improve task descriptions",
  "Mission Control · Improve token and cost reporting",
  "Mission Control · Integrate ad hoc cards",
  "Mission Control · Merge ad hoc cards into Kanban",
  "Mission Control · Prepare dashboard build",
  "Mission Control · Prepare dashboard deployment",
  "Mission Control · Refine Kanban board",
  "Mission Control · Refine upcoming job display",
  "Mission Control · Show next scheduled job per bot",
  "Mission Control · Validate dashboard authentication",
  "Mission Control · Work on Kanban display",
  "Nova · Deploy bot update",
  "Nova · Work on bot schema",
  "Positive Vibes · Improve trending topic selection",
  "Positive Vibes · Recover video pipeline",
  "Positive Vibes · Repair video pipeline",
  "Positive Vibes · Review video visuals",
  "Positive Vibes · Verify news sources",
];
const SAFE_LABELS = new Set(["Orion ad hoc task", ...CATEGORIES, ...DESCRIPTIVE_TITLES,
  ...CATEGORIES.flatMap(category => ACTIONS.map(action => `${category} · ${action}`))]);
const OUTCOMES = new Set<AdhocOutcome>(["started","succeeded","failed","timed_out","cancelled","unknown"]);
const DAY = 24 * 3600 * 1000;
export const ADHOC_FRESH_MS = 30 * 60 * 1000;
export const ADHOC_MAX_RUNS = 40;
function obj(value: unknown): value is Record<string,unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function ms(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

/** Shared fail-closed projector, used on collector and API ingress/egress. */
export function normaliseAdhocRuns(value: unknown): AdhocRuns | null {
  if (!obj(value) || value.source !== "agent-run-receipts" ||
      !ms(value.readAtMs) || value.windowHours !== 24 || !Array.isArray(value.runs)) return null;
  const readAtMs = value.readAtMs;
  const runs: AdhocRun[] = [];
  const ids = new Set<string>();
  for (const row of value.runs.slice(0,ADHOC_MAX_RUNS)) {
    if (!obj(row) || typeof row.id !== "string" || !/^[0-9a-f]{16}$/.test(row.id) ||
        ids.has(row.id) || !ms(row.startedAtMs) || row.startedAtMs < readAtMs-DAY || row.startedAtMs > readAtMs ||
        !OUTCOMES.has(row.outcome as AdhocOutcome)) continue;
    const outcome = row.outcome as AdhocOutcome;
    const start = row.startedAtMs;
    const end = row.endedAtMs;
    if (outcome === "started" ? end !== null : !ms(end) || end<start || end>readAtMs) continue;
    ids.add(row.id);
    const state = outcome === "succeeded" ? "completed" : outcome === "failed" || outcome === "timed_out" ? "blocked"
      : outcome === "started" && readAtMs-start<=ADHOC_FRESH_MS ? "running" : "unknown";
    runs.push({id:row.id,label:typeof row.label==="string" && SAFE_LABELS.has(row.label)?row.label:"Orion ad hoc task",
      state,outcome,startedAtMs:start,endedAtMs:ms(end)?end:null});
  }
  return {source:"agent-run-receipts",readAtMs,windowHours:24,
    truncated:value.truncated===true || value.runs.length>ADHOC_MAX_RUNS,runs};
}
