import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the owner login/logout redirect regression suite.
 *
 * It starts its own dashboard instance (built with the "/agents" base path)
 * with a fixture owner token, so the browser tests are self-contained and
 * never touch the deployed dashboard. The existing smoke config
 * (playwright.config.ts) is left untouched.
 */

const PORT = process.env.MC_TEST_PORT || "3210";
const BASE = (
  process.env.MC_DASHBOARD_BASE_URL || `http://127.0.0.1:${PORT}/agents`
).replace(/\/+$/, "");

export default defineConfig({
  testDir: "./tests",
  testMatch: /auth-redirect\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  timeout: 60_000,
  use: {
    baseURL: BASE,
    trace: "retain-on-failure",
    channel: process.env.MC_PW_CHANNEL || undefined,
  },
  webServer: {
    command: `node tests/support/test-server.mjs ${PORT}`,
    url: `${BASE}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: "pipe",
    stderr: "pipe",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
