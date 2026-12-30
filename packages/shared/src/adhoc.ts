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
const SAFE_LABELS = new Set(["Orion ad hoc task", ...CATEGORIES,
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
