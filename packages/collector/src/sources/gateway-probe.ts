/**
 * OpenClaw Mission Control — collector: bounded gateway readiness probe.
 *
 * Why this exists
 * ---------------
 * `openclaw gateway status` answers "is the gateway up?", but on the
 * gateway host it cost ~4.06 s per call and re-logged four operator
 * advisories at ERROR level on every single call (see docs/baseline.md).
 * At a 60 s poll cadence that is ~240 ERROR lines an hour added to the
 * gateway day log, which swamps error accounting for every other lane.
 *
 * The gateway already publishes its own state on loopback, so the
 * collector reads that instead:
 *
 *   GET http://127.0.0.1:<port>/readyz   readiness, event-loop latency, CPU
 *   GET http://127.0.0.1:<port>/health    liveness
 *   systemctl --user show <unit>         passive unit state (read-only)
 *   /proc/<pid>/stat                     passive OS process state (read-only)
 *
 * Rules enforced here (not just documented):
 *   - loopback only: the resolved host must be a loopback literal, so the
 *     probe can never leave the host;
 *   - no credentials: no Authorization header, no token, no query string,
 *     no cookie — the loopback endpoints need none and must not be given any;
 *   - no writes: HTTP is GET only, systemctl is `show` (read-only), /proc is
 *     read-only. Nothing here writes a log, a config file or a ledger;
 *   - bounded: a per-call timeout and a byte cap on every response body;
 *   - no CLI fallback: when the loopback probe fails the answer is
 *     "unknown"/"unreachable" — it is NEVER "ask the OpenClaw CLI", which
 *     is precisely the call that polluted the log;
 *   - never a false green: an unreadable, truncated or absent answer is
 *     reported as unknown, not as ready.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { GatewaySummary } from "@openclaw-mc/shared";

/** Default per-call timeout for every interface. */
export const GATEWAY_PROBE_TIMEOUT_MS = 2000;
/** Default cap on a single response body. */
export const GATEWAY_PROBE_MAX_BYTES = 64 * 1024;
/** Default systemd unit name for the OpenClaw gateway. */
export const GATEWAY_UNIT = "openclaw-gateway";
/** Default path of the OpenClaw host config. */
export const GATEWAY_CONFIG_PATH = "~/.openclaw/openclaw.json";

export interface GatewayProbeOptions {
  /** Loopback host. Default "127.0.0.1". */
  host?: string;
  /** Gateway port. Read from the OpenClaw config when not given. */
  port?: number;
  /** systemd user unit. Default "openclaw-gateway". */
  unit?: string;
  /** Path of the OpenClaw host config used to resolve the port. */
  configPath?: string;
  /** Readiness path. Default "/readyz". */
  readyzPath?: string;
  /** Liveness path. Default "/health". */
  healthPath?: string;
  /** Per-call timeout in ms. */
  timeoutMs?: number;
  /** Byte cap on a response body. */
  maxBytes?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable exec (tests). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
  /** Injectable clock (tests). */
  now?: () => number;
}

export interface GatewayProbeOutcome {
  /** The summary to publish. */
  summary: GatewaySummary;
  /** True when at least one interface answered with usable data. */
  observed: boolean;
  /** True when the gateway could not be reached on loopback at all. */
  unreachable: boolean;
  /** True when some interfaces failed while others succeeded. */
  partial: boolean;
  /** Short, path-free label of the first failure. Null when clean. */
  error: string | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * True when the host is a loopback literal.
 *
 * The collector refuses to probe anything else: the readiness endpoints
 * are loopback-only by design and a non-loopback address would turn a
 * read into an outbound request.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "::1" || h === "[::1]") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 127;
}

/**
 * Read the gateway port and bind mode from the OpenClaw host config.
 *
 * Only `gateway.port` and `gateway.bind` are extracted; the rest of the
 * file — which holds the gateway auth token — is parsed and dropped.
 * A parse failure is a short label, never the file content.
 */
export async function readGatewayConfig(
  configPath: string,
): Promise<{ port: number | null; bind: string | null; error: string | null }> {
  const path = configPath.startsWith("~")
    ? join(homedir(), configPath.slice(1))
    : configPath;
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { port: null, bind: null, error: "gateway config unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { port: null, bind: null, error: "gateway config malformed" };
  }
  if (!isPlainObject(parsed)) {
    return { port: null, bind: null, error: "gateway config malformed" };
  }
  const gw = isPlainObject(parsed.gateway) ? parsed.gateway : {};
  const port = finiteNumber(gw.port);
  const bind = typeof gw.bind === "string" ? gw.bind : null;
  return {
    port: port !== null && port > 0 && port <= 65535 ? Math.trunc(port) : null,
    bind,
    error: null,
  };
}

