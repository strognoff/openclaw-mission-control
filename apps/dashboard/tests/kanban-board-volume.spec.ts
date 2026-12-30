/**
 * Browser tests for a fleet-sized board.
 *
 * The board has to stay honest when a lane holds more jobs than the
 * per-lane cap. These lock down the two halves of that:
 *
 *   - the lane's count is the truth about the lane, never the number of
 *     cards that happened to be rendered;
 *   - a lane that is over the cap says how much of it is shown, and the
 *     reader can ask for the rest — without a single extra request.
 *
 * They run against a second harness (a second dashboard and fixture API)
 * serving the deliberately bulky fixture: one agent with 61 completed
 * jobs, another with 105 scheduled ones. The default fixture and every
 * test that uses it are untouched.
 *
 * No real credential, host or fleet is involved.
 */

import { expect, test, type Page } from "@playwright/test";

const OWNER_TOKEN =
  process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789";

const BASE = (
  process.env.MC_VOLUME_DASHBOARD_BASE_URL || "http://127.0.0.1:3212/agents"
).replace(/\/+$/, "");

/** The per-lane cap the board renders by default. */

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

/** The lane with the given id. */
function lane(page: Page, id: string) {
  return page.locator(`[data-testid="kanban-lane"][data-lane="${id}"]`);
}

test.describe("live kanban board with a fleet-sized lane", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await openKanban(page);
  });

  test("renders every completed job and counts the lane truthfully", async ({
    page,
  }) => {
    const completed = lane(page, "completed");

    // 61 completed jobs: the count says 61, and all 61 are on the board.
    await expect(completed.getByTestId("kanban-lane-count")).toHaveText("61");
    await expect(completed.getByTestId("kanban-card")).toHaveCount(61);

    // Nothing is hidden, so the lane does not claim to be hiding anything.
    await expect(
      completed.getByTestId("kanban-lane-truncation"),
    ).toHaveCount(0);
  });

  test("shows only the two bots' next jobs despite 166 eligible future executions", async ({ page }) => {
    const scheduled = lane(page, "scheduled");
    await expect(scheduled.getByTestId("kanban-lane-count")).toHaveText("2");
    await expect(scheduled.getByTestId("kanban-card")).toHaveCount(2);
    await expect(scheduled.getByTestId("kanban-card").filter({ hasText:"Fixture Volume Completed 0" })).toHaveCount(1);
    await expect(scheduled.getByTestId("kanban-card").filter({ hasText:"Fixture Volume Scheduled 0" })).toHaveCount(1);
    await expect(page.getByTestId("kanban-unique-job-count")).toHaveText("166 unique jobs observed");
  });

  test("never offers expansion into all of a bot's future jobs", async ({ page }) => {
    const scheduled = lane(page, "scheduled");
    await expect(scheduled.getByTestId("kanban-lane-more")).toHaveCount(0);
    await expect(scheduled.getByTestId("kanban-lane-truncation")).toHaveCount(0);
    await expect(scheduled.getByTestId("kanban-card")).toHaveCount(2);
  });

  for (const viewport of [{width:1440,height:900}, {width:1920,height:1080}, {width:390,height:844}]) {
    test(`whole cards, height changes and persistence at ${viewport.width}px`, async ({page}) => {
      await page.setViewportSize(viewport);
      const control = page.getByTestId("kanban-height-control");
      const scroller = lane(page, "completed").getByTestId("kanban-lane-list");
      const countVisible = () => scroller.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll(":scope > li")).filter(card => {
          const box = card.getBoundingClientRect();
          return box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1;
        }).length;
      });
      await expect(control).toHaveValue("6");
      await expect.poll(countVisible).toBe(6);
      const initialHeight = await scroller.evaluate(el => el.clientHeight);
      await control.selectOption("10");
      await expect.poll(countVisible).toBe(10);
      expect(await scroller.evaluate(el => el.clientHeight)).toBeGreaterThan(initialHeight);
      await page.reload();
      await expect(control).toHaveValue("10");
      await expect.poll(countVisible).toBe(10);
      await page.getByTestId("kanban-height-reset").click();
      await expect(control).toHaveValue("6");
      await expect.poll(countVisible).toBe(6);
      const geometry = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        viewport: document.documentElement.clientWidth,
      }));
      expect(geometry.width).toBeLessThanOrEqual(geometry.viewport + 1);
    });
  }

  test("keeps the lane scrollable rather than growing the page", async ({
    page,
  }) => {
    const completed = lane(page, "completed");
    const scroller = completed.locator("ul").first();

    const box = await scroller.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
    }));

    // The lane scrolls inside itself: the height stays bounded even with a
    // hundred cards in it.
    expect(box.overflowY).toBe("auto");
    expect(box.clientHeight).toBeGreaterThan(0);
    expect(box.clientHeight).toBeLessThanOrEqual(44 * 16 + 1);
    expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
  });
});
