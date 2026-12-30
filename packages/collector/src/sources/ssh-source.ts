/**
 * OpenClaw Mission Control — collector: SSH pull source.
 *
 * Pulls one snapshot from another agent host over a pinned, read-only SSH
 * transport. This is the transport used for the hosts that do not expose a
 * read-only HTTP endpoint.
 *
 * Least-privilege rules enforced here (not just documented):
 *
 *  - The remote command is FIXED: `python3 -`, with the read-only helper
 *    script pushed on stdin. No argument, path or command is ever taken
 *    from the UI, the API or the remote peer, so there is no channel to
 *    inject one.
 *  - The target must be a LITERAL address inside the Tailscale CGNAT
 *    range (100.64.0.0/10). A name is refused even when it looks like a
 *    tailnet name: a name can be re-pointed, so it cannot be pinned. An
 *    address outside the range is refused outright — the pull never
 *    leaves the tailnet.
 *  - The host key is pinned twice: OpenSSH itself is told to use a
 *    root-owned known_hosts file with StrictHostKeyChecking=yes, and this
 *    module independently verifies the SHA256 fingerprint of that entry
 *    against the fingerprint recorded in the config. A mismatch stops the
 *    pull BEFORE the connection is made.
 *  - No agent, no forwarding, no multiplexing, no user config file: the
 *    ssh argument vector is fixed and complete.
 *  - The credential is referenced by ID only. The value is read by the
 *    SSH_ASKPASS helper from systemd's CREDENTIALS_DIRECTORY, so it never
 *    enters this process, the argument vector, the environment, the log or
 *    the repository. This module never opens the credentials directory
 *    itself: it passes the ID and the directory path, nothing else.
 *  - ssh's stderr is DRAINED AND DISCARDED. It is never captured, never
 *    logged and never forwarded into a snapshot or an error label: a raw
 *    ssh message can carry a host name, a path or a prompt, and there is
 *    no safe way to redact one here.
 *  - One attempt per poll, bounded in time and in output size.
 *  - The payload is projected through the allowlist, so even a trusted
 *    peer cannot smuggle extra fields through.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { projectSnapshot } from "../allowlist.js";
import { deriveAgentStatus, mapCronJob } from "./local-source.js";
import { normaliseAdhocRuns, type AdhocRuns } from "@openclaw-mc/shared";
import { normaliseUsage, USAGE_MAX_MODELS } from "./usage-sqlite.js";
import type { PollContext, SourceAdapter } from "../types.js";
import type {
  AgentSnapshot,
  GatewaySummary,
  ResourceSummary,
  UsageSummary,
} from "@openclaw-mc/shared";

/** The fixed remote command. It takes the script on stdin, never argv. */
export const SSH_REMOTE_COMMAND = "python3 -";

/** Default wall-clock bound for one pull attempt. */
export const SSH_DEFAULT_TIMEOUT_MS = 25000;
/** Default cap on the bytes read from the remote. */
export const SSH_DEFAULT_MAX_BYTES = 256 * 1024;
/** Default root-owned known_hosts file. */
export const SSH_DEFAULT_KNOWN_HOSTS = "/etc/menuboard-mc-v2/ssh_known_hosts";
/** Default root-owned SSH_ASKPASS helper. */
export const SSH_DEFAULT_ASKPASS = "/etc/menuboard-mc-v2/ssh_askpass.sh";

/**
 * The fixed set of agent ids a Mission Control pull may report.
 *
 * The ids are FIXED: they are the four OpenClaw agents the dashboard
 * knows about. A host entry may not invent an id and the set may not
 * repeat one, so a snapshot can never be attributed to an agent that
 * does not exist.
 */
export const FIXED_HOST_IDS = ["quinn", "jarvis", "nova", "rod"] as const;

export type FixedHostId = (typeof FIXED_HOST_IDS)[number];

/** True when the id is one of the fixed agent ids. */
export function isFixedHostId(value: string): value is FixedHostId {
  return (FIXED_HOST_IDS as readonly string[]).includes(value);
}

/**
 * True only for a LITERAL IPv4 address inside the Tailscale CGNAT range
 * (100.64.0.0/10).
 *
 * A hostname is refused even when it looks like a tailnet name: a name
 * can be re-pointed, so it cannot be pinned by a host key. Only a literal
 * address can be both pinned and firewalled. An address outside the range
 * is refused outright — the pull never leaves the tailnet.
 */
