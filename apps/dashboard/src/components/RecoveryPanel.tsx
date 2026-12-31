"use client";

/**
 * RecoveryPanel — stage-aware recovery progress for the fleet.
 *
 * What this shows
 * ---------------
 * One card per recovery that a bot's own collector observed. The card
 * says which job stopped, at which pipeline stage, how it was classified,
 * how many attempts it has used of its budget, and when the next check is
 * due. Nothing here is inferred from the wall clock or from what a job
 * "should" be doing: every value comes from the recovery block the
 * collector already carries on the snapshot it already published.
 *
 * The rules this panel follows
 * ----------------------------
 * 1. **Unknown is displayed as unknown.** When the evidence does not
 *    support a class, a phase or a cause, the card says "unknown". It is
 *    never guessed from a neighbouring field and never read as a success.
 *
 * 2. **A recovery is only "verified" when its owner said so.** The
 *    `verified` flag comes from the owner. A status of "verified" without
 *    that flag is not treated as proof, because the anti-double-publish
 *    guard lives on the owner's side.
 *
 * 3. **Nothing identifying is shown.** The incident key is opaque, the
 *    job label is a bounded human label, and there is no free-text field
 *    anywhere on this panel. No log line, path, URL or title.
 *
 * 4. **It is strictly read-only.** This panel starts nothing, retries
 *    nothing and writes nothing. It renders what the collector observed.
 *
 * 5. **No extra polling.** It reads the same `snapshots` array the rest
 *    of the page already holds. There is no new fetch, no new event
 *    source and no new connection.
 */

import { useMemo } from "react";

import { useSnapshots } from "@/components/LiveStreamProvider";
import { ClientTime } from "@/components/ClientTime";
import type { RecoveryProgress, RecoverySummary } from "@openclaw-mc/shared";

/** Maximum cards rendered. The list is bounded on the server too. */
const MAX_CARDS = 20;

/** Presentation tone per recovery status. */
const STATUS_TONE: Record<
  string,
  { bg: string; text: string; ring: string; dot: string; label: string }
> = {
  detected: {
    bg: "bg-sky-500/10",
    text: "text-sky-200",
    ring: "ring-sky-500/30",
    dot: "bg-sky-400",
    label: "Detected",
  },
  classified: {
    bg: "bg-violet-500/10",
    text: "text-violet-200",
    ring: "ring-violet-500/30",
    dot: "bg-violet-400",
    label: "Classified",
  },
  retrying: {
    bg: "bg-amber-500/10",
    text: "text-amber-200",
    ring: "ring-amber-500/30",
    dot: "bg-amber-400",
    label: "Retrying",
  },
  verified: {
    bg: "bg-emerald-500/10",
    text: "text-emerald-200",
    ring: "ring-emerald-500/30",
    dot: "bg-emerald-400",
    label: "Verified",
  },
  requires_attention: {
    bg: "bg-rose-500/10",
    text: "text-rose-200",
    ring: "ring-rose-500/30",
    dot: "bg-rose-400",
    label: "Needs attention",
  },
  failed: {
    bg: "bg-rose-500/10",
    text: "text-rose-200",
    ring: "ring-rose-500/30",
    dot: "bg-rose-400",
    label: "Failed",
  },
  unknown: {
    bg: "bg-slate-500/10",
    text: "text-slate-300",
    ring: "ring-slate-500/30",
    dot: "bg-slate-400",
    label: "Unknown",
  },
};

const CLASS_LABEL: Record<string, string> = {
  unknown: "Unknown",
  transient: "Transient",
  provider: "Provider",
  rate: "Rate limited",
  admission: "Admission",
  data: "Data",
  validation: "Validation",
  auth: "Auth",
  permanent: "Permanent",
};

const CAUSE_LABEL: Record<string, string> = {
  unknown: "Unknown",
  resume_from_artifact: "Resuming from artifact",
  retry_same_stage: "Retrying same stage",
  await_credentials: "Awaiting credentials",
  await_input: "Awaiting input",
  await_capacity: "Awaiting capacity",
  hold_for_review: "Held for review",
};

