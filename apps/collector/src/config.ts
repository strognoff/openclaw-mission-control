/**
 * Collector runner — configuration.
 *
 * Design rules (these are enforced, not documented-and-hoped):
 *
 *  1. The config file must be mode 0600 (or stricter) and owned by the
 *     user running the collector. A world-readable config is refused.
 *  2. The admin key is NEVER stored in the config file. It comes from
 *     an environment variable or from a separate 0600 key file. That
 *     makes it impossible to leak the key by copying the config.
 *  3. Every value has a bounded, sane default. There is no way to
 *     configure an unbounded interval or an unbounded output size.
 */

import { readFileSync, statSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { FIXED_HOST_IDS, isFixedHostId, isLiteralCgnatAddress, type SshHostConfig } from "@openclaw-mc/collector";

export interface CollectorConfig {
  hosts: SshHostConfig[];
  /** Stable agent id reported to Mission Control. */
  agentId: string;
  /** Display name. */
  name: string;
  /** API base, including the /v1/agents suffix. */
  apiBase: string;
  /** Name of the environment variable holding the admin key. */
  adminKeyEnv: string;
  /** Path to a 0600 file holding the admin key (alternative to the env var). */
  adminKeyFile: string | null;
  /** Poll cadence. */
  intervalSeconds: number;
  /** Random extra delay per poll. */
  jitterMs: number;
  /** Per-poll timeout. */
  timeoutMs: number;
  /** A snapshot older than this is reported stale. */
  staleAfterMs: number;
  /** Directory holding the OpenClaw day logs. */
  logDir: string;
  /** OpenClaw CLI binary. */
  openclawBin: string;
  /** Loopback health endpoint. */
  healthHost: string;
  healthPort: number;
  /** Timeout for a single push to the API. */
  pushTimeoutMs: number;
  /** Absolute path of the config file that was loaded. */
  configPath: string;
}

export interface LoadedConfig {
  config: CollectorConfig;
  /** The admin key. Never logged, never returned by the health endpoint. */
  adminKey: string;
}

export class ConfigError extends Error {}

const DEFAULTS: Omit<CollectorConfig, "configPath"> = {
  hosts: [],
  agentId: "quinn-local",
  name: "Quinn",
  apiBase: "http://127.0.0.1:8794/v1/agents",
  adminKeyEnv: "MC_COLLECTOR_ADMIN_KEY",
  adminKeyFile: null,
  intervalSeconds: 60,
  jitterMs: 15000,
  timeoutMs: 20000,
  staleAfterMs: 180000,
  logDir: "~/.openclaw/logs",
  openclawBin: "openclaw",
  healthHost: "127.0.0.1",
  healthPort: 8793,
  pushTimeoutMs: 10000,
};

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

function requireInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(name + " must be a number");
  }
  if (value < min || value > max) {
    throw new ConfigError(name + " must be between " + min + " and " + max);
  }
  return Math.floor(value);
}

function requireString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(name + " must be a non-empty string");
  }
  if (value.length > max) {
    throw new ConfigError(name + " must be at most " + max + " characters");
  }
  return value;
}

/**
 * Assert the file is private to the owner.
 *
 * Group and other must have no access at all. The owner bits must be
 * readable, otherwise the collector cannot read its own config.
 */
export function assertPrivateFile(path: string): void {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    throw new ConfigError("cannot read " + path);
  }
  if (!st.isFile()) {
    throw new ConfigError(path + " is not a regular file");
  }
  const mode = st.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new ConfigError(
      path +
        " is group/world accessible (mode " +
        mode.toString(8) +
        "); expected 0600 or stricter",
    );
  }
  if ((mode & 0o400) === 0) {
    throw new ConfigError(path + " is not readable by the owner");
  }
}

/** Parse and validate a config object (already read from disk). */
function parseHosts(value: unknown): SshHostConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length !== FIXED_HOST_IDS.length) throw new ConfigError("hosts must contain exactly four fixed agents");
  const seen = new Set<string>();
  const addresses = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("invalid host entry");
    const h = raw as Record<string, unknown>;
    if (Object.keys(h).some(k => !["id","name","address","port","user","hostKeyFingerprint","credentialId"].includes(k))) throw new ConfigError("unexpected host field");
    const id = requireString(h.id, "host.id", 32);
    const address = requireString(h.address, "host.address", 15);
    const user = requireString(h.user, "host.user", 32);
    const hostKeyFingerprint = requireString(h.hostKeyFingerprint, "host fingerprint", 50);
    const credentialId = requireString(h.credentialId, "host credential id", 32);
    if (!isFixedHostId(id) || seen.has(id)) throw new ConfigError("unknown or duplicate host id");
    if (!isLiteralCgnatAddress(address) || address !== address.trim() || addresses.has(address)) throw new ConfigError("invalid or duplicate Tailscale IP");
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user) || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKeyFingerprint) || credentialId !== "ssh-" + id) throw new ConfigError("invalid pinned host or credential identifier");
    seen.add(id); addresses.add(address);
    return {id, name: requireString(h.name, "host.name", 120), address, port: requireInt(h.port ?? 22,"host.port",1,65535), user, hostKeyFingerprint, credentialId};
  });
}

export function parseConfig(raw: unknown, configPath: string): CollectorConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError("config must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;

  if (obj.adminKey !== undefined) {
    throw new ConfigError(
      "config must not contain an adminKey; use adminKeyEnv or adminKeyFile",
    );
  }

  const apiBaseRaw = requireString(obj.apiBase ?? DEFAULTS.apiBase, "apiBase", 512);

  const config: CollectorConfig = {
    ...DEFAULTS,
    hosts: parseHosts(obj.hosts),
    agentId: requireString(obj.agentId ?? DEFAULTS.agentId, "agentId", 128),
    name: requireString(obj.name ?? DEFAULTS.name, "name", 120),
    apiBase: apiBaseRaw.replace(/\/+$/, ""),
    adminKeyEnv: requireString(
      obj.adminKeyEnv ?? DEFAULTS.adminKeyEnv,
      "adminKeyEnv",
      128,
    ),
    adminKeyFile:
      obj.adminKeyFile === null || obj.adminKeyFile === undefined
        ? null
        : requireString(obj.adminKeyFile, "adminKeyFile", 512),
    intervalSeconds: requireInt(
      obj.intervalSeconds ?? DEFAULTS.intervalSeconds,
      "intervalSeconds",
      15,
      3600,
    ),
    jitterMs: requireInt(obj.jitterMs ?? DEFAULTS.jitterMs, "jitterMs", 0, 300000),
    timeoutMs: requireInt(obj.timeoutMs ?? DEFAULTS.timeoutMs, "timeoutMs", 1000, 120000),
    staleAfterMs: requireInt(
      obj.staleAfterMs ?? DEFAULTS.staleAfterMs,
      "staleAfterMs",
      10000,
      3600000,
    ),
    logDir: requireString(obj.logDir ?? DEFAULTS.logDir, "logDir", 512),
    openclawBin: requireString(obj.openclawBin ?? DEFAULTS.openclawBin, "openclawBin", 256),
    healthHost: requireString(obj.healthHost ?? DEFAULTS.healthHost, "healthHost", 64),
    healthPort: requireInt(obj.healthPort ?? DEFAULTS.healthPort, "healthPort", 1, 65535),
    pushTimeoutMs: requireInt(
      obj.pushTimeoutMs ?? DEFAULTS.pushTimeoutMs,
      "pushTimeoutMs",
      1000,
      60000,
    ),
    configPath,
  };

  if (config.apiBase !== "http://127.0.0.1:8794/v1/agents") throw new ConfigError("apiBase must be an http loopback URL for V2");
  if (config.healthHost !== "127.0.0.1" || config.healthPort !== 8793) throw new ConfigError("health must bind V2 loopback port 8793");
  return config;
}

/** systemd DynamicUser mounts credentials root:root 0440 in a protected
 * /run/credentials/<unit> directory (0550). This is NOT a general group-readable
 * file exception. Both exact paths and owner/mode are checked.
 */
export function assertMountedCredential(path: string, directory: string, name: "api-key"|"collector-config"): void {
  const exact = "/run/credentials/menuboard-mc-v2-collector.service";
  if (directory !== exact || path !== exact + "/" + name) throw new ConfigError("invalid service credential path");
  const dir = lstatSync(exact);
  const file = lstatSync(path);
  if (!dir.isDirectory() || dir.uid !== 0 || dir.gid !== 0 || (dir.mode & 0o227) !== 0 ||
      !file.isFile() || file.uid !== 0 || file.gid !== 0 || ![0o400,0o440].includes(file.mode & 0o777)) {
    throw new ConfigError("unsafe service credential mount");
  }
}

/** Read the admin key from the environment or the key file. */
export function resolveAdminKey(
  config: CollectorConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.CREDENTIALS_DIRECTORY) {
    const credential = resolve(env.CREDENTIALS_DIRECTORY, "api-key");
    assertMountedCredential(credential, env.CREDENTIALS_DIRECTORY, "api-key");
    const key = readFileSync(credential, "utf8").trim();
    if (key.length < 32) throw new ConfigError("invalid API credential");
    return key;
  }
  const fromEnv = env[config.adminKeyEnv];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();

  if (config.adminKeyFile) {
    const path = expandHome(config.adminKeyFile);
    assertPrivateFile(path);
    const key = readFileSync(path, "utf8").trim();
    if (key.length > 0) return key;
  }

  throw new ConfigError(
    "no admin key: set " +
      config.adminKeyEnv +
      " or point adminKeyFile at a 0600 key file",
  );
}

/** Load the config file and the admin key. */
export function loadConfig(
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadedConfig {
  const path = expandHome(configPath);
  if (env.CREDENTIALS_DIRECTORY) assertMountedCredential(path,env.CREDENTIALS_DIRECTORY,"collector-config");
  else assertPrivateFile(path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(
      "cannot parse " + path + ": " + (err as Error).message.slice(0, 120),
    );
  }

  const config = parseConfig(parsed, path);
  const adminKey = resolveAdminKey(config, env);
  return { config, adminKey };
}

export { expandHome };