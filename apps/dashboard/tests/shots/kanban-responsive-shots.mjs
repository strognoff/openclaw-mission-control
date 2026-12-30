/**
 * Capture the Kanban board at desktop and phone widths.
 *
 * Runs against the same local harness the Playwright suite uses: the built
 * dashboard on 127.0.0.1:3211 under the "/agents" base path, backed by the
 * fixture API. Nothing real is contacted.
 *
 * Usage: node tests/shots/kanban-responsive-shots.mjs <outDir>
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(here, "..", "..");
const outDir = path.resolve(process.argv[2] || "/tmp/mc-shots");

const OWNER_TOKEN =
  process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789";
const BASE = "http://127.0.0.1:3211/agents";

function dashboardUrl(route) {
  return new URL(route.replace(/^\//, ""), BASE + "/").toString();
}

async function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`server not ready: ${url}`);
}

const harness = spawn(
  "node",
  [path.join(dashboardDir, "tests", "support", "activity-server.mjs"), "3211", "8797"],
  { cwd: dashboardDir, stdio: "inherit" },
);

try {
  await waitForServer(`${BASE}/login`);

  const browser = await chromium.launch();
  const shots = [
    { name: "kanban-1440-desktop", width: 1440, height: 900 },
    { name: "kanban-1920-desktop", width: 1920, height: 1080 },
    { name: "kanban-390-phone", width: 390, height: 844 },
  ];

  fs.mkdirSync(outDir, { recursive: true });

  for (const shot of shots) {
    const context = await browser.newContext({
      viewport: { width: shot.width, height: shot.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    await page.goto(dashboardUrl("/login"));
    await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
    await page.getByRole("button", { name: /Sign in/i }).click();
    await page.waitForURL((url) => !url.pathname.includes("/login"));

    const board = page.getByTestId("kanban-board");
    if (!(await board.isVisible().catch(() => false))) {
      await page.getByTestId("live-activity-tab-kanban").click();
    }
    await board.waitFor({ state: "visible" });
    await page.waitForTimeout(700);

    const file = path.join(outDir, `${shot.name}.png`);
    await page.screenshot({ path: file });
    const bytes = fs.statSync(file).size;
    console.log(`shot ${shot.name} ${shot.width}x${shot.height} -> ${file} (${bytes} bytes)`);

    await context.close();
  }

  await browser.close();
} finally {
  harness.kill("SIGTERM");
}