export function isLiteralCgnatAddress(value: string): boolean {
  if (typeof value !== "string") return false;
  const parts = value.trim().split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    if (Number(part) > 255) return false;
  }
  return Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
}

/** A pinned remote host. Everything here is fixed by the root-owned config. */
export interface SshHostConfig {
  /** Stable agent id reported to Mission Control. */
  id: string;
  /** Display name. */
  name: string;
  /** Tailnet address of the host (100.64.0.0/10 literal or .ts.net). */
  address: string;
  /** SSH port. Default 22. */
  port?: number;
  /** Dedicated service account on the remote host. */
  user: string;
  /** Pinned host key fingerprint, "SHA256:..." (ssh-keygen -lf format). */
  hostKeyFingerprint: string;
  /** ID of the systemd credential holding the password. An ID, not a secret. */
  credentialId: string;
}

/** One SSH invocation. Carries no secret: the value is fetched by askpass. */
export interface SshExecRequest {
  /** Binary to run. */
  bin: string;
  /** Full argument vector. Fixed for a given host. */
  argv: string[];
  /** Environment for the child. Never contains a secret. */
  env: Record<string, string>;
  /** Bytes written to the child's stdin (the read-only helper script). */
  stdin: string;
  /** Wall-clock bound in ms. */
  timeoutMs: number;
  /** Cap on stdout bytes. */
  maxBytes: number;
  /** Aborts the child when the poll is abandoned. */
  signal?: AbortSignal;
}

export interface SshExecResult {
  /** Exit code, or null when the process was killed. */
  code: number | null;
  /** Captured stdout, capped at maxBytes. */
  stdout: string;
  /** True when the attempt hit the wall-clock bound. */
  timedOut: boolean;
  /** True when the pull was abandoned through the abort signal. */
  aborted: boolean;
  /** True when stdout exceeded the cap and was cut. */
  truncated: boolean;
}

/** Injectable transport. Tests use a fake; production uses ssh. */
export type SshTransport = (request: SshExecRequest) => Promise<SshExecResult>;

export interface SshSourceOptions {
  /** The pinned host. */
  host: SshHostConfig;
  /** Root-owned known_hosts file. */
  knownHostsPath?: string;
  /** Root-owned SSH_ASKPASS helper. */
  askpassPath?: string;
  /** ssh binary. Default "ssh". */
  sshBin?: string;
  /** Path of the read-only helper script pushed on stdin. */
  scriptPath?: string;
  /** systemd credentials directory. Read from the environment by default. */
  credentialsDirectory?: string | null;
  /** Per-attempt wall-clock bound in ms. */
  timeoutMs?: number;
  /** Cap on the bytes read from the remote. */
  maxBytes?: number;
  /** Injectable transport (tests). */
  transport?: SshTransport;
  /** Injectable known_hosts reader (tests). */
  readKnownHosts?: () => Promise<string>;
  /** Injectable file stat (tests). */
  statFile?: (path: string) => Promise<{ uid: number; mode: number }>;
  /** Injectable script reader (tests). */
  readScript?: () => Promise<string>;
}

/** Fixed failure labels. A raw ssh error can carry a path or a host name. */
export const SSH_ERROR_PIN_MISMATCH = "host key pin mismatch";
export const SSH_ERROR_PIN_UNREADABLE = "known hosts unreadable";
export const SSH_ERROR_KNOWN_HOSTS_PERMISSIONS = "known hosts permissions unsafe";
export const SSH_ERROR_ASKPASS_PERMISSIONS = "askpass permissions unsafe";
export const SSH_ERROR_CREDENTIALS_DIRECTORY = "credentials directory not available";
export const SSH_ERROR_CONNECT_FAILED = "ssh pull failed";
export const SSH_ERROR_TIMEOUT = "ssh pull timed out";
export const SSH_ERROR_ABORTED = "ssh pull aborted";
export const SSH_ERROR_OUTPUT_TOO_LARGE = "ssh output exceeded the limit";
export const SSH_ERROR_BAD_PAYLOAD = "ssh pull returned an invalid payload";
export const SSH_ERROR_REMOTE_FAILED = "remote read failed";

/** Default location of the read-only helper script. */
export function defaultRemoteScriptPath(): string {
  return fileURLToPath(new URL("../../python/remote_snapshot_readonly.py", import.meta.url));
}

