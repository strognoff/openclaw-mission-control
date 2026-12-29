/**
 * Browser regression tests for the token/cost panel.
 *
 * The bug these lock down: the panel has to tell three different things
 * apart, and the old habit of rendering an unknown number as zero made
 * them look identical:
 *
 *   measured zero   — the host really did use nothing
 *   unknown         — the host could not price its usage
 *   not reported    — the host said nothing at all
 *
 * The fixture roster is built so each state appears exactly once:
 *
 *   alpha   — a complete, fully priced report
 *   bravo   — priced only in part, so the amount is a lower bound
 *   charlie — tokens measured, cost could not be determined at all
 *   delta   — no observation at all
 *
 * These run against a real browser against the built dashboard served
 * under the "/agents" base path, backed by the fixture API. No real
 * credential, host or fleet is involved.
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

/** The token/cost card for one host. */
function hostCard(page: Page, agentId: string) {
  return page.getByTestId("agent-usage-" + agentId);
}

/**
 * The token/cost section is collapsed by default, so its detail has to be
 * opened before the figures inside it can be read.
 */
async function openTokenCost(page: Page) {
  const details = page.getByTestId("token-cost-details");
  if ((await details.getAttribute("open")) === null) {
    await page.getByTestId("token-cost-summary").click();
  }
  await expect(page.getByTestId("fleet-usage")).toBeVisible();
}

test.describe("token and cost panel", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
    await expect(page.getByTestId("token-cost-panel")).toBeVisible();
  });

  test("the fleet aggregate separates what is known from what is not", async ({
    page,
  }) => {
    await openTokenCost(page);

    const fleet = page.getByTestId("fleet-usage");

    // Token counts are known for every host that reported, so the fleet
    // figure is a real number.
    await expect(fleet).toContainText("439.9M");
    await expect(fleet).toContainText("2.45B");

    // One host could not price its usage, so the fleet cost is unknown.
    // It must not be rendered as a zero.
    await expect(fleet).toContainText("—");
    await expect(fleet).not.toContainText("$0.00");

    const coverage = page.getByTestId("fleet-usage-coverage");
    await expect(coverage).toContainText("Pricing unknown");
    await expect(coverage).toContainText("1 host reported nothing");
    await expect(coverage).toContainText("as of");

    // Three of the four hosts answered.
    await expect(page.getByText("3/4 hosts reported")).toBeVisible();
  });

  test("a fully priced host shows its measured tokens and its estimate", async ({
    page,
  }) => {
    await openTokenCost(page);

    const alpha = hostCard(page, "alpha");

    await expect(alpha).toContainText("Fully priced");
    await expect(alpha).toContainText("310.9M");
    await expect(alpha).toContainText("$15.18");
    await expect(alpha).toContainText("1.84B");
    await expect(alpha).toContainText("$67.64");
    await expect(alpha).toContainText("12 calls");

    // The token kinds are broken out, not just the total.
    await expect(alpha).toContainText("Input");
    await expect(alpha).toContainText("Output");
    await expect(alpha).toContainText("Cache read");
    await expect(alpha).toContainText("Cache write");

    // The figure says when it was measured and what it is based on.
    await expect(alpha).toContainText("As of ");
    await expect(alpha).toContainText("1 agent store");
  });

  test("a partly priced host says so instead of implying a full price", async ({
    page,
  }) => {
    await openTokenCost(page);

    const bravo = hostCard(page, "bravo");
    await expect(bravo).toContainText("Partially priced");
    await expect(bravo).toContainText("84.0M");
    await expect(bravo).toContainText("$3.25");
  });

  test("a host with an unknown cost never shows a zero", async ({ page }) => {
    await openTokenCost(page);

    const charlie = hostCard(page, "charlie");

    // The tokens are known.
    await expect(charlie).toContainText("45.0M");

    // The cost is not: an em dash, and never a zero.
    await expect(charlie).toContainText("—");
    await expect(charlie).not.toContainText("$0.00");
    await expect(charlie).toContainText("Pricing unknown");

    // And the same on the agent card line.
    await expect(
      page.getByText(/Token\/cost:\s*45\.0M tok\s*·\s*—/),
    ).toBeVisible();
  });

  test("a host that reported nothing says it reported nothing", async ({
    page,
  }) => {
    await openTokenCost(page);

    const delta = hostCard(page, "delta");

    await expect(delta).toContainText("Not reported");
    await expect(delta).toContainText("Not reported by this host");
    await expect(delta).toContainText("This host reported no usage.");
    await expect(delta).not.toContainText("$0.00");
  });

  test("no unknown figure anywhere in the panel is drawn as a zero", async ({
    page,
  }) => {
    await openTokenCost(page);

    const panel = page.getByTestId("token-cost-panel");
    await expect(panel).not.toContainText("$0.00");
    await expect(panel).not.toContainText("0.00");
  });
});

