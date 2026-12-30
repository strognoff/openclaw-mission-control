#!/usr/bin/env node
/**
 * Local dashboard + fixture API for the live-activity browser suite.
 *
 * Two processes live in this harness:
 *
 *   1. the fixture API (tests/support/fixture-api.mjs) on 127.0.0.1:8797,
 *      answering the same read-only routes the real V2 API answers with the
 *      real stored shapes;
 *   2. the built Next.js dashboard (standalone output with the static assets
 *      copied in, exactly like production — see ops/v2/README.md) on
 *      127.0.0.1:3211 under the "/agents" base path, pointed at the fixture
 *      API.
 *
 * No real credential, no real host and no real fleet data are involved.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureApi } from "./fixture-api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(here, "..", "..");

const webPort = process.argv[2] || process.env.MC_ACTIVITY_PORT || "3211";
const apiPort = process.argv[3] || process.env.MC_ACTIVITY_API_PORT || "8797";
// Which fixture the API serves: "default" or "volume" (a fleet-sized one).
const dataset = process.argv[4] || process.env.MC_ACTIVITY_DATASET || "default";

const standaloneApp = path.join(
  dashboardDir,
  ".next",
  "standalone",
  "apps",
  "dashboard",
);

if (!fs.existsSync(path.join(standaloneApp, "server.js"))) {
  console.error(
    "Missing standalone build. Run `npm run build:test` before this harness.",
  );
  process.exit(1);
}

// The standalone output does not contain the static assets: production copies
// them into the standalone app path, so the test harness does the same.
const staticSrc = path.join(dashboardDir, ".next", "static");
if (fs.existsSync(staticSrc)) {
  fs.cpSync(staticSrc, path.join(standaloneApp, ".next", "static"), {
    recursive: true,
    force: true,
  });
}
const publicSrc = path.join(dashboardDir, "public");
if (fs.existsSync(publicSrc)) {
  fs.cpSync(publicSrc, path.join(standaloneApp, "public"), {
    recursive: true,
    force: true,
  });
}

const fixture = await startFixtureApi(Number(apiPort), { dataset });

const env = {
  ...process.env,
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  HOSTNAME: "127.0.0.1",
  PORT: String(webPort),
  MC_DASHBOARD_BASE_PATH: "/agents",
  MC_OWNER_TOKEN:
    process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789",
  MC_ADMIN_KEY: process.env.MC_ADMIN_KEY || "00000000000000000000000000000000",
  MC_API_URL: `http://127.0.0.1:${apiPort}/v1/agents`,
};

const child = spawn(process.execPath, [path.join(standaloneApp, "server.js")], {
  cwd: standaloneApp,
  env,
  stdio: "inherit",
});

const stop = async () => {
  if (!child.killed) child.kill("SIGTERM");
  await fixture.close();
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

child.on("exit", async (code) => {
  await fixture.close();
  process.exit(code ?? 0);
});