/**
 * Build the fixed ssh argument vector for a host.
 *
 * There is exactly one remote command (`python3 -`) and no argument that is
 * not derived from the pinned config. `-F /dev/null` drops the user's ssh
 * config, so no ProxyCommand or LocalCommand can be injected locally.
 */
export function buildSshArgv(host: SshHostConfig, knownHostsPath: string): string[] {
  const port = host.port ?? 22;
  return [
    "-F",
    "/dev/null",
    "-p",
    String(port),
    "-T",
    "-o",
    "BatchMode=no",
    "-o",
    "PreferredAuthentications=password",
    "-o",
    "PubkeyAuthentication=no",
    "-o",
    "PasswordAuthentication=yes",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "HostKeyAlgorithms=ssh-ed25519",
    "-o",
    "UserKnownHostsFile=" + knownHostsPath,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "HashKnownHosts=no",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "RequestTTY=no",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "ConnectionAttempts=1",
    "-o",
    "NumberOfPasswordPrompts=1",
    "-o",
    "ConnectTimeout=5",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=1",
    "-o",
    "LogLevel=ERROR",
    host.user + "@" + host.address,
    SSH_REMOTE_COMMAND,
  ];
}

/**
 * Build the environment for the ssh child.
 *
 * It is deliberately minimal: the collector's own environment (which holds
 * the API admin key) is NOT inherited, so no secret can reach the child or
 * a crash dump. Only paths and the credential ID are passed — the password
 * itself is read by the askpass helper from the credentials directory.
 */
export function buildSshEnv(opts: {
  askpassPath: string;
  credentialId: string;
  credentialsDirectory?: string | null;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C",
    SSH_ASKPASS: opts.askpassPath,
    SSH_ASKPASS_REQUIRE: "force",
    MC_SSH_CREDENTIAL_ID: opts.credentialId,
  };
  if (opts.credentialsDirectory) {
    env.CREDENTIALS_DIRECTORY = opts.credentialsDirectory;
  }
  return env;
}

/** One known_hosts entry. */
export interface KnownHostEntry {
  /** Host patterns, comma separated, as written in the file. */
  hosts: string[];
  /** Key type, e.g. "ssh-ed25519". */
  keyType: string;
  /** Base64 key blob. */
  keyBlob: string;
}

/** Parse a known_hosts file. Comments and empty lines are skipped. */
export function parseKnownHosts(text: string): KnownHostEntry[] {
  const out: KnownHostEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const [hostField, keyType, keyBlob] = parts;
    if (!hostField || !keyType || !keyBlob) continue;
    out.push({
      hosts: hostField.split(",").map((h) => h.trim()).filter(Boolean),
      keyType,
      keyBlob,
    });
  }
  return out;
}

/** The fingerprint of a key blob, in "SHA256:..." (ssh-keygen -lf) format. */
export function hostKeyFingerprint(keyBlob: string): string | null {
  try {
    const binary = Buffer.from(keyBlob, "base64");
    if (binary.length === 0) return null;
    const digest = createHash("sha256").update(binary).digest("base64");
    return "SHA256:" + digest.replace(/=+$/, "");
  } catch {
    return null;
  }
}

/** The known_hosts host field for an address and port. */
export function knownHostField(address: string, port: number): string[] {
  if (port === 22) return [address];
  return ["[" + address + "]:" + port];
}

/**
 * Verify the pinned host key against the known_hosts file.
 *
 * Returns a fixed label on failure: the expected fingerprint and the seen
 * one are never returned to a caller that could log them.
 */
export function verifyHostKeyPin(
  knownHostsText: string,
  address: string,
  port: number,
  expectedFingerprint: string,
): { ok: boolean; error: string | null } {
  const wanted = knownHostField(address, port);
  const entries = parseKnownHosts(knownHostsText);
  const matches = entries.filter(e => e.hosts.some(h => wanted.includes(h)));
  if (matches.length !== 1 || matches[0]?.keyType !== "ssh-ed25519" || hostKeyFingerprint(matches[0].keyBlob) !== expectedFingerprint) return {ok:false,error:SSH_ERROR_PIN_MISMATCH};
  return {ok:true,error:null};
}

/**
 * Assert a file is root-owned and not writable by group or other.
 *
 * The known_hosts file and the askpass helper are the local trust anchors of
 * the pull: if the service account could rewrite either, the pin would be
 * worth nothing.
 */
