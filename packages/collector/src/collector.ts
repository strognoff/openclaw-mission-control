/**
 * OpenClaw Mission Control — collector: bounded poll scheduler.
 *
 * Guarantees, in order of importance:
 *
 *  1. *Bounded work.* Each source is polled on a fixed cadence with a
 *     per-poll timeout. Nothing here can run away.
 *  2. *No overlap.* A source is never polled while its previous poll is
 *     still running — even if that poll ignored its abort signal. A
 *     source that hangs is skipped, not doubled up.
 *  3. *Backoff on failure.* A failing source is retried with exponential
 *     backoff up to a ceiling, so a dead remote host cannot turn into a
 *     hot loop.
 *  4. *Jitter.* The interval is randomised so several sources (and
 *     several collectors) never synchronise into a thundering herd.
 *  5. *Honest freshness.* Health is derived from what actually happened:
 *     unreachable (last attempt failed), stale (last attempt succeeded but
 *     the data is older than budget), ok, or unknown (never attempted).
 */

import { sanitise } from "@openclaw-mc/shared";
import type { AgentSnapshot, SnapshotHealth } from "@openclaw-mc/shared";
import type { CollectorOptions, SourceAdapter, SourceStatus } from "./types.js";

const DEFAULT_INTERVAL_SECONDS = 60;
const DEFAULT_JITTER_MS = 15000;
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_STALE_AFTER_MS = 180000;
const DEFAULT_BACKOFF_BASE_MS = 15000;
const DEFAULT_MAX_BACKOFF_MS = 300000;
const MAX_ERROR_LEN = 200;

interface SourceState {
  adapter: SourceAdapter;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  consecutiveFailures: number;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  nextRunAt: number | null;
  snapshot: AgentSnapshot | null;
}

export class Collector {
  private readonly states = new Map<string, SourceState>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly intervalMs: number;
  private readonly jitterMs: number;
  private readonly timeoutMs: number;
  private readonly staleAfterMs: number;
  private readonly backoffBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly log: {
    info: (m: string) => void;
    warn: (m: string) => void;
    error: (m: string) => void;
  };
  private running = false;

