#!/usr/bin/env node
/**
 * Fixture API for the Mission Control dashboard browser tests.
 *
 * It answers the same read-only routes the real V2 API answers, with the
 * real response envelopes and the real stored shapes, backed by the
 * synthetic fixture data in fixture-data.mjs.
 *
 * Routes:
 *   GET /v1/agents                    -> { agents }
 *   GET /v1/agents/:id                -> { agent, events, runs }
 *   GET /v1/agents/snapshots?limit=   -> { snapshots }   (newest first)
 *   GET /v1/agents/:id/snapshots      -> { snapshots }
 *   GET /v1/agents/events/recent      -> { events }
 *   GET /v1/agents/events/stream      -> SSE (hello + keep-alive)
 *
 * The admin key is the fixture key; no real credential is used or read.
 */

import http from "node:http";
import {
  buildFixtureData,
  buildVolumeFixtureData,
  FIXTURE_ADMIN_KEY,
} from "./fixture-data.mjs";

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

/**
 * Start the fixture API.
 *
 * @param {number} port TCP port to bind on 127.0.0.1
 * @param {{dataset?: "default" | "volume"}} [options] which fixture to serve
 * @returns {Promise<{server: import("node:http").Server, close: () => Promise<void>}>}
 */
export function startFixtureApi(port, options = {}) {
  const build =
    options.dataset === "volume" ? buildVolumeFixtureData : buildFixtureData;

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    if (auth !== "Bearer " + FIXTURE_ADMIN_KEY) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const limit = Number(url.searchParams.get("limit") || "50") || 50;
    const data = build();
    const prefix = "/v1/agents";

    if (!url.pathname.startsWith(prefix)) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    const rest = url.pathname.slice(prefix.length);

    // SSE stream — the browser's EventSource subscribes here.
    if (rest === "/events/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write("event: hello\ndata: {\"type\":\"hello\"}\n\n");
      const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
      req.on("close", () => clearInterval(keepAlive));
      return;
    }

    if (rest === "" || rest === "/") {
      sendJson(res, 200, { agents: data.agents });
      return;
    }

    if (rest === "/snapshots") {
      // Newest first, like the real API.
      const snapshots = [...data.snapshots]
        .sort(
          (a, b) => Date.parse(b.collectedAt) - Date.parse(a.collectedAt)
        )
        .slice(0, limit);
      sendJson(res, 200, { snapshots });
      return;
    }

    if (rest === "/events/recent") {
      const events = [...data.events]
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
        .slice(0, limit);
      sendJson(res, 200, { events });
      return;
    }

    const parts = rest.split("/").filter(Boolean);

    if (parts.length === 1) {
      const found = data.agents.find((a) => a.id === parts[0]);
      if (!found) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      sendJson(res, 200, {
        agent: found,
        events: data.events.filter((e) => e.agentId === found.id),
        runs: data.runs.filter((r) => r.agentId === found.id),
      });
      return;
    }

    if (parts.length === 2 && parts[1] === "snapshots") {
      const found = data.agents.find((a) => a.id === parts[0]);
      if (!found) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const snapshots = data.snapshots
        .filter((s) => s.agentId === found.id)
        .sort((a, b) => Date.parse(b.collectedAt) - Date.parse(a.collectedAt))
        .slice(0, limit);
      sendJson(res, 200, { snapshots });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve({
        server,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

// Standalone mode: `node tests/support/fixture-api.mjs <port>`
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] || process.env.MC_FIXTURE_API_PORT || 8797);
  await startFixtureApi(port);
  console.log(`fixture api listening on http://127.0.0.1:${port}/v1/agents`);
}
