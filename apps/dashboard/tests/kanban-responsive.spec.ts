/**
 * Browser tests for the responsive layout of the live Kanban board.
 *
 * The problem these lock down
 * ---------------------------
 * The board used to sit inside a page container capped at 1280px, and each
 * lane carried a fixed width of 304px. Five lanes and their gaps needed
 * 1568px inside a 1216px content box, so on a 1440px or 1920px desktop
 * window the board grew a horizontal scrollbar and the fifth lane sat off
 * the screen entirely, with a wide empty margin on both sides of the page.
 *
 * What is asserted here
 * ---------------------
 *   - on a desktop window (1440px and 1920px) the board fills the width it
 *     has, every lane is fully on screen, the lanes are equal, and the
 *     board itself does not scroll sideways;
 *   - on a phone window (390px) the board still scrolls sideways on
 *     purpose, because that is the only way to read five lanes on a
 *     narrow screen;
 *   - in every case the *page* never scrolls sideways: a horizontal
 *     scrollbar on the document itself is a layout bug, not a feature.
 *
 * These run against the built dashboard served under the "/agents" base
 * path, backed by the fixture API, which answers the real read-only V2 API
 * routes with the real stored snapshot shape. No real credential, host or
 * fleet is involved.
 */

import { expect, test, type Page } from "@playwright/test";

const OWNER_TOKEN =
  process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789";

const BASE = (
  process.env.MC_DASHBOARD_BASE_URL || "http://127.0.0.1:3211/agents"
).replace(/\/+$/, "");

