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
const LANE_CAP = 100;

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

  test("says how much of a capped lane is shown", async ({ page }) => {
    const scheduled = lane(page, "scheduled");

    // The count is the whole truth about the lane, not the render size.
    await expect(scheduled.getByTestId("kanban-lane-count")).toHaveText("105");
    await expect(scheduled.getByTestId("kanban-card")).toHaveCount(LANE_CAP);
    await expect(
      scheduled.getByTestId("kanban-lane-truncation-text"),
    ).toHaveText(`showing ${LANE_CAP} of 105`);
  });

  test("shows the rest of a capped lane without asking for more data", async ({
    page,
  }) => {
    const snapshotReads: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/v1/agents/snapshots")) {
        snapshotReads.push(req.url());
      }
    });

    const scheduled = lane(page, "scheduled");
    await expect(scheduled.getByTestId("kanban-card")).toHaveCount(LANE_CAP);
    const readsBefore = snapshotReads.length;

    await scheduled.getByTestId("kanban-lane-more").click();

    // Every card in the lane is now on the board.
    await expect(scheduled.getByTestId("kanban-card")).toHaveCount(105);
    await expect(
      scheduled.getByTestId("kanban-lane-truncation"),
    ).toHaveCount(0);

    // The extra cards came from the data already in memory: revealing more
    // of a lane costs no request.
    expect(snapshotReads.length).toBe(readsBefore);
  });

  test("keeps the lane scrollable rather than growing the page", async ({
    page,
  }) => {
    const scheduled = lane(page, "scheduled");
    const scroller = scheduled.locator("ul").first();

    const box = await scroller.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
    }));

    // The lane scrolls inside itself: the height stays bounded even with a
    // hundred cards in it.
    expect(box.overflowY).toBe("auto");
    expect(box.clientHeight).toBeGreaterThan(0);
    expect(box.clientHeight).toBeLessThanOrEqual(26 * 16 + 1);
    expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
  });
});
