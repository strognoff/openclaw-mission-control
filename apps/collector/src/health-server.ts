/**
 * Collector runner — loopback health endpoint.
 *
 * A tiny HTTP server on 127.0.0.1 that reports what the collector is
 * doing: last poll, last push, consecutive failures, and the health of
 * every source. It never returns a token, a path to a key, or a raw
 * error blob — only counts, statuses and short labels.
 *
 * It binds to loopback only. If it has to be reachable from elsewhere,
 * put it behind the same nginx allow/deny rules as the rest of Mission
 * Control rather than widening the bind address.
 */

import { createServer, type Server } from "node:http";

export interface HealthSourceView {
  id: string;
  name: string;
  origin: string;
  health: string;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  inFlight: boolean;
}

export interface HealthView {
  ok: boolean;
  startedAt: number;
  lastPollAt: number | null;
  lastPushAt: number | null;
  lastPushOk: boolean | null;
  lastPushStatus: number | null;
  lastPushError: string | null;
  consecutivePushFailures: number;
  polls: number;
  pushes: number;
  sources: HealthSourceView[];
}

export interface HealthServerHandle {
  close: () => Promise<void>;
  port: number;
}

export function startHealthServer(opts: {
  host: string;
  port: number;
  view: () => HealthView;
}): Promise<HealthServerHandle> {
  const server: Server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    const view = opts.view();
    const body = JSON.stringify(view);
    res.writeHead(view.ok ? 200 : 503, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.removeListener("error", reject);
      const address = server.address();
      const port =
        address && typeof address === "object" ? address.port : opts.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}