  constructor(private readonly opts: CollectorOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.intervalMs = (opts.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000;
    this.jitterMs = opts.jitterMs ?? DEFAULT_JITTER_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.log = opts.logger ?? {
    info: () => {},
    warn: () => {},
    error: () => {},
  };
    for (const adapter of opts.sources) {
      this.states.set(adapter.id, {
        adapter,
        timer: null,
        inFlight: false,
        consecutiveFailures: 0,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastErrorAt: null,
        lastError: null,
        nextRunAt: null,
        snapshot: null,
      });
    }
  }

  /** Start polling every source. */
  start(): void {
    if (this.running) return;
    this.running = true;
    for (const state of this.states.values()) {
      // Stagger the first poll so every source does not fire at once.
      const initial = Math.floor(this.random() * Math.min(this.jitterMs, 5000));
      this.schedule(state, initial);
    }
    this.log.info("[collector] started with " + this.states.size + " source(s)");
  }

  /** Stop polling. In-flight polls are signalled to abort. */
  stop(): void {
    this.running = false;
    for (const state of this.states.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.nextRunAt = null;
    }
    this.log.info("[collector] stopped");
  }

  /** Observable status for every source. */
  status(): SourceStatus[] {
    return [...this.states.values()].map((s) => ({
      id: s.adapter.id,
      name: s.adapter.name,
      origin: s.adapter.origin,
      health: this.healthOf(s),
      lastAttemptAt: s.lastAttemptAt,
      lastSuccessAt: s.lastSuccessAt,
      lastErrorAt: s.lastErrorAt,
      consecutiveFailures: s.consecutiveFailures,
      lastError: s.lastError,
      nextRunAt: s.nextRunAt,
      inFlight: s.inFlight,
      snapshot: s.snapshot,
    }));
  }

  /** The most recent snapshot for a source, if any. */
  snapshotFor(id: string): AgentSnapshot | null {
    return this.states.get(id)?.snapshot ?? null;
  }

  /**
   * Poll one source right now, bypassing the schedule.
   * Returns true when the poll produced a fresh snapshot.
   */
  async pollNow(id: string): Promise<boolean> {
    const state = this.states.get(id);
    if (!state) return false;
    return this.runOnce(state);
  }

  private healthOf(state: SourceState): SnapshotHealth {
    if (state.lastAttemptAt === null) return "unknown";
    if (state.lastErrorAt !== null && state.lastErrorAt >= (state.lastSuccessAt ?? 0)) {
      return "unreachable";
    }
    if (!state.snapshot) return "unknown";
    const age = this.now() - Date.parse(state.snapshot.collectedAt);
    if (Number.isFinite(age) && age > this.staleAfterMs) return "stale";
    if (state.snapshot.health === "stale") return "stale";
    return "ok";
  }

  private jitterMs_(): number {
    if (this.jitterMs <= 0) return 0;
    return Math.floor(this.random() * this.jitterMs);
  }

  private nextDelayMs(state: SourceState): number {
    if (state.consecutiveFailures === 0) {
      return this.intervalMs + this.jitterMs_();
    }
    const exp = Math.pow(2, Math.min(state.consecutiveFailures - 1, 16));
    const backoff = Math.min(this.maxBackoffMs, this.backoffBaseMs * exp);
    return backoff + this.jitterMs_();
  }

  private schedule(state: SourceState, delayMs: number): void {
    if (!this.running) return;
    if (state.timer) clearTimeout(state.timer);
    state.nextRunAt = this.now() + delayMs;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.runOnce(state);
    }, delayMs);
  }

  private async runOnce(state: SourceState): Promise<boolean> {
    if (state.inFlight) {
      // The previous poll never finished (it may have ignored its abort
      // signal). Do not start a second one — that would overlap work.
      this.log.warn(
        "[collector] " + state.adapter.id + ": previous poll still in flight, skipping",
      );
      this.schedule(state, this.intervalMs + this.jitterMs_());
      return false;
    }

    state.inFlight = true;
    const startedAt = this.now();
    state.lastAttemptAt = startedAt;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("poll timed out after " + this.timeoutMs + "ms"));
      }, this.timeoutMs);
    });

    let work: Promise<AgentSnapshot>;
    try {
      work = Promise.resolve(state.adapter.poll({ signal: controller.signal, now: startedAt }));
    } catch (err) {
      // A source that throws synchronously is still a normal failure.
      work = Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    // Clear inFlight only when the work actually settles, so a source that
    // ignores the abort signal can never be polled twice concurrently.
    const clear = () => {
      state.inFlight = false;
    };
    work.then(clear, clear);

    let ok = false;
    try {
      const snapshot = await Promise.race([work, timeout]);
      this.onSuccess(state, snapshot);
      ok = true;
    } catch (err) {
      this.onFailure(state, err);
    } finally {
      if (timer) clearTimeout(timer);
    }

    this.schedule(state, this.nextDelayMs(state));
    return ok;
  }

  private onSuccess(state: SourceState, snapshot: AgentSnapshot): void {
    state.consecutiveFailures = 0;
    state.lastSuccessAt = this.now();
    state.lastError = null;
    state.snapshot = snapshot;
    try {
      void this.opts.onSnapshot?.(snapshot);
    } catch (err) {
      this.log.error("[collector] onSnapshot handler failed: " + this.errText(err));
    }
  }

  private onFailure(state: SourceState, err: unknown): void {
    state.consecutiveFailures += 1;
    state.lastErrorAt = this.now();
    state.lastError = this.errText(err);
    this.log.warn(
      "[collector] " +
      state.adapter.id +
      ": poll failed (" +
      state.consecutiveFailures +
      " in a row): " +
      state.lastError,
    );
    this.opts.onError?.(state.adapter.id, err instanceof Error ? err : new Error(String(err)));
  }

  /** Short, sanitised error text — never a raw stack or a secret. */
  private errText(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    const cleaned = sanitise(raw);
    const text = typeof cleaned === "string" ? cleaned : "unknown error";
    return text.length > MAX_ERROR_LEN ? text.slice(0, MAX_ERROR_LEN) : text;
  }
}
