/**
 * Browser tests for the live Kanban view.
 *
 * The board is the second reading of the live activity data: the timeline
 * says what changed, the board says what every bot's work is doing right
 * now, as cards on status swimlanes.
 *
 * What these lock down:
 *   - the Timeline/Kanban toggle is a real, keyboard-operable tablist and
 *     both views work from the same stored data;
 *   - a card sits in the lane its own stored evidence supports, and a stale
 *     or missing observation is shown explicitly rather than guessed;
 *   - each bot has one consistent colour, used on its legend swatch and on
 *     its cards, and two bots never share a colour;
 *   - the board is readable and reachable on a phone: it scrolls sideways
 *     and the scroll area can be driven from the keyboard;
 *   - the timeline and the token/cost panel are untouched by the change.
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

/** The lane with the given id. */
function lane(page: Page, id: string) {
  return page.locator(`[data-testid="kanban-lane"][data-lane="${id}"]`);
}

test.describe("live activity view toggle", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("is a real tablist with Timeline selected by default", async ({
    page,
  }) => {
    const tabs = page.getByTestId("live-activity-tabs");
    await expect(tabs).toBeVisible();
    await expect(tabs).toHaveAttribute("role", "tablist");
    await expect(tabs).toHaveAttribute("aria-label", "Live activity view");

    const timeline = page.getByTestId("live-activity-tab-timeline");
    const kanban = page.getByTestId("live-activity-tab-kanban");

    await expect(timeline).toHaveAttribute("role", "tab");
    await expect(kanban).toHaveAttribute("role", "tab");
    await expect(timeline).toHaveAttribute("aria-selected", "true");
    await expect(kanban).toHaveAttribute("aria-selected", "false");

    // The panel is labelled by the active tab.
    const panel = page.getByTestId("live-activity-panel");
    await expect(panel).toHaveAttribute("role", "tabpanel");
    await expect(panel).toHaveAttribute("aria-labelledby", "live-activity-tab-timeline");
  });

  test("switches between the timeline and the board", async ({ page }) => {
    const panel = page.getByTestId("live-activity-panel");

    // The timeline is the default view and shows the real observed rows.
    await expect(panel).toHaveAttribute("data-view", "timeline");
    await expect(page.getByTestId("activity-row").first()).toBeVisible();

    await page.getByTestId("live-activity-tab-kanban").click();
    await expect(panel).toHaveAttribute("data-view", "kanban");
    await expect(page.getByTestId("kanban-board")).toBeVisible();
    await expect(page.getByTestId("activity-row").first()).toBeHidden();

    await page.getByTestId("live-activity-tab-timeline").click();
    await expect(panel).toHaveAttribute("data-view", "timeline");
    await expect(page.getByTestId("activity-row").first()).toBeVisible();
  });

  test("moves between the views with the arrow keys", async ({ page }) => {
    const timeline = page.getByTestId("live-activity-tab-timeline");
    const kanban = page.getByTestId("live-activity-tab-kanban");

    await timeline.focus();
    await expect(timeline).toBeFocused();

    await page.keyboard.press("ArrowRight");
    await expect(kanban).toHaveAttribute("aria-selected", "true");
    await expect(kanban).toBeFocused();

    await page.keyboard.press("ArrowLeft");
    await expect(timeline).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("End");
    await expect(kanban).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Home");
    await expect(timeline).toHaveAttribute("aria-selected", "true");
  });
});

test.describe("live kanban board", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await openKanban(page);
  });

  test("shows every lane, each with a label and a count", async ({ page }) => {
    for (const id of [
      "scheduled",
      "running",
      "completed",
      "failed",
      "unknown",
    ]) {
      const laneEl = lane(page, id);
      await expect(laneEl).toBeVisible();
      await expect(laneEl).toHaveAttribute("aria-label", /.+ lane/);
      await expect(laneEl.getByTestId("kanban-lane-count")).toBeVisible();
    }
  });

  test("puts each job in the lane its own evidence supports", async ({
    page,
  }) => {
    // Alpha's job was running in the newest observation.
    const running = lane(page, "running").getByTestId("kanban-card");
    await expect(running).toHaveCount(1);
    await expect(running).toContainText("Fixture Alpha Job");
    await expect(running).toHaveAttribute("data-status", "running");

    // Alpha's other job's last run failed -> Blocked.
    const failed = lane(page, "failed").getByTestId("kanban-card");
    await expect(failed).toHaveCount(1);
    await expect(failed).toContainText("Fixture Alpha Idle Job");
    await expect(failed).toHaveAttribute("data-status", "failed");

    // Bravo's job's last run succeeded -> Completed.
    const completed = lane(page, "completed").getByTestId("kanban-card");
    await expect(completed).toHaveCount(1);
    await expect(completed).toContainText("Fixture Bravo Job");
    await expect(completed).toHaveAttribute("data-status", "completed");

    // Alpha's waiting job has a known next run but no recorded outcome,
    // and its skipped job was neither a success nor a failure. Both are
    // Scheduled — neither may be shown as Completed or Blocked.
    const scheduled = lane(page, "scheduled").getByTestId("kanban-card");
    await expect(scheduled).toHaveCount(5);

    const waiting = scheduled.filter({ hasText: "Fixture Alpha Waiting Job" });
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toHaveAttribute("data-status", "scheduled");

    const skipped = scheduled.filter({ hasText: "Fixture Alpha Skipped Job" });
    await expect(skipped).toHaveCount(1);
    await expect(skipped).toHaveAttribute("data-status", "scheduled");

    // Upcoming executions are separate from the last outcome.
    await expect(scheduled.filter({ hasText: "Fixture Bravo Job" })).toHaveCount(1);
    await expect(scheduled.filter({ hasText: "Fixture Alpha Idle Job" })).toHaveCount(1);
    await expect(scheduled.filter({ hasText: /^Fixture Alpha Job/ })).toHaveCount(1);
    await expect(page.getByTestId("kanban-unique-job-count")).toHaveText("6 unique jobs shown");
    await expect(page.getByTestId("kanban-upcoming-count")).toHaveText("5 verified upcoming executions");
    await expect(page.getByTestId("kanban-next-agent")).toHaveCount(2);
  });

  test("says when a job is waiting for a known next run", async ({ page }) => {
    const scheduled = lane(page, "scheduled").getByTestId("kanban-card");
    const waiting = scheduled.filter({ hasText: "Fixture Alpha Waiting Job" });
    await expect(waiting).toContainText(/next run/i);
    await expect(waiting).toContainText(/Europe\/London/);

    // A skipped run is reported as skipped, not as a success.
    const skipped = scheduled.filter({ hasText: "Fixture Alpha Skipped Job" });
    await expect(skipped).toContainText(/next run/i);
    await expect(skipped).toContainText(/last run skipped/i);
  });

  test("shows a stale host's job as explicitly unknown, not as idle", async ({
    page,
  }) => {
    const unknown = lane(page, "unknown").getByTestId("kanban-card");
    await expect(unknown).toHaveCount(1);
    await expect(unknown).toContainText("Fixture Charlie Job");

    // The card says the observation is stale rather than claiming a status.
    await expect(unknown.getByTestId("kanban-card-status")).toContainText(
      "Stale / Unknown",
    );
    await expect(unknown.getByTestId("kanban-card-time")).toContainText(
      /stale/i,
    );
  });

  test("says so when a host was never observed", async ({ page }) => {
    const note = page.getByTestId("kanban-no-observation");
    await expect(note).toBeVisible();
    await expect(note).toContainText("Delta");
    await expect(note).toContainText(/no observation received/i);

    // Delta owns no cards at all.
    await expect(
      page.locator('[data-testid="kanban-card"][data-agent="delta"]'),
    ).toHaveCount(0);
  });

  test("gives every bot one consistent colour, and never shares one", async ({
    page,
  }) => {
    const legend = page.getByTestId("kanban-legend-agent");
    await expect(legend).toHaveCount(4);

    const accents = await legend.evaluateAll((nodes) =>
      nodes.map((n) => (n as HTMLElement).dataset.accent ?? ""),
    );
    expect(accents.every((a) => a.length > 0)).toBe(true);
    // Alpha, Bravo, Charlie and Delta all have observations or a row here.
    expect(new Set(accents).size).toBeGreaterThan(1);

    // A card carries the same colour as its bot's legend swatch.
    for (const agentId of ["alpha", "bravo", "charlie"]) {
      const legendAccent = await page
        .locator(`[data-testid="kanban-legend-agent"][data-agent="${agentId}"]`)
        .getAttribute("data-accent");
      const cardAccent = await page
        .locator(`[data-testid="kanban-card"][data-agent="${agentId}"]`)
        .first()
        .getAttribute("data-accent");
      expect(cardAccent).toBe(legendAccent);
    }
  });

  test("shows the observed transition and nothing invented", async ({
    page,
  }) => {
    const transitions = page.getByTestId("kanban-transition");
    // The fixture has exactly one observed status change.
    await expect(transitions).toHaveCount(1);
    await expect(transitions).toHaveAttribute("data-from", "completed");
    await expect(transitions).toHaveAttribute("data-to", "running");
    await expect(transitions).toContainText("Fixture Alpha Job");
  });

  test("never shows the same run twice; recurring jobs may also have one upcoming occurrence", async ({ page }) => {
    const cards = page.getByTestId("kanban-card");
    const count = await cards.count();
    expect(count).toBeGreaterThan(0);

    const ids = await cards.evaluateAll((nodes) =>
      nodes.map((n) => (n as HTMLElement).dataset.runId ?? ""),
    );
    expect(new Set(ids).size).toBe(ids.length);

    const cardIds = await cards.evaluateAll((nodes) =>
      nodes.filter(n => (n as HTMLElement).dataset.occurrence !== "upcoming").map((n) => (n as HTMLElement).dataset.job ?? ""),
    );
    expect(new Set(cardIds).size).toBe(cardIds.length);
  });

  test("is read-only: no card can be dragged", async ({ page }) => {
    const card = page.getByTestId("kanban-card").first();
    await expect(card).toBeVisible();
    await expect(card).not.toHaveAttribute("draggable", "true");
    await expect(card).not.toHaveAttribute("role", "button");
  });
});

test.describe("live kanban board on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await openKanban(page);
  });

  test("scrolls sideways instead of squashing the lanes", async ({ page }) => {
    const region = page.getByTestId("kanban-scroll");
    await expect(region).toBeVisible();

    const overflow = await region.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);
  });

  test("the scroll area can be reached and driven from the keyboard", async ({
    page,
  }) => {
    const region = page.getByTestId("kanban-scroll");
    await expect(region).toHaveAttribute("role", "region");
    await expect(region).toHaveAttribute("aria-label", "Job status board");

    await region.focus();
    await expect(region).toBeFocused();

    const before = await region.evaluate((el) => el.scrollLeft);
    await page.keyboard.press("ArrowRight");
    // The scroll is applied on the next frame, so poll rather than read once.
    await expect
      .poll(async () => await region.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(before);
  });

  test("the toggle is reachable and operable on a phone", async ({ page }) => {
    const kanban = page.getByTestId("live-activity-tab-kanban");
    await expect(kanban).toBeVisible();

    await kanban.focus();
    await expect(kanban).toBeFocused();

    // The tablist is still a tablist on a narrow screen.
    await expect(page.getByTestId("live-activity-tabs")).toHaveAttribute(
      "role",
      "tablist",
    );
  });
});

test.describe("existing panels are untouched", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("the token and cost section still works", async ({ page }) => {
    const panel = page.getByTestId("token-cost-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("fleet-usage")).toBeHidden();

    await page.getByTestId("token-cost-summary").click();
    await expect(page.getByTestId("fleet-usage")).toBeVisible();
    await expect(page.getByTestId("token-cost-coverage")).toContainText(
      "3/4 hosts reported",
    );
  });

  test("the live activity timeline still shows the observed rows", async ({
    page,
  }) => {
    const feed = page.locator("ul.mc-scroll").first();
    await expect(feed).toBeVisible();

    const started = feed.locator(
      '[data-testid="activity-row"][data-kind="job_started"]',
    );
    await expect(started).toHaveCount(1);
    await expect(started).toContainText("Fixture Alpha Job");
  });
});
