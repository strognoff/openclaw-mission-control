import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the live-activity browser suite.
 *
 * It boots the built dashboard (base path "/agents") against the fixture API
 * (tests/support/fixture-api.mjs), which answers the real read-only V2 API
 * routes with the real stored snapshot shapes. The fixture API runs inside the
 * harness process, so the suite never touches the deployed dashboard, the
 * real API or any real fleet data.
 *
 * The existing configs (playwright.config.ts for @smoke and
 * playwright.auth.config.ts for the login redirect) are left untouched.
 */

const PORT = process.env.MC_ACTIVITY_PORT || "3211";
const API_PORT = process.env.MC_ACTIVITY_API_PORT || "8797";
const BASE = (
  process.env.MC_DASHBOARD_BASE_URL || `http://127.0.0.1:${PORT}/agents`
).replace(/\/+$/, "");

// A second harness, serving the deliberately bulky fixture: a board with
// more cards in a lane than the per-lane cap. It is a separate dashboard
// and API pair so the default fixture — and every test that uses it — is
// left exactly as it was.
const VOLUME_PORT = process.env.MC_VOLUME_PORT || "3212";
const VOLUME_API_PORT = process.env.MC_VOLUME_API_PORT || "8798";
const VOLUME_BASE = (
  process.env.MC_VOLUME_DASHBOARD_BASE_URL ||
  `http://127.0.0.1:${VOLUME_PORT}/agents`
).replace(/\/+$/, "");

export default defineConfig({
  testDir: "./tests",
  // Anchored on the tests directory, so the match is on the spec file name
  // and not on anything that happens to sit in the path above it (a
  // checkout directory called "token-cost-..." used to pull every other
  // spec into this suite).
  testMatch:
    /\/tests\/(agent-activity|kanban-(?:board|responsive)[^/]*|token-cost[^/]*)\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  timeout: 60_000,
  use: {
    baseURL: BASE,
    trace: "retain-on-failure",
    channel: process.env.MC_PW_CHANNEL || undefined,
  },
  webServer: [
    {
      command: `node tests/support/activity-server.mjs ${PORT} ${API_PORT}`,
      url: `${BASE}/login`,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: `node tests/support/activity-server.mjs ${VOLUME_PORT} ${VOLUME_API_PORT} volume`,
      url: `${VOLUME_BASE}/login`,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});