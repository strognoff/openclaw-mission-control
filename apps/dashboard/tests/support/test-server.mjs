#!/usr/bin/env node
/**
 * Local dashboard server for the auth redirect regression suite.
 *
 * Starts the built Next.js dashboard the same way production does (standalone
 * output with the static assets copied into the standalone app path, see
 * ops/v2/README.md) on the "/agents" base path and with a fixture owner
 * token, so the browser login/logout flow can be exercised end to end.
 *
 * No real credential is used or read.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(here, "..", "..");
const port = process.argv[2] || process.env.MC_TEST_PORT || "3210";

const standaloneApp = path.join(
  dashboardDir,
  ".next",
  "standalone",
  "apps",
  "dashboard",
);

// The standalone output does not contain the static assets: production
// copies them into the standalone app path, so the test server does the same.
const staticSrc = path.join(dashboardDir, ".next", "static");
if (fs.existsSync(staticSrc)) {
  fs.cpSync(staticSrc, path.join(standaloneApp, ".next", "static"), {
    recursive: true,
  });
}
const publicSrc = path.join(dashboardDir, "public");
if (fs.existsSync(publicSrc)) {
  fs.cpSync(publicSrc, path.join(standaloneApp, "public"), { recursive: true });
}

const env = {
  ...process.env,
  NODE_ENV: "production",
  NEXT_TELEMETRY_DISABLED: "1",
  HOSTNAME: "127.0.0.1",
  PORT: port,
  MC_DASHBOARD_BASE_PATH: "/agents",
  MC_OWNER_TOKEN:
    process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789",
  MC_ADMIN_KEY:
    process.env.MC_ADMIN_KEY || "00000000000000000000000000000000",
  MC_API_URL: process.env.MC_API_URL || "http://127.0.0.1:8794/v1/agents",
};

const child = spawn(process.execPath, [path.join(standaloneApp, "server.js")], {
  cwd: standaloneApp,
  env,
  stdio: "inherit",
});

const stop = () => {
  if (!child.killed) child.kill("SIGTERM");
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("exit", (code) => process.exit(code ?? 0));