export function assertRootOwnedFile(
  info: { uid: number; mode: number },
  label: string,
): void {
  if (info.uid !== 0) {
    throw new Error(label + " is not owned by root");
  }
  if ((info.mode & 0o022) !== 0) {
    throw new Error(label + " is group or world writable");
  }
}

/** Assert the askpass helper is root-owned, safe and executable. */
export function assertExecutableHelper(info: { uid: number; mode: number }): void {
  assertRootOwnedFile(info, "askpass helper");
  if ((info.mode & 0o111) === 0) {
    throw new Error("askpass helper is not executable");
  }
}

/**
 * Default transport: spawn ssh with a bounded, minimal environment.
 *
 * ssh's stderr is DRAINED AND DISCARDED. It is never kept, never logged
 * and never returned: a raw ssh message can carry a host name, a path or a
 * prompt, and there is no safe way to redact one here.
 */
export function defaultSshTransport(request: SshExecRequest): Promise<SshExecResult> {
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;

    const child = spawn(request.bin, request.argv, {
      env: request.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const kill = () => {
      child.kill("SIGKILL");
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, request.timeoutMs);

    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (request.signal?.aborted) {
      // The poll was abandoned before the child existed.
      aborted = true;
      kill();
    } else {
      request.signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length >= request.maxBytes) {
        truncated = true;
        return;
      }
      stdout = Buffer.concat([stdout, chunk]).subarray(0, request.maxBytes);
      if (stdout.length >= request.maxBytes) truncated = true;
    });

    // stderr is drained and thrown away on purpose.
    child.stderr.on("data", () => {
      /* discarded: a raw ssh message is never forwarded anywhere */
    });

    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        stdout: stdout.toString("utf8"),
        timedOut,
        aborted,
        truncated,
      });
    };

    child.on("error", () => settle(null));
    child.on("close", (code) => settle(code));

    if (request.stdin.length > 0) {
      child.stdin.on("error", () => {
        /* the child died before reading stdin; the close handler reports it */
      });
      child.stdin.end(request.stdin);
    } else {
      child.stdin.end();
    }
  });
}

interface RemoteEnvelope {
  ok: boolean;
  readAtMs: number | null;
  hostname: string | null;
  platform: string | null;
  jobs: unknown[];
  truncated: boolean;
  gateway: Record<string, unknown> | null;
  resources: Record<string, unknown> | null;
  error: string | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Parse the remote envelope. Never throws: a broken payload is a failure. */
export function parseRemoteEnvelope(
  text: string,
  maxBytes: number,
  nowMs: number,
): {
  ok: boolean;
  jobs: unknown[];
  logs: unknown[];
  truncated: boolean;
  gateway: Record<string, unknown> | null;
  resources: Record<string, unknown> | null;
  usage: UsageSummary | null;
  adhocRuns?: AdhocRuns | null;
  hostname: string | null;
  platform: string | null;
  error: string | null;
} {
  const fail = (error: string) => ({
    ok: false,
    jobs: [] as unknown[],
    logs: [] as unknown[],
    truncated: false,
    gateway: null,
    resources: null,
    usage: null,
    hostname: null,
    platform: null,
    error,
  });

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return fail(SSH_ERROR_OUTPUT_TOO_LARGE);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(SSH_ERROR_BAD_PAYLOAD);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.jobs) || typeof parsed.readAtMs !== "number" || !Number.isFinite(parsed.readAtMs) || Math.abs(parsed.readAtMs - nowMs) > 120000) return fail(SSH_ERROR_BAD_PAYLOAD);

  const gateway = isPlainObject(parsed.gateway) ? parsed.gateway : null;
  const resources = isPlainObject(parsed.resources) ? parsed.resources : null;
  // The remote host's own usage store, read by the same read-only helper
  // it runs for cron. A host with no usage store reports no usage at all,
  // which is never the same as reporting zero.
  const usage = normaliseUsage(parsed.usage, USAGE_MAX_MODELS);
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
  const error =
    typeof parsed.error === "string" && parsed.error.length > 0
      ? SSH_ERROR_REMOTE_FAILED
      : null;

  return {
    ok: parsed.ok === true && error === null,
    jobs,
    logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0,3) : [],
    truncated: parsed.truncated === true,
    gateway,
    resources,
    usage,
    ...(parsed.adhocRuns === undefined ? {} : { adhocRuns: normaliseAdhocRuns(parsed.adhocRuns) }),
    hostname: typeof parsed.hostname === "string" ? parsed.hostname : null,
    platform: typeof parsed.platform === "string" ? parsed.platform : null,
    error,
  };
}

/** Map the remote gateway document onto the gateway summary shape. */
export function mapRemoteGateway(raw: Record<string, unknown> | null): GatewaySummary | null {
  if (!raw) return null;
  const observed = raw.observed === true;
  if (!observed) return null;
  const failing = Array.isArray(raw.failing)
    ? raw.failing.filter((f): f is string => typeof f === "string").slice(0, 10)
    : [];
  const status = raw.ready === false || raw.coreReady === false || failing.length ? "degraded" : raw.ready === true ? "ready" : "unknown";
  return {
    status,
    lastSuccessAt: null,
    version: null,
    uptimeSeconds:
      typeof raw.uptimeMs === "number" && Number.isFinite(raw.uptimeMs)
        ? Math.floor(raw.uptimeMs / 1000)
        : null,
    ready: typeof raw.ready === "boolean" ? raw.ready : null,
    coreReady: typeof raw.coreReady === "boolean" ? raw.coreReady : null,
    failing,
    source: "readyz",
    eventLoopDelayP99Ms: finiteNumber(raw.eventLoopDelayP99Ms),
    eventLoopDelayMaxMs: null,
    cpuCoreRatio: null,
    mainThreadCoreRatio: null,
    workerCoreRatio: null,
    hostCpuUtilization: finiteNumber(raw.hostCpuUtilization),
    unitState: null,
    recentCrashCount: null,
  };
}

/** Map the remote resource document onto the resource summary shape. */
export function mapRemoteResources(
  raw: Record<string, unknown> | null,
): ResourceSummary {
  const source = raw ?? {};
  return {
    cpuPercent: finiteNumber(source.cpuPercent),
    load1: finiteNumber(source.load1),
    load5: finiteNumber(source.load5),
    load15: finiteNumber(source.load15),
    ramUsedBytes: finiteNumber(source.ramUsedBytes),
    ramTotalBytes: finiteNumber(source.ramTotalBytes),
    diskUsedBytes: finiteNumber(source.diskUsedBytes),
    diskTotalBytes: finiteNumber(source.diskTotalBytes),
  };
}

export class SshSource implements SourceAdapter {
  readonly id: string;
  readonly name: string;
  readonly origin = "remote" as const;
  private readonly host: SshHostConfig;
  private readonly knownHostsPath: string;
  private readonly askpassPath: string;
  private readonly sshBin: string;
  private readonly scriptPath: string;
  private readonly credentialsDirectory: string | null;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly transport: SshTransport;
  private readonly readKnownHosts: () => Promise<string>;
  private readonly statFile: (path: string) => Promise<{ uid: number; mode: number }>;
  private readonly readScript: () => Promise<string>;

