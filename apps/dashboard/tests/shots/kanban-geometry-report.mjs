/**
 * Print the board's real geometry at desktop and phone widths.
 *
 * This is the numeric evidence behind the screenshots: for each width it
 * reports the page's horizontal overflow, the board's own overflow, every
 * lane's width and whether the lane is fully inside the visible board.
 *
 * Usage: node tests/shots/kanban-geometry-report.mjs
 */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const dashboardDir = path.resolve(here, "..", "..");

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
  { cwd: dashboardDir, stdio: "ignore" },
);

try {
  await waitForServer(`${BASE}/login`);
  const browser = await chromium.launch();

  for (const width of [1440, 1920, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 900 },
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
    await page.waitForTimeout(500);

    const geo = await page.evaluate(() => {
      const region = document.querySelector(
        '[data-testid="kanban-scroll"]',
      );
      const doc = document.documentElement;
      const r = region.getBoundingClientRect();
      const lanes = Array.from(
        document.querySelectorAll('[data-testid="kanban-lane"]'),
      ).map((node) => {
        const el = node;
        const lr = el.getBoundingClientRect();
        return {
          lane: el.dataset.lane ?? "",
          left: Math.round(lr.left),
          right: Math.round(lr.right),
          width: Math.round(lr.width),
          fullyVisible: lr.left >= r.left - 1 && lr.right <= r.right + 1,
        };
      });
      return {
        pageOverflow: doc.scrollWidth - doc.clientWidth,
        boardOverflow: region.scrollWidth - region.clientWidth,
        boardLeft: Math.round(r.left),
        boardRight: Math.round(r.right),
        viewport: doc.clientWidth,
        lanes,
      };
    });

    const widths = geo.lanes.map((l) => l.width);
    const gutter = geo.boardLeft;
    console.log(
      `\n=== viewport ${width}px ===\n` +
        `page horizontal overflow : ${geo.pageOverflow}px\n` +
        `board horizontal overflow: ${geo.boardOverflow}px\n` +
        `left gutter: ${gutter}px  (board ${geo.boardLeft}..${geo.boardRight} of ${geo.viewport})\n` +
        `lane count: ${geo.lanes.length}  widths: ${widths.join(", ")}\n` +
        `lane width spread: ${Math.max(...widths) - Math.min(...widths)}px\n` +
        `all lanes fully visible: ${geo.lanes.every((l) => l.fullyVisible)}\n` +
        geo.lanes.map((l) => `  - ${l.lane}: ${l.width}px  visible=${l.fullyVisible}`).join("\n"),
    );

    await context.close();
  }

  await browser.close();
} finally {
  harness.kill("SIGTERM");
}