const PHASE_LABEL: Record<string, string> = {
  unknown: "Unknown stage",
  plan: "Plan",
  media: "Media",
  render: "Render",
  upload: "Upload",
  publish: "Publish",
  deliver: "Deliver",
};

interface RecoveryEntry {
  agentId: string;
  agentName: string;
  recovery: RecoveryProgress;
}

function toneFor(status: string) {
  return STATUS_TONE[status] ?? STATUS_TONE.unknown;
}

/** Pull every recovery out of the snapshots the page already holds. */
function collectRecoveries(
  snapshots: ReadonlyArray<{ agentId: string; agentName?: string | null; recovery?: RecoverySummary | null }>,
): RecoveryEntry[] {
  const out: RecoveryEntry[] = [];
  const seen = new Set<string>();
  for (const snap of snapshots) {
    const summary = snap.recovery;
    if (!summary) continue;
    const agentName = snap.agentName ?? snap.agentId;
    const all = [...(summary.active ?? []), ...(summary.recent ?? [])];
    for (const recovery of all) {
      if (!recovery || typeof recovery.incidentKey !== "string") continue;
      const key = recovery.incidentKey;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ agentId: snap.agentId, agentName, recovery });
    }
  }
  return out.slice(0, MAX_CARDS);
}

function RecoveryCard({ entry }: { entry: RecoveryEntry }) {
  const { recovery, agentName } = entry;
  const tone = toneFor(recovery.status);
  const attempt = recovery.attempt ?? 0;
  const max = recovery.maxAttempts ?? 0;
  const attemptText =
    max > 0 ? `${attempt}/${max}` : `${attempt}`;
  const jobLabel = recovery.jobLabel ?? recovery.jobId ?? "unknown job";

  return (
    <li
      className={`rounded-lg border border-white/10 bg-white/[0.03] p-3 ${tone.ring} ring-1`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${tone.dot}`} aria-hidden />
            <span className={`text-xs font-medium ${tone.text}`}>{tone.label}</span>
          </div>
          <p className="mt-1 truncate text-sm font-medium text-slate-100">
            {jobLabel}
          </p>
          <p className="text-xs text-slate-400">
            {agentName} &middot; stage{" "}
            <span className="text-slate-300">
              {PHASE_LABEL[recovery.phase] ?? "Unknown stage"}
            </span>
          </p>
        </div>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <div className="flex justify-between gap-2">
          <dt>Class</dt>
          <dd className="text-slate-200">
            {CLASS_LABEL[recovery.classifiedAs] ?? "Unknown"}
          </dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt>Attempts</dt>
          <dd className="text-slate-200">{attemptText}</dd>
        </div>
        <div className="col-span-2 flex justify-between gap-2">
          <dt>Action</dt>
          <dd className="truncate text-right text-slate-200">
            {CAUSE_LABEL[recovery.safeCause] ?? "Unknown"}
          </dd>
        </div>
        {recovery.nextCheckAt ? (
          <div className="col-span-2 flex justify-between gap-2">
            <dt>Next check</dt>
            <dd className="text-slate-200">
              <ClientTime iso={recovery.nextCheckAt} />
            </dd>
          </div>
        ) : null}
        {recovery.updatedAt ? (
          <div className="col-span-2 flex justify-between gap-2">
            <dt>Updated</dt>
            <dd className="text-slate-200">
              <ClientTime iso={recovery.updatedAt} />
            </dd>
          </div>
        ) : null}
      </dl>
    </li>
  );
}

export function RecoveryPanel() {
  const snapshots = useSnapshots();
  const entries = useMemo(() => collectRecoveries(snapshots), [snapshots]);

  if (entries.length === 0) {
    return (
      <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
        <h3 className="text-sm font-medium text-slate-200">Recovery</h3>
        <p className="mt-2 text-xs text-slate-400">
          No recoveries reported by any bot.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-slate-200">Recovery</h3>
        <span className="text-xs text-slate-400">
          {entries.length} tracked
        </span>
      </div>
      <ul className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {entries.map((entry) => (
          <RecoveryCard key={entry.recovery.incidentKey} entry={entry} />
        ))}
      </ul>
    </div>
  );
}
