/**
 * OpenClaw Mission Control — collector: internal types.
 */

import type { AgentSnapshot, SnapshotHealth, SnapshotOrigin } from "@openclaw-mc/shared";

/** Handed to a source for every poll. */
export interface PollContext {
  /** Aborted when the poll exceeds its timeout. */
  signal: AbortSignal;
  /** Collector clock (ms since epoch). */
  now: number;
}

/**
 * A source of one agent snapshot.
 *
 * Implementations must be read-only and bounded. They must honour the
 * abort signal and must never throw secrets: the collector sanitises the
 * result, but a source that leaks a token into an error message would leak
 * it into the collector log.
 */
export interface SourceAdapter {
  /** Stable agent id this source reports for. */
  id: string;
  /** Display name. */
  name: string;
  /** Whether this source reads the local host or a remote one. */
  origin: SnapshotOrigin;
  /** Collect one snapshot. Must resolve within the poll timeout. */
  poll(ctx: PollContext): Promise<AgentSnapshot>;
}

export interface CollectorOptions {
  /** Sources to poll. Each is polled independently. */
  sources: SourceAdapter[];
  /** Base seconds between polls of the same source. Default 60. */
  intervalSeconds?: number;
  /** Random extra delay added to each interval, in ms. Default 15000. */
  jitterMs?: number;
  /** Per-poll timeout in ms. Default 20000. */
  timeoutMs?: number;
  /** A snapshot older than this is reported stale. Default 180000. */
  staleAfterMs?: number;
  /** First backoff step after a failure, in ms. Default 15000. */
  backoffBaseMs?: number;
  /** Ceiling for the backoff, in ms. Default 300000. */
  maxBackoffMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable RNG for jitter (tests). */
  random?: () => number;
  /** Called for every successful poll. */
  onSnapshot?: (snapshot: AgentSnapshot) => void | Promise<void>;
  /** Called when a poll fails. */
  onError?: (sourceId: string, error: Error) => void;
  /** Minimal logger. */
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

/** Observable state of one source. */
export interface SourceStatus {
  id: string;
  name: string;
  origin: SnapshotOrigin;
  health: SnapshotHealth;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  nextRunAt: number | null;
  inFlight: boolean;
  snapshot: AgentSnapshot | null;
}