/** Run a command and return stdout. stderr is discarded on purpose. */
export function defaultGatewayRun(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          reject(new Error(bin + " failed: " + err.message.slice(0, 120)));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Parse `systemctl --user show <unit> --property=...` output.
 *
 * `show` is read-only: it reports state, it never changes it.
 */
export function parseSystemdShow(text: string): {
  activeState: string | null;
  subState: string | null;
  mainPid: number | null;
  activeSince: string | null;
  restarts: number | null;
} {
  const out = {
    activeState: null as string | null,
    subState: null as string | null,
    mainPid: null as number | null,
    activeSince: null as string | null,
    restarts: null as number | null,
  };
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx);
    const value = line.slice(idx + 1).trim();
    if (!value) continue;
    if (key === "ActiveState") out.activeState = value.slice(0, 32);
    else if (key === "SubState") out.subState = value.slice(0, 32);
    else if (key === "MainPID") out.mainPid = finiteNumber(Number(value));
    else if (key === "ActiveEnterTimestamp") out.activeSince = value.slice(0, 64);
    else if (key === "NRestarts") out.restarts = finiteNumber(Number(value));
  }
  return out;
}

/**
 * Parse /proc/<pid>/stat into the fields the collector needs.
 *
 * Only the CPU time and the start time are read. The comm field may
 * contain spaces and parentheses, so the parse is anchored on the last
 * ')' — the standard trick.
 */
export function parseProcStat(text: string): {
  utimeTicks: number | null;
  stimeTicks: number | null;
  startTicks: number | null;
  rssBytes: number | null;
} {
  const out = {
    utimeTicks: null as number | null,
    stimeTicks: null as number | null,
    startTicks: null as number | null,
    rssBytes: null as number | null,
  };
  const close = text.lastIndexOf(")");
  if (close < 0) return out;
  const rest = text.slice(close + 1).trim().split(/\s+/);
  // Fields 1 and 2 (pid, comm) were consumed by the split on ')', so the
  // one-based proc field N lives at rest[N - 3].
  const at = (oneBased: number): number | null =>
    finiteNumber(Number(rest[oneBased - 3]));
  out.utimeTicks = at(14);
  out.stimeTicks = at(15);
  out.startTicks = at(22);
  const rssPages = at(24);
  out.rssBytes = rssPages === null ? null : rssPages * 4096;
  return out;
}

/** Clock ticks per second on Linux. */
export const CLOCK_TICKS = 100;

/** Parse /proc/uptime into whole seconds. */
export function parseProcUptime(text: string): number | null {
  const first = text.trim().split(/\s+/)[0];
  const v = finiteNumber(first === undefined ? null : Number(first));
  return v === null ? null : Math.floor(v);
}

/** Readiness facts extracted from the /readyz document. */
export interface ReadyzFacts {
  ready: boolean | null;
  coreReady: boolean | null;
  failing: string[];
  uptimeMs: number | null;
  eventLoopDegraded: boolean | null;
  eventLoopDelayP99Ms: number | null;
  eventLoopDelayMaxMs: number | null;
  cpuCoreRatio: number | null;
  mainThreadCoreRatio: number | null;
  workerCoreRatio: number | null;
  hostCpuUtilization: number | null;
  recentCrashCount: number | null;
}

/**
 * Parse the /readyz document.
 *
 * Every field degrades to null when it is absent or of the wrong type.
 * A truncated body is reported as such and never as "ready".
 */
export function parseReadyz(text: string, truncated: boolean): ReadyzFacts | null {
  if (truncated) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const el = isPlainObject(parsed.eventLoop) ? parsed.eventLoop : {};
  const breakdown = isPlainObject(el.cpuBreakdown) ? el.cpuBreakdown : {};
  const failingRaw = Array.isArray(parsed.failing) ? parsed.failing : [];
  const failing: string[] = [];
  for (const item of failingRaw) {
    if (typeof item !== "string") continue;
    const label = item.trim().slice(0, 80);
    if (label) failing.push(label);
    if (failing.length >= 10) break;
  }
  const crashes = Array.isArray(parsed.recentCrashes) ? parsed.recentCrashes : null;
  return {
    ready: typeof parsed.ready === "boolean" ? parsed.ready : null,
    coreReady: typeof parsed.coreReady === "boolean" ? parsed.coreReady : null,
    failing,
    uptimeMs: finiteNumber(parsed.uptimeMs),
    eventLoopDegraded:
      typeof el.degraded === "boolean" ? el.degraded : null,
    eventLoopDelayP99Ms: finiteNumber(el.delayP99Ms),
    eventLoopDelayMaxMs: finiteNumber(el.delayMaxMs),
    cpuCoreRatio: finiteNumber(el.cpuCoreRatio),
    mainThreadCoreRatio: finiteNumber(breakdown.mainThreadCoreRatio),
    workerCoreRatio: finiteNumber(breakdown.workerCoreRatio),
    hostCpuUtilization: finiteNumber(breakdown.hostUtilization),
    recentCrashCount: crashes === null ? null : crashes.length,
  };
}

