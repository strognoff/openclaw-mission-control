/**
 * OpenClaw Mission Control — collector: default Linux local probe.
 *
 * Reads the local host through documented, read-only interfaces:
 *  - the OpenClaw CLI for scheduled jobs and gateway health,
 *  - /proc and statvfs for host resources,
 *  - an incremental tail of the gateway day log.
 *
 * Every external call is bounded (timeout + output cap) so a wedged CLI
 * cannot stall the collector. Nothing here writes, restarts or mutates.
 */

import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { homedir, hostname as osHostname, platform as osPlatform, arch } from "node:os";
import { join } from "node:path";

import type { GatewaySummary, ResourceSummary, TokenSummary } from "@openclaw-mc/shared";
import { LogTailReader } from "../log-tail.js";
import { defaultCronDbPath, defaultCronScriptPath, readCronJobs } from "./cron-sqlite.js";
import type { LocalProbe } from "./local-source.js";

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
  /** Injectable exec (tests). */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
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

/** Parse the text output of "openclaw gateway status". */
export function parseGatewayStatus(text: string): GatewaySummary | null {
  let status: string | null = null;
  let version: string | null = null;
  let healthy = false;
  for (const line of text.split("\n")) {
    const runtime = /^Runtime:\s*(\S+)/.exec(line);
    if (runtime) status = runtime[1] ?? null;
    const gwVersion = /^Gateway version:\s*(.+)$/.exec(line);
    if (gwVersion) version = gwVersion[1]!.trim();
    if (/^Connectivity check:\s*ok/.test(line)) healthy = true;
  }
  if (!status && !version) return null;
  return {
    status: healthy ? (status ?? "unknown") : (status ?? "unknown") + " (connectivity not ok)",
    lastSuccessAt: null,
    version,
    // Uptime is not derivable from the status text; it stays unknown
    // rather than being guessed.
    uptimeSeconds: null,
  };
}

export class LinuxProbe implements LocalProbe {
  private readonly logDir: string;
  private readonly bin: string;
  private readonly cronDbPath: string;
  private readonly cronScriptPath: string;
  private readonly pythonBin: string;
  private readonly cronMaxRows: number | undefined;
  private readonly cronMaxBytes: number | undefined;
  private readonly run: (b: string, a: string[], t: number) => Promise<string>;
  private readonly readers = new Map<string, LogTailReader>();
  private versionCache: string | null | undefined;
  private prevCpu: { idle: number; total: number } | null = null;

  constructor(opts: LinuxProbeOptions = {}) {
    this.logDir = opts.logDir ?? join(homedir(), ".openclaw", "logs");
    this.bin = opts.openclawBin ?? "openclaw";
    this.cronDbPath = opts.cronDbPath ?? defaultCronDbPath();
    this.cronScriptPath = opts.cronScriptPath ?? defaultCronScriptPath();
    this.pythonBin = opts.pythonBin ?? "python3";
    this.cronMaxRows = opts.cronMaxRows;
    this.cronMaxBytes = opts.cronMaxBytes;
    this.run = opts.run ?? defaultRun;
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
      this.versionCache = m ? m[1]! : line.trim().slice(0,  64) || null;
    } catch {
      this.versionCache = null;
    }
    return this.versionCache;
  }

  async cronJobs(nowMs: number = Date.now()): Promise<unknown[]> {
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
      throw new Error(result.error ?? "cron read failed");
    }
    return result.rows;
  }

  async gateway(): Promise<GatewaySummary | null> {
    const out = await this.run(this.bin, ["gateway", "status"], CLI_TIMEOUT_MS);
    return parseGatewayStatus(out);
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
    // No trustworthy token/cost aggregate is exposed by the local runtime.
    // Reporting unavailable is correct; inventing a number is not.
    return { totalTokens: null, costUsd: null, source: "unavailable" };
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
