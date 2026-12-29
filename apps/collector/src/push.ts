/**
 * Collector runner — push a snapshot to Mission Control.
 *
 * The push is deliberately dull: one POST, one bounded timeout, no retry
 * loop. A failed push is reported to the health endpoint and the next
 * poll will push a fresh snapshot anyway — retrying the same snapshot
 * would only produce duplicate rows.
 */

import { sanitise } from "@openclaw-mc/shared";
import type { AgentSnapshot } from "@openclaw-mc/shared";

export interface PushResult {
  ok: boolean;
  /** HTTP status, or null when the request never completed. */
  status: number | null;
  /** Short, sanitised failure label. */
  error: string | null;
  /** Epoch ms when the push finished. */
  at: number;
}

export interface PushOptions {
  /** API base including the /v1/agents suffix. */
  apiBase: string;
  /** Admin bearer token. */
  adminKey: string;
  /** Snapshot to push. */
  snapshot: AgentSnapshot;
  /** Request timeout in ms. */
  timeoutMs: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
}

export async function pushSnapshot(opts: PushOptions): Promise<PushResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const at = Date.now();

  let response: Response;
  try {
    response = await doFetch(`${opts.apiBase}/snapshots`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${opts.adminKey}`,
      },
      body: JSON.stringify({ snapshots: [opts.snapshot] }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch (err) {
    return {
      ok: false,
      status: null,
      error: shortError(err),
      at: Date.now(),
    };
  }

  if (!response.ok) {
    // The body may contain host detail; it is not echoed. The status is
    // enough to act on.
    return {
      ok: false,
      status: response.status,
      error: "push rejected with status " + response.status,
      at: Date.now(),
    };
  }

  return { ok: true, status: response.status, error: null, at: Date.now() };
}

function shortError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // The sanitiser drops anything that looks like a credential, so a key
  // can never reach the collector log or the health endpoint.
  const cleaned = sanitise(raw);
  if (typeof cleaned !== "string" || cleaned === "[redacted]") {
    return "push failed (detail redacted)";
  }
  const text = cleaned.replace(/[\r\n]+/g, " ").trim();
  return text.length > 120 ? text.slice(0, 120) : text || "push failed";
}