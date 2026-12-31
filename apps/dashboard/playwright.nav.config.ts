import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the dashboard navigation browser suite.
 *
 * It boots the built dashboard (base path "/agents") against the fixture
 * API (tests/support/fixture-api.mjs), which answers the real read-only V2
 * API routes with the real stored snapshot shapes. The fixture API runs
 * inside the harness process, so the suite never touches the deployed
 * dashboard, the real API, a real credential or any real fleet data.
 *
 * The other configs (playwright.config.ts for @smoke,
 * playwright.auth.config.ts for the login redirect and
 * playwright.activity.config.ts for the live-activity board) are left
 * untouched.
 */

const PORT = process.env.MC_NAV_PORT || "3213";
const API_PORT = process.env.MC_NAV_API_PORT || "8799";
const BASE = (
  process.env.MC_DASHBOARD_BASE_URL || `http://127.0.0.1:${PORT}/agents`
).replace(/\/+$/, "");

export default defineConfig({
  testDir: "./tests",
  testMatch: /section-nav\.spec\.ts/,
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
  ],
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});