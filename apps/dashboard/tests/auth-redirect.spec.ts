/**
 * Browser regression tests for the owner login/logout redirect.
 *
 * These run against a real browser against the built dashboard served under
 * the "/agents" base path, so they exercise the full JavaScript server-action
 * flow (not a curl-level shortcut).
 *
 * The regression they lock down: a valid token used to land the browser on
 * "/agents/agents" (404) because the server action prefixed the base path
 * and Next applied the base path again. The invalid-token and logout
 * redirects were broken the same way ("/agents/agents/login").
 *
 * The base path must appear exactly once in the resulting URL, so the
 * expected pathnames below are the canonical ones ("/agents" and
 * "/agents/login"); "/agents/agents" would be the double-prefixed path.
 *
 * The owner token is a test fixture. No real credential is used or read.
 */

import { expect, test } from "@playwright/test";

const OWNER_TOKEN =
  process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789";

const BASE =
  (process.env.MC_DASHBOARD_BASE_URL || "http://127.0.0.1:3210/agents").replace(
    /\/+$/,
    ""
  );

/** Build a dashboard URL that keeps the "/agents" base path intact. */
function dashboardUrl(route: string): string {
  return new URL(route.replace(/^\//, ""), BASE + "/").toString();
}

function pathOf(page: { url(): string }): string {
  return new URL(page.url()).pathname;
}

test.describe("owner login/logout redirect under the /agents base path", () => {
  test("a valid token lands on the dashboard root, not /agents/agents", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/login"));

    await expect(
      page.getByRole("heading", { name: /Owner sign-in/i })
    ).toBeVisible();

    await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
    await page.getByRole("button", { name: /Sign in/i }).click();

    await page.waitForURL((url) => !url.pathname.includes("/login"));

    // The base path is applied exactly once: "/agents" (or "/agents/").
    expect(pathOf(page)).toMatch(/^\/agents\/?$/);
    expect(pathOf(page)).not.toContain("/agents/agents");

    await expect(
      page.getByRole("heading", { name: /Mission Control/i }).first()
    ).toBeVisible();
  });

  test("an invalid token returns to the login form with an error", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/login"));

    await page.getByLabel(/Owner token/i).fill("not-the-owner-token");
    await page.getByRole("button", { name: /Sign in/i }).click();

    await page.waitForURL(
      (url) => url.searchParams.get("error") === "invalid"
    );

    expect(pathOf(page)).toBe("/agents/login");
    expect(page.url()).toContain("error=invalid");
    await expect(
      page.getByRole("alert").filter({ hasText: /not accepted/i })
    ).toBeVisible();
  });

  test("signing out returns to the login form and re-locks the dashboard", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/login"));
    await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
    await page.getByRole("button", { name: /Sign in/i }).click();
    await page.waitForURL((url) => !url.pathname.includes("/login"));
    expect(pathOf(page)).toMatch(/^\/agents\/?$/);

    await page.getByRole("button", { name: /Sign out/i }).click();

    await page.waitForURL((url) => url.pathname === "/agents/login");
    expect(pathOf(page)).toBe("/agents/login");

    // The dashboard is locked again after the logout.
    await page.goto(dashboardUrl("/"));
    await page.waitForURL((url) => url.pathname.includes("/login"));
    expect(pathOf(page)).toBe("/agents/login");
  });
});

 test.describe("native HTML form fallback", () => {
  test.use({ javaScriptEnabled: false });
  test("native login rejects invalid token, accepts valid token and logs out at the public base path", async ({ page }) => {
    await page.goto(dashboardUrl("/login"));
    await page.getByLabel(/Owner token/i).fill("not-the-owner-token");
    await page.getByRole("button", { name: /Sign in/i }).click();
    await expect(page).toHaveURL(/\/agents\/login\?error=invalid$/);
    await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
    await page.getByRole("button", { name: /Sign in/i }).click();
    await expect(page).toHaveURL(/\/agents\/?$/);
    await page.getByRole("button", { name: /Sign out/i }).click();
    await expect(page).toHaveURL(/\/agents\/login$/);
  });
});
