/**
 * OpenClaw Mission Control — collector: default Linux local probe.
 *
 * Reads the local host through documented, read-only interfaces:
 *  - the OpenClaw state database for scheduled jobs (bounded, read-only),
 *  - the gateway's own loopback readiness endpoint for gateway health,
 *  - passive systemd/OS state for the gateway process,
 *  - /proc and statvfs for host resources,
 *  - an incremental tail of the gateway day log.
 *
 * Every external call is bounded (timeout + output cap) so a wedged
 * endpoint cannot stall the collector. Nothing here writes, restarts or
 * mutates.
 *
 * On the gateway status CLI
 * -------------------------
 * There used to be an `openclaw gateway status` call here. It was
 * removed: it cost ~4.06 s per poll and re-logged four operator advisories
 * at ERROR level on every call, which added ~240 ERROR lines an hour to
 * the gateway day log. The gateway publishes its own readiness on loopback
 * (/readyz, /health), which costs ~1.3 ms and adds nothing to the log.
 *
 * There is deliberately NO fallback to the CLI: when the loopback probe
 * cannot establish the gateway's state, the answer is "unknown" or
 * "unreachable" — never a second CLI call that pollutes the log.
 */

import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { homedir, hostname as osHostname, platform as osPlatform, arch } from "node:os";
import { join } from "node:path";

import type { GatewaySummary, ResourceSummary, TokenSummary } from "@openclaw-mc/shared";
import { LogTailReader } from "../log-tail.js";
import { readRecoverySummary } from "../recovery-journal.js";
import type { RecoverySummary } from "@openclaw-mc/shared";
import { defaultCronDbPath, defaultCronScriptPath, readCronJobs } from "./cron-sqlite.js";
import {
  defaultUsageAgentsRoot,
  defaultUsageRun,
  defaultUsageScriptPath,
  defaultUsageStateDbPath,
  readUsage,
} from "./usage-sqlite.js";
import {
  GatewayProbe,
  GATEWAY_CONFIG_PATH,
  GATEWAY_PROBE_TIMEOUT_MS,
  GATEWAY_UNIT,
} from "./gateway-probe.js";
import type { CronObservation, LocalProbe } from "./local-source.js";

const CLI_TIMEOUT_MS = 15000;
const CLI_MAX_BUFFER = 8 * 1024 * 1024;

export interface LinuxProbeOptions {
  /** Directory holding the OpenClaw day logs. Default ~/.openclaw/logs. */
  logDir?: string;
  /** Command used to read OpenClaw state. Default "openclaw". */
  openclawBin?: string;
  /** Path to the OpenClaw state database. Default ~/.openclaw/state/openclaw.sqlite. */
  cronDbPath?: string;
  /** Path to the bundled read-only cron helper. */
  cronScriptPath?: string;
  /** Python interpreter used for the cron helper. Default "python3". */
  pythonBin?: string;
  /** Row cap for the cron read. */
  cronMaxRows?: number;
  /** Byte cap for the cron helper's output. */
  cronMaxBytes?: number;
  /** Loopback host for the gateway readiness endpoints. Default 127.0.0.1. */
  gatewayHost?: string;
  /** Gateway port. Read from the OpenClaw config when not given. */
  gatewayPort?: number;
  /** systemd user unit for the gateway. Default openclaw-gateway. */
  gatewayUnit?: string;
  /** Path of the OpenClaw config used to resolve the gateway port. */
  gatewayConfigPath?: string;
  /** Timeout for one gateway probe call. */
  gatewayTimeoutMs?: number;
  /** Path to the OpenClaw state database, used to discover agent stores. */
  usageStateDbPath?: string;
  /** Fallback directory scanned for agent stores. */
  usageAgentsRoot?: string;
  /** Path to the bundled read-only usage helper. */
  usageScriptPath?: string;
  /** Row cap for the per-model usage breakdown. */
  usageMaxModels?: number;
  /** Byte cap for the usage helper's output. */
  usageMaxBytes?: number;
  /** Injectable exec for the usage helper (tests). */
  usageRun?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
  /** Injectable exec (tests). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
  /**
   * Path of the lane recovery journal (JSON lines).
   *
   * When unset, the probe reads the journal from the lane's default
   * location. When the file does not exist the probe reports no
   * recovery block at all, which is the normal case for a lane that has
   * never needed a recovery.
   */
  recoveryJournalPath?: string;
}