  constructor(opts: SshSourceOptions) {
    const host = opts.host;
    if (!host || typeof host.id !== "string" || !isFixedHostId(host.id)) {
      throw new Error("ssh host requires an id");
    }
    if (!isLiteralCgnatAddress(host.address)) {
      throw new Error(
        "ssh host address is not a literal CGNAT address; refusing to pull a non-tailnet host",
      );
    }
    const port = host.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("ssh host port is out of range");
    }
    if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(host.hostKeyFingerprint)) {
      throw new Error("ssh host key fingerprint is not a SHA256 fingerprint");
    }
    if (host.credentialId !== "ssh-" + host.id) {
      throw new Error("ssh credential id is not an identifier");
    }
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(host.user)) {
      throw new Error("ssh user is not a plain account name");
    }

    this.id = host.id;
    this.name = host.name;
    this.host = host;
    this.knownHostsPath = opts.knownHostsPath ?? SSH_DEFAULT_KNOWN_HOSTS;
    this.askpassPath = opts.askpassPath ?? SSH_DEFAULT_ASKPASS;
    this.sshBin = opts.sshBin ?? "ssh";
    this.scriptPath = opts.scriptPath ?? defaultRemoteScriptPath();
    this.credentialsDirectory =
      opts.credentialsDirectory === undefined
        ? process.env.CREDENTIALS_DIRECTORY ?? null
        : opts.credentialsDirectory;
    this.timeoutMs = opts.timeoutMs ?? SSH_DEFAULT_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? SSH_DEFAULT_MAX_BYTES;
    this.transport = opts.transport ?? defaultSshTransport;
    this.readKnownHosts =
      opts.readKnownHosts ?? (() => readFile(this.knownHostsPath, "utf8"));
    this.statFile =
      opts.statFile ??
      (async (path: string) => {
        const info = await stat(path);
        return { uid: info.uid, mode: info.mode & 0o7777 };
      });
    this.readScript = opts.readScript ?? (() => readFile(this.scriptPath, "utf8"));
  }

  async poll(ctx: PollContext): Promise<AgentSnapshot> {
    const collectedAt = new Date(ctx.now).toISOString();

    // 1. The local trust anchors: root-owned known_hosts and askpass.
    let knownHostsText: string;
    try {
      const info = await this.statFile(this.knownHostsPath);
      assertRootOwnedFile(info, "known hosts");
      knownHostsText = await this.readKnownHosts();
    } catch {
      throw new Error(SSH_ERROR_PIN_UNREADABLE);
    }
    try {
      const info = await this.statFile(this.askpassPath);
      assertExecutableHelper(info);
    } catch {
      throw new Error(SSH_ERROR_ASKPASS_PERMISSIONS);
    }

    // 2. The pin is checked BEFORE anything is sent to the host.
    const pin = verifyHostKeyPin(
      knownHostsText,
      this.host.address,
      this.host.port ?? 22,
      this.host.hostKeyFingerprint,
    );
    if (!pin.ok) {
      throw new Error(pin.error ?? SSH_ERROR_PIN_MISMATCH);
    }

    // 2b. The credential must be reachable BY PATH only. Without a
    // credentials directory the askpass helper cannot find the secret,
    // so the pull is refused before a connection is attempted.
    if (!this.credentialsDirectory) {
      throw new Error(SSH_ERROR_CREDENTIALS_DIRECTORY);
    }

    // 3. The fixed payload: the read-only helper, pushed on stdin.
    let script: string;
    try {
      script = await this.readScript();
    } catch {
      throw new Error(SSH_ERROR_BAD_PAYLOAD);
    }

    // 4. One attempt, bounded in time and output.
    const request: SshExecRequest = {
      bin: this.sshBin,
      argv: buildSshArgv(this.host, this.knownHostsPath),
      env: buildSshEnv({
        askpassPath: this.askpassPath,
        credentialId: this.host.credentialId,
        credentialsDirectory: this.credentialsDirectory,
      }),
      stdin: script,
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxBytes,
      signal: ctx.signal,
    };

    const result = await this.transport(request);
    if (result.aborted) {
      throw new Error(SSH_ERROR_ABORTED);
    }
    if (result.timedOut) {
      throw new Error(SSH_ERROR_TIMEOUT);
    }
    if (result.truncated) {
      throw new Error(SSH_ERROR_OUTPUT_TOO_LARGE);
    }
    if (result.code !== 0) {
      throw new Error(SSH_ERROR_CONNECT_FAILED);
    }

    // 5. Map the envelope onto the snapshot contract.
    const envelope = parseRemoteEnvelope(result.stdout, this.maxBytes, ctx.now);
    if (!envelope.ok) {
      throw new Error(envelope.error ?? SSH_ERROR_REMOTE_FAILED);
    }

    const jobs = envelope.jobs
      .map((raw) => mapCronJob(raw, ctx.now))
      .filter((j): j is Record<string, unknown> => j !== null);
    const gateway = mapRemoteGateway(envelope.gateway);
    const resources = mapRemoteResources(envelope.resources);

    const decision = deriveAgentStatus({
      jobs,
      cronFailed: false,
      cronTruncated: envelope.truncated,
      gateway,
    });

    // The origin is decided here, never by the peer: a remote host cannot
    // claim to be local.
    return projectSnapshot({
      agentId: this.id,
      name: this.name,
      hostname: envelope.hostname ?? this.host.address,
      platform: envelope.platform ?? "unknown",
      status: decision.status,
      task: decision.task,
      activity: decision.activity,
      tool: null,
      jobs,
      adhocRuns: envelope.adhocRuns,
      gateway,
      resources,
      tokens: envelope.usage
        ? {
            totalTokens: envelope.usage.day.tokens.total,
            costUsd: envelope.usage.day.cost.amount,
            source: "reported",
            usage: envelope.usage,
          }
        : { totalTokens: null, costUsd: null, source: "unavailable", usage: null },
      logs: envelope.logs,
      collectedAt,
      health: decision.health,
      origin: "remote",
      errorReason: decision.errorReason,
    });
  }
}