/** Parse the /health document. */
export function parseHealth(text: string): { ok: boolean | null; status: string | null } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return { ok: null, status: null };
    return {
      ok: typeof parsed.ok === "boolean" ? parsed.ok : null,
      status: typeof parsed.status === "string" ? parsed.status.slice(0, 32) : null,
    };
  } catch {
    return { ok: null, status: null };
  }
}

/** An empty summary: every measurement null, status unknown. */
export function emptyGatewaySummary(): GatewaySummary {
  return {
    status: "unknown",
    lastSuccessAt: null,
    version: null,
    uptimeSeconds: null,
    ready: null,
    coreReady: null,
    failing: [],
    source: "unavailable",
    eventLoopDelayP99Ms: null,
    eventLoopDelayMaxMs: null,
    cpuCoreRatio: null,
    mainThreadCoreRatio: null,
    workerCoreRatio: null,
    hostCpuUtilization: null,
    unitState: null,
    recentCrashCount: null,
  };
}

/** Read a response body with a hard byte cap. */
async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const body = res.body;
  if (!body) return { text: "", truncated: false };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      chunks.push(value);
      if (total > maxBytes) {
        return { text: decoder.decode(concatChunks(chunks)), truncated: true };
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* the body is already closed; nothing to clean up */
    }
  }
  return { text: decoder.decode(concatChunks(chunks)), truncated: false };
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export class GatewayProbe {
  private readonly opts: GatewayProbeOptions;
  private readonly doFetch: typeof fetch;
  private readonly run: (b: string, a: string[], t: number) => Promise<string>;
  private readonly now: () => number;

  constructor(opts: GatewayProbeOptions = {}) {
    this.opts = opts;
    this.doFetch = opts.fetchImpl ?? fetch;
    this.run = opts.run ?? defaultGatewayRun;
    this.now = opts.now ?? Date.now;
  }

  /**
   * GET one loopback path. No credentials, no query string.
   *
   * Returns null when the request could not be made or did not answer with
   * 2xx — the caller then decides what that means.
   */
  private async get(path: string, port: number): Promise<{ text: string; truncated: boolean } | null> {
    const host = this.opts.host ?? "127.0.0.1";
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !["/readyz", "/health"].includes(path)) return null;
    if (!isLoopbackHost(host)) return null;
    const url = "http://" + (host === "::1" ? "[::1]" : host) + ":" + port + path;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.opts.timeoutMs ?? GATEWAY_PROBE_TIMEOUT_MS,
    );
    try {
      const res = await this.doFetch(url, {
        method: "GET",
        signal: controller.signal,
        // No credentials, by construction.
        headers: { accept: "application/json" },
        redirect: "error",
      });
      if (!res.ok) return null;
      return await readCapped(res, this.opts.maxBytes ?? GATEWAY_PROBE_MAX_BYTES);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Read the passive systemd unit state. Never fatal. */
  private async systemd(): Promise<{
    activeState: string | null;
    subState: string | null;
    mainPid: number | null;
    restarts: number | null;
    error: string | null;
  }> {
    const unit = this.opts.unit ?? GATEWAY_UNIT;
    const props = "ActiveState,SubState,MainPID,NRestarts";
    try {
      const out = await this.run(
        "systemctl",
        ["--user", "show", unit, "--property=" + props, "--no-pager"],
        this.opts.timeoutMs ?? GATEWAY_PROBE_TIMEOUT_MS,
      );
      const parsed = parseSystemdShow(out);
      return { ...parsed, error: null };
    } catch {
      return {
        activeState: null,
        subState: null,
        mainPid: null,
        restarts: null,
        error: "systemd unit state unavailable",
      };
    }
  }

  /** Read the passive OS process state of the gateway main process. */
  private async proc(mainPid: number | null): Promise<{
    cpuSeconds: number | null;
    uptimeSeconds: number | null;
  }> {
    if (mainPid === null || mainPid <= 0) {
      return { cpuSeconds: null, uptimeSeconds: null };
    }
    try {
      const stat = await readFile("/proc/" + mainPid + "/stat", "utf8");
      const uptimeText = await readFile("/proc/uptime", "utf8");
      const parsed = parseProcStat(stat);
      const hostUptime = parseProcUptime(uptimeText);
      const cpuSeconds =
        parsed.utimeTicks !== null && parsed.stimeTicks !== null
          ? (parsed.utimeTicks + parsed.stimeTicks) / CLOCK_TICKS
          : null;
      let uptimeSeconds: number | null = null;
      if (hostUptime !== null && parsed.startTicks !== null) {
        const startedAt = hostUptime - parsed.startTicks / CLOCK_TICKS;
        uptimeSeconds = Math.max(0, Math.floor(hostUptime - startedAt));
      }
      return { cpuSeconds, uptimeSeconds };
    } catch {
      return { cpuSeconds: null, uptimeSeconds: null };
    }
  }

  /** Read every gateway interface and fold them into one summary. */
  async read(): Promise<GatewayProbeOutcome> {
    const summary = emptyGatewaySummary();
    let error: string | null = null;
    let observed = false;
    let unreachable = false;
    let partial = false;

    // 1. Resolve the loopback endpoint.
    const port = this.opts.port ?? 18789;

    // 2. Readiness over loopback.
    const readyz = await this.get(this.opts.readyzPath ?? "/readyz", port);
    const facts =
      readyz === null ? null : parseReadyz(readyz.text, readyz.truncated);
    if (facts !== null) {
      observed = true;
      summary.source = "readyz";
      summary.ready = facts.ready;
      summary.coreReady = facts.coreReady;
      summary.failing = facts.failing;
      summary.eventLoopDelayP99Ms = facts.eventLoopDelayP99Ms;
      summary.eventLoopDelayMaxMs = facts.eventLoopDelayMaxMs;
      summary.cpuCoreRatio = facts.cpuCoreRatio;
      summary.mainThreadCoreRatio = facts.mainThreadCoreRatio;
      summary.workerCoreRatio = facts.workerCoreRatio;
      summary.hostCpuUtilization = facts.hostCpuUtilization;
      summary.recentCrashCount = facts.recentCrashCount;
      if (facts.uptimeMs !== null) {
        summary.uptimeSeconds = Math.floor(facts.uptimeMs / 1000);
      }
      const degraded =
        facts.eventLoopDegraded === true ||
        facts.ready === false ||
        facts.coreReady === false ||
        facts.failing.length > 0;
      if (facts.ready === true && !degraded) {
        summary.status = "ready";
        summary.lastSuccessAt = new Date(this.now()).toISOString();
      } else if (facts.ready === null && facts.coreReady === null) {
        // Answered, but said nothing usable about readiness.
        summary.status = "unknown";
      } else {
        summary.status = "degraded";
      }
    }

    // 3. Liveness, only when readiness did not answer.
    if (facts === null) {
      const health = await this.get(this.opts.healthPath ?? "/health", port);
      if (health !== null && !health.truncated) {
        const parsed = parseHealth(health.text);
        if (parsed.ok !== null) {
          observed = true;
          summary.source = "health";
          summary.ready = parsed.ok === false ? false : null;
          summary.coreReady = null;
          summary.status = parsed.ok ? "unknown" : "degraded";
          partial = true;
        } else {
          partial = true;
          error = error ?? "gateway liveness unreadable";
        }
      } else {
        unreachable = true;
        summary.status = "unreachable";
        error = error ?? "gateway readiness unreachable";
      }
    }

    // 4. Passive systemd and OS state.
    const unit = await this.systemd();
    if (unit.error) {
      partial = true;
      error = error ?? unit.error;
    } else {
      observed = true;
      summary.unitState = unit.activeState;
      const proc = await this.proc(unit.mainPid);
      if (proc.uptimeSeconds !== null && summary.uptimeSeconds === null) {
        summary.uptimeSeconds = proc.uptimeSeconds;
      }
    }

    // 5. A unit that is not running overrides an optimistic verdict.
    if (summary.unitState !== null && summary.unitState !== "active") {
      summary.status = "degraded";
      summary.ready = false;
      partial = true;
      error = error ?? "gateway unit not active";
    }
    if (summary.status === "unknown" && !unreachable) {
      // Nothing said "ready" and nothing said "unreachable": unknown, not green.
      partial = true;
    }

    return { summary, observed, unreachable, partial, error };
  }
}