/** Run a command and return stdout. stderr is discarded on purpose. */
export function defaultRun(
  bin: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: CLI_MAX_BUFFER, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          reject(new Error(bin + " " + args[0] + " failed: " + err.message.slice(0, 120)));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Default location of the lane recovery journal.
 *
 * The journal lives under the agent's workspace state directory, next to
 * the other native state the collector already reads. Returns null when
 * the workspace cannot be resolved, so the probe reports no recovery
 * block instead of guessing a path.
 */
export function defaultRecoveryJournalPath(): string | null {
  const home = homedir();
  if (!home) return null;
  return join(
    home,
    ".openclaw",
    "workspace",
    "state",
    "recovery",
    "journal.jsonl",
  );
}

export class LinuxProbe implements LocalProbe {
  private readonly logDir: string;
  private readonly bin: string;
  private readonly cronDbPath: string;
  private readonly cronScriptPath: string;
  private readonly pythonBin: string;
  private readonly cronMaxRows: number | undefined;
  private readonly cronMaxBytes: number | undefined;
  private readonly gatewayOptions: {
    host: string;
    port?: number;
    unit: string;
    configPath: string;
    timeoutMs: number;
  };
  private readonly run: (b: string, a: string[], t: number) => Promise<string>;
  private readonly usageStateDbPath: string;
  private readonly usageAgentsRoot: string;
  private readonly usageScriptPath: string;
  private readonly usageMaxModels: number | undefined;
  private readonly usageMaxBytes: number | undefined;
  private readonly usageRun: (b: string, a: string[], t: number) => Promise<string>;
  private readonly recoveryJournalPath: string | undefined;
  private readonly readers = new Map<string, LogTailReader>();
  private versionCache: string | null | undefined;
  private prevCpu: { idle: number; total: number } | null = null;
  private gatewayProbe: GatewayProbe | null = null;

  constructor(opts: LinuxProbeOptions = {}) {
    this.logDir = opts.logDir ?? join(homedir(), ".openclaw", "logs");
    this.bin = opts.openclawBin ?? "openclaw";
    this.cronDbPath = opts.cronDbPath ?? defaultCronDbPath();
    this.cronScriptPath = opts.cronScriptPath ?? defaultCronScriptPath();
    this.pythonBin = opts.pythonBin ?? "python3";
    this.cronMaxRows = opts.cronMaxRows;
    this.cronMaxBytes = opts.cronMaxBytes;
    this.gatewayOptions = {
      host: opts.gatewayHost ?? "127.0.0.1",
      port: opts.gatewayPort ?? 18789,
      unit: opts.gatewayUnit ?? GATEWAY_UNIT,
      configPath: opts.gatewayConfigPath ?? GATEWAY_CONFIG_PATH,
      timeoutMs: opts.gatewayTimeoutMs ?? GATEWAY_PROBE_TIMEOUT_MS,
    };
    this.run = opts.run ?? defaultRun;
    this.usageStateDbPath = opts.usageStateDbPath ?? defaultUsageStateDbPath();
    this.recoveryJournalPath = opts.recoveryJournalPath;
    this.usageAgentsRoot = opts.usageAgentsRoot ?? defaultUsageAgentsRoot();
    this.usageScriptPath = opts.usageScriptPath ?? defaultUsageScriptPath();
    this.usageMaxModels = opts.usageMaxModels;
    this.usageMaxBytes = opts.usageMaxBytes;
    this.usageRun = opts.usageRun ?? ((bin, args, timeoutMs) => defaultUsageRun(bin, args, timeoutMs));
  }

  hostname(): string {
    return osHostname();
  }

  platform(): string {
    return osPlatform() + "/" + arch();
  }

  async openclawVersion(): Promise<string | null> {
    if (this.versionCache !== undefined) return this.versionCache;
    try {
      const out = await this.run(this.bin, ["--version"], CLI_TIMEOUT_MS);
      const line = out.split("\n").find((l) => l.trim().length > 0) ?? "";
      const m = /(\d{4}\.\d+\.\d+)/.exec(line);
      this.versionCache = m ? m[1]! : line.trim().slice(0, 64) || null;
    } catch {
      this.versionCache = null;
    }
    return this.versionCache;
  }

  async cronJobs(nowMs: number = Date.now()): Promise<CronObservation> {
    // Read the runtime facts from the state database instead of shelling out
    // to the CLI: the read is bounded, read-only, and never touches
    // job_json, description or payload.
    const result = await readCronJobs(
      {
        dbPath: this.cronDbPath,
        scriptPath: this.cronScriptPath,
        pythonBin: this.pythonBin,
        maxRows: this.cronMaxRows,
        maxBytes: this.cronMaxBytes,
      },
      nowMs,
    );
    if (!result.ok) {
      // A short, fixed label: the raw helper message can name a path.
      throw new Error("cron read failed");
    }
    return { rows: result.rows, truncated: result.truncated, adhocRuns: result.adhocRuns };
  }

  async gateway(): Promise<GatewaySummary | null> {
    // The gateway's own loopback readiness document, plus passive
    // systemd/OS state. No OpenClaw CLI, no credentials, no writes.
    if (!this.gatewayProbe) {
      this.gatewayProbe = new GatewayProbe({
        host: this.gatewayOptions.host,
        port: this.gatewayOptions.port,
        unit: this.gatewayOptions.unit,
        configPath: this.gatewayOptions.configPath,
        timeoutMs: this.gatewayOptions.timeoutMs,
        run: this.run,
      });
    }
    const outcome = await this.gatewayProbe.read();
    return outcome.summary;
  }

  async resources(): Promise<ResourceSummary> {
    const [load, mem, disk, cpu] = await Promise.all([
      this.readLoad(),
      this.readMem(),
      this.readDisk(),
      this.readCpu(),
    ]);
    return {
      cpuPercent: cpu,
      load1: load.load1,
      load5: load.load5,
      load15: load.load15,
      ramUsedBytes: mem.used,
      ramTotalBytes: mem.total,
      diskUsedBytes: disk.used,
      diskTotalBytes: disk.total,
    };
  }

  async tokens(): Promise<TokenSummary | null> {
    // The runtime's own session usage store is the only honest source for
    // token/cost here: it holds measured token counters and the runtime's
    // own cost counters. A host without that store reports "unavailable" —
    // never a zero, and never a number derived from another signal.
    try {
      const result = await readUsage(
        {
          stateDbPath: this.usageStateDbPath,
          agentsRoot: this.usageAgentsRoot,
          scriptPath: this.usageScriptPath,
          pythonBin: this.pythonBin,
          maxModels: this.usageMaxModels,
          maxBytes: this.usageMaxBytes,
          run: this.usageRun,
        },
        Date.now(),
      );
      const usage = result.usage;
      if (!usage) {
        return { totalTokens: null, costUsd: null, source: "unavailable", usage: null };
      }
      // The legacy single-number fields carry the current UTC day's totals;
      // the usage block carries the full picture.
      return {
        totalTokens: usage.day.tokens.total,
        costUsd: usage.day.cost.amount,
        source: "reported",
        usage,
      };
    } catch {
      return { totalTokens: null, costUsd: null, source: "unavailable", usage: null };
    }
  }

  /**
   * Recovery progress for this lane, read from the recovery journal.
   *
   * This is a plain bounded file read performed inside the poll the
   * collector already does. It starts no process, calls no model and
   * polls nothing extra.
   */
  async recovery(): Promise<RecoverySummary | null> {
    const path = this.recoveryJournalPath ?? defaultRecoveryJournalPath();
    if (!path) return null;
    return readRecoverySummary({ path });
  }

  async logLines(): Promise<string[]> {
    const path = this.currentLogPath();
    let reader = this.readers.get(path);
    if (!reader) {
      reader = new LogTailReader(path, { maxBytesPerRead: 65536, maxLinesPerRead: 500 });
      this.readers.set(path, reader);
    }
    const res = await reader.read();
    return res.lines;
  }

  /** Path of the current UTC day log. */
  currentLogPath(): string {
    const day = new Date().toISOString().slice(0, 10);
    return join(this.logDir, "openclaw-" + day + ".log");
  }

  private async readLoad(): Promise<{
    load1: number | null;
    load5: number | null;
    load15: number | null;
  }> {
    try {
      const text = await readFile("/proc/loadavg", "utf8");
      const parts = text.trim().split(/\s+/);
      const n = (v: string | undefined) => {
        const x = Number(v);
        return Number.isFinite(x) ? x : null;
      };
      return { load1: n(parts[0]), load5: n(parts[1]), load15: n(parts[2]) };
    } catch {
      return { load1: null, load5: null, load15: null };
    }
  }

  private async readMem(): Promise<{ used: number | null; total: number | null }> {
    try {
      const text = await readFile("/proc/meminfo", "utf8");
      const get = (key: string): number | null => {
        const m = new RegExp("^" + key + ":\\s+(\\d+)", "m").exec(text);
        if (!m) return null;
        const kb = Number(m[1]);
        return Number.isFinite(kb) ? kb * 1024 : null;
      };
      const total = get("MemTotal");
      const available = get("MemAvailable");
      const used = total !== null && available !== null ? total - available : null;
      return { used, total };
    } catch {
      return { used: null, total: null };
    }
  }

  private async readDisk(): Promise<{ used: number | null; total: number | null }> {
    try {
      const s = await statfs("/");
      const blockSize = Number(s.bsize);
      const total = blockSize * Number(s.blocks);
      const free = blockSize * Number(s.bfree);
      return { used: total - free, total };
    } catch {
      return { used: null, total: null };
    }
  }

  /** CPU busy percentage, computed from two /proc/stat samples. */
  private async readCpu(): Promise<number | null> {
    try {
      const text = await readFile("/proc/stat", "utf8");
      const line = text.split("\n").find((l) => l.startsWith("cpu "));
      if (!line) return null;
      const nums = line.trim().split(/\s+/).slice(1).map(Number);
      if (nums.length < 5 || nums.some((n) => !Number.isFinite(n))) return null;
      const idle = nums[3]! + nums[4]!;
      const total = nums.reduce((a, b) => a + b, 0);
      const prev = this.prevCpu;
      this.prevCpu = { idle, total };
      if (!prev) return null;
      const dTotal = total - prev.total;
      const dIdle = idle - prev.idle;
      if (dTotal <= 0) return null;
      return Math.round(((dTotal - dIdle) / dTotal) * 10000) / 100;
    } catch {
      return null;
    }
  }
}