/** Build a dashboard URL that keeps the "/agents" base path intact. */
function dashboardUrl(route: string): string {
  return new URL(route.replace(/^\//, ""), BASE + "/").toString();
}

async function signIn(page: Page) {
  await page.goto(dashboardUrl("/login"));
  await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
  await page.getByRole("button", { name: /Sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.includes("/login"));
}

/** Open the Kanban view and wait for the board to be on screen. */
async function openKanban(page: Page) {
  const board = page.getByTestId("kanban-board");
  if (await board.isVisible().catch(() => false)) return;
  await page.getByTestId("live-activity-tab-kanban").click();
  await expect(board).toBeVisible();
}

/** The horizontal geometry of the board and of the page around it. */
async function boardGeometry(page: Page) {
  return await page.evaluate(() => {
    const region = document.querySelector(
      '[data-testid="kanban-scroll"]',
    ) as HTMLElement | null;
    const doc = document.documentElement;
    const regionRect = region?.getBoundingClientRect() ?? null;

    return {
      regionScrollWidth: region?.scrollWidth ?? 0,
      regionClientWidth: region?.clientWidth ?? 0,
      regionLeft: regionRect?.left ?? 0,
      regionRight: regionRect?.right ?? 0,
      regionWidth: regionRect?.width ?? 0,
      pageScrollWidth: doc.scrollWidth,
      pageClientWidth: doc.clientWidth,
      lanes: Array.from(
        document.querySelectorAll('[data-testid="kanban-lane"]'),
      ).map((node) => {
        const el = node as HTMLElement;
        const rect = el.getBoundingClientRect();
        return {
          lane: el.dataset.lane ?? "",
          left: rect.left,
          right: rect.right,
          width: rect.width,
        };
      }),
    };
  });
}

/** The board's own horizontal overflow, in pixels. 0 means it fits. */
function boardOverflow(geo: Awaited<ReturnType<typeof boardGeometry>>) {
  return geo.regionScrollWidth - geo.regionClientWidth;
}

/** The page's own horizontal overflow, in pixels. 0 means it fits. */
function pageOverflow(geo: Awaited<ReturnType<typeof boardGeometry>>) {
  return geo.pageScrollWidth - geo.pageClientWidth;
}

for (const width of [1440, 1920]) {
  test.describe(`kanban board on a ${width}px desktop window`, () => {
    test.use({ viewport: { width, height: 900 } });

    test.beforeEach(async ({ page }) => {
      await signIn(page);
      await openKanban(page);
    });

    test("shows every lane, none of them clipped off the window", async ({
      page,
    }) => {
      const geo = await boardGeometry(page);

      // All five lanes the board defines are on the board.
      expect(geo.lanes.map((l) => l.lane)).toEqual([
        "scheduled",
        "running",
        "completed",
        "failed",
        "unknown",
      ]);

      // And every one of them ends inside the window, not past its edge.
      for (const lane of geo.lanes) {
        expect(lane.right, `lane ${lane.lane} is cut off`).toBeLessThanOrEqual(
          width,
        );
        expect(lane.left, `lane ${lane.lane} starts off screen`).toBeGreaterThan(
          0,
        );
      }
    });

    test("fills the window: the board does not scroll sideways", async ({
      page,
    }) => {
      const geo = await boardGeometry(page);

      // The board's content fits the board: no horizontal scrollbar.
      expect(boardOverflow(geo)).toBeLessThanOrEqual(1);

      // The board reaches the far edge of its own container.
      for (const lane of geo.lanes) {
        expect(lane.right).toBeLessThanOrEqual(geo.regionRight + 1);
      }
    });

    test("leaves only a small gutter at the edges of the window", async ({
      page,
    }) => {
      const geo = await boardGeometry(page);

      // The board is as wide as the viewport allows, minus the page's
      // responsive padding — not a narrow column floating in the middle.
      expect(geo.regionWidth).toBeGreaterThanOrEqual(width - 96);
      expect(geo.regionLeft).toBeLessThanOrEqual(48);
      expect(width - geo.regionRight).toBeLessThanOrEqual(48);
    });

    test("gives every lane an equal share of the width", async ({ page }) => {
      const geo = await boardGeometry(page);
      const widths = geo.lanes.map((l) => l.width);

      expect(widths).toHaveLength(5);
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);

      // And the lanes are wide enough to read a card in.
      expect(Math.min(...widths)).toBeGreaterThan(200);
    });

    test("never scrolls the page sideways, in either view", async ({ page }) => {
      // The beforeEach above opened the Kanban view, so the timeline is
      // selected explicitly here instead of being assumed to be the
      // default view. Both views are checked, in that order.
      await page.getByTestId("live-activity-tab-timeline").click();
      await expect(page.getByTestId("live-activity-panel")).toHaveAttribute(
        "data-view",
        "timeline",
      );

      // The timeline.
      let geo = await boardGeometry(page);
      expect(pageOverflow(geo)).toBeLessThanOrEqual(1);

      // The board.
      await openKanban(page);
      await expect(page.getByTestId("live-activity-panel")).toHaveAttribute(
        "data-view",
        "kanban",
      );
      geo = await boardGeometry(page);
      expect(pageOverflow(geo)).toBeLessThanOrEqual(1);
    });
  });
}

test.describe("kanban board on a 390px phone window", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await openKanban(page);
  });

  test("scrolls the board sideways on purpose", async ({ page }) => {
    const geo = await boardGeometry(page);

    // Five lanes cannot be read side by side on a phone, so the board
    // keeps its own horizontal scroll.
    expect(boardOverflow(geo)).toBeGreaterThan(0);
  });

  test("never scrolls the page sideways", async ({ page }) => {
    const geo = await boardGeometry(page);

    // The document itself never scrolls sideways — only the board does.
    expect(pageOverflow(geo)).toBeLessThanOrEqual(1);
  });

  test("keeps every lane reachable by scrolling the board", async ({
    page,
  }) => {
    const geo = await boardGeometry(page);

    // The lanes are not squashed to fit the phone: each one keeps a
    // readable fixed width (17rem = 272px below the `sm` breakpoint).
    // That width is also narrower than the phone itself, so a lane never
    // sticks out of the screen — the board scrolls to the later lanes
    // instead of the page overflowing.
    const widths = geo.lanes.map((l) => l.width);
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(260);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    for (const lane of geo.lanes) {
      expect(lane.width, `lane ${lane.lane} is wider than the phone`).toBeLessThanOrEqual(
        390,
      );
    }

    // So the last lane sits outside the visible part of the board and has
    // to be reached by scrolling it in.
    const last = geo.lanes[geo.lanes.length - 1];
    expect(last.right).toBeGreaterThan(geo.regionRight);

    // And scrolling the board does bring it into view.
    await page.evaluate(() => {
      const el = document.querySelector(
        '[data-testid="kanban-scroll"]',
      ) as HTMLElement;
      el.scrollLeft = el.scrollWidth;
    });

    const after = await boardGeometry(page);
    const lastAfter = after.lanes[after.lanes.length - 1];

    // The last lane is fully inside the visible region — not clipped by
    // its edge.
    expect(lastAfter.left).toBeGreaterThanOrEqual(after.regionLeft - 1);
    expect(lastAfter.right).toBeLessThanOrEqual(after.regionRight + 1);

    // And scrolling the board sideways never makes the page itself
    // scroll sideways.
    expect(pageOverflow(after)).toBeLessThanOrEqual(1);
  });
});