/**
 * Collector runner — entry point.
 *
 * Wires four fixed SSH sources into the bounded collector and pushes each
 * snapshot to Mission Control. Read-only with respect to the host:
 * the only writes are the outbound snapshot POSTs.
 *
 * Usage:
 *   MC_COLLECTOR_CONFIG=/etc/openclaw-mission-control/collector.json \
 *     node dist/run.js
 *
 * The admin key is read from the environment (MC_COLLECTOR_ADMIN_KEY) or
 * from a 0600 key file. It is never written to the config, never logged,
 * and never returned by the health endpoint.
 */

import { Collector, SshSource, projectSnapshot } from "@openclaw-mc/collector";
import { ConfigError, loadConfig } from "./config.js";
import { startHealthServer, type HealthView } from "./health-server.js";
import { pushSnapshot } from "./push.js";

const DEFAULT_CONFIG_PATH = "/etc/openclaw-mission-control/collector.json";

function stamp(): string {
  return new Date().toISOString();
}

function log(level: string, message: string): void {
  process.stdout.write(`[${stamp()}] ${level} ${message}\n`);
}

async function main(): Promise<void> {
  const configPath = process.env.MC_COLLECTOR_CONFIG || DEFAULT_CONFIG_PATH;

  let loaded;
  try {
    loaded = loadConfig(configPath);
  } catch (err) {
    if (err instanceof ConfigError) {
      log("error", "config error: " + err.message);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }

  const { config, adminKey } = loaded;

  const state = {
    startedAt: Date.now(),
    lastPollAt: null as number | null,
    lastPushAt: null as number | null,
    lastPushOk: null as boolean | null,
    lastPushStatus: null as number | null,
    lastPushError: null as string | null,
    consecutivePushFailures: 0,
    polls: 0,
    pushes: 0,
  };

  if (config.hosts.length !== 4 || !process.env.CREDENTIALS_DIRECTORY) {
    log("error", "protected four-host configuration required");
    process.exit(78);
  }
  const sources = config.hosts.map(host => new SshSource({ host, timeoutMs: Math.min(config.timeoutMs, 15000) }));
  const collector = new Collector({
    sources,
    intervalSeconds: config.intervalSeconds,
    jitterMs: config.jitterMs,
    timeoutMs: config.timeoutMs,
    staleAfterMs: config.staleAfterMs,
    logger: {
      info: (m) => log("info", m),
      warn: (m) => log("warn", m),
      error: (m) => log("error", m),
    },
    onSnapshot: async (snapshot) => {
      state.lastPollAt = Date.now();
      state.polls++;
      const result = await pushSnapshot({
        apiBase: config.apiBase,
        adminKey,
        snapshot,
        timeoutMs: config.pushTimeoutMs,
      });
      state.lastPushAt = result.at;
      state.lastPushOk = result.ok;
      state.lastPushStatus = result.status;
      state.lastPushError = result.error;
      state.pushes++;
      if (result.ok) {
        state.consecutivePushFailures = 0;
      } else {
        state.consecutivePushFailures++;
        log(
          "warn",
          "push failed (" +
            state.consecutivePushFailures +
            " in a row): " +
            (result.error ?? "unknown"),
        );
      }
    },
    onError: (sourceId) => {
      log("warn", "source " + sourceId + " snapshot pull failed");
      const host = config.hosts.find(h => h.id === sourceId);
      if (!host) return;
      // A failed attempt is an observation of collector reachability only,
      // not proof the agent is offline. Never retain a green first paint.
      void pushSnapshot({ apiBase: config.apiBase, adminKey,
        timeoutMs: config.pushTimeoutMs, snapshot: projectSnapshot({
          agentId: host.id, name: host.name, hostname: host.address,
          platform: "unknown", status: "UNKNOWN", health: "unreachable",
          origin: "remote", collectedAt: new Date().toISOString(),
          errorReason: "Snapshot pull failed; gateway state unknown", jobs: [],
          gateway: null, resources: null, tokens: null, logs: [],
        }) });
    },
  });

  const health = await startHealthServer({
    host: config.healthHost,
    port: config.healthPort,
    view: (): HealthView => {
      const sources = collector.status().map((s) => ({
        id: s.id,
        name: s.name,
        origin: s.origin,
        health: s.health,
        lastSuccessAt: s.lastSuccessAt,
        consecutiveFailures: s.consecutiveFailures,
        lastError: s.lastError,
        inFlight: s.inFlight,
      }));
      return {
        ok:
          state.consecutivePushFailures === 0 &&
          sources.every((s) => s.health === "ok" || s.health === "unknown"),
        startedAt: state.startedAt,
        lastPollAt: state.lastPollAt,
        lastPushAt: state.lastPushAt,
        lastPushOk: state.lastPushOk,
        lastPushStatus: state.lastPushStatus,
        lastPushError: state.lastPushError,
        consecutivePushFailures: state.consecutivePushFailures,
        polls: state.polls,
        pushes: state.pushes,
        sources,
      };
    },
  });

  log(
    "info",
    "collector up: agent=" +
      config.agentId +
      " api=" +
      config.apiBase +
      " interval=" +
      config.intervalSeconds +
      "s health=" +
      config.healthHost +
      ":" +
      health.port,
  );

  collector.start();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log("info", "shutting down");
    collector.stop();
    await health.close();
    process.exit(0);
  };

  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
}

void main().catch((err) => {
  log("error", "fatal: " + (err as Error).message.slice(0, 200));
  process.exit(1);
});