/**
 * Browser regression tests for the collapsible token/cost section.
 *
 * The problem: the token/cost detail is tall, and on a phone it pushed the
 * rest of the page off the screen. The section now starts collapsed and
 * carries only the two facts a glance needs — how many hosts answered and
 * today's estimated cost — with everything else one tap away.
 *
 * What these lock down:
 *   - the section really does start collapsed
 *   - it opens and closes on a click
 *   - it opens and closes from the keyboard alone
 *   - the detail is unchanged once it is open
 *   - the collapsed header fits a phone without clipping
 *
 * These run against the built dashboard served under the "/agents" base
 * path, backed by the fixture API. No real credential, host or fleet is
 * involved.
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

/** The collapsed section's header. */
function header(page: Page) {
  return page.getByTestId("token-cost-summary");
}

/** Open the section and wait for its detail to be there. */
async function expand(page: Page) {
  await header(page).click();
  await expect(page.getByTestId("fleet-usage")).toBeVisible();
}

test.describe("collapsible token and cost section", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await expect(page.getByTestId("token-cost-panel")).toBeVisible();
  });

  test("starts collapsed, showing the headline facts only", async ({ page }) => {
    await expect(header(page)).toBeVisible();

    // The detail is closed away.
    await expect(page.getByTestId("fleet-usage")).toBeHidden();
    await expect(page.getByTestId("agent-usage-alpha")).toBeHidden();
    await expect(page.getByTestId("fleet-usage-coverage")).toBeHidden();

    // The glanceable header: who answered, and today's estimate.
    await expect(page.getByTestId("token-cost-coverage")).toContainText(
      "3/4 hosts reported",
    );
    await expect(page.getByTestId("token-cost-today")).toContainText("Today est.");

    // And the indicator says it can be opened.
    await expect(page.getByText("Show details")).toBeVisible();
    await expect(page.getByText("Hide details")).toBeHidden();
  });

  test("opens and closes on a click", async ({ page }) => {
    await expand(page);
    await expect(page.getByTestId("agent-usage-alpha")).toBeVisible();
    await expect(page.getByText("Hide details")).toBeVisible();

    await header(page).click();
    await expect(page.getByTestId("fleet-usage")).toBeHidden();
    await expect(page.getByText("Show details")).toBeVisible();
  });

  test("opens and closes from the keyboard", async ({ page }) => {
    await header(page).focus();
    await expect(header(page)).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.getByTestId("fleet-usage")).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(page.getByTestId("fleet-usage")).toBeHidden();

    await page.keyboard.press("Space");
    await expect(page.getByTestId("fleet-usage")).toBeVisible();
  });

  test("keeps every per-host detail once open", async ({ page }) => {
    await expand(page);

    const alpha = page.getByTestId("agent-usage-alpha");
    await expect(alpha).toContainText("Fully priced");
    await expect(alpha).toContainText("310.9M");
    await expect(alpha).toContainText("$15.18");
    await expect(alpha).toContainText("1.84B");
    await expect(alpha).toContainText("$67.64");
    await expect(alpha).toContainText("12 calls");

    // The token kinds are still broken out, not just the total.
    await expect(alpha).toContainText("Input");
    await expect(alpha).toContainText("Output");
    await expect(alpha).toContainText("Cache read");
    await expect(alpha).toContainText("Cache write");

    // The figure says when it was measured and what it is based on.
    await expect(alpha).toContainText("As of ");
    await expect(alpha).toContainText("1 agent store");

    // A host that reported nothing still says so.
    await expect(page.getByTestId("agent-usage-delta")).toContainText(
      "Not reported",
    );
  });

  test("fits a phone without clipping", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await expect(header(page)).toBeVisible();
    await expect(page.getByTestId("token-cost-coverage")).toBeVisible();
    await expect(page.getByTestId("token-cost-today")).toBeVisible();

    // Nothing spills out of the header or out of the viewport.
    const headerOverflow = await header(page).evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(headerOverflow).toBeLessThanOrEqual(0);

    const pageOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(pageOverflow).toBeLessThanOrEqual(0);

    // And the detail opens without clipping either.
    await expand(page);
    const card = page.getByTestId("agent-usage-alpha");
    await expect(card).toBeVisible();
    const cardOverflow = await card.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(cardOverflow).toBeLessThanOrEqual(0);
  });
});
