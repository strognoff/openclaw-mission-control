/**
 * Browser regression tests for the live agent state and the live activity feed.
 *
 * The bug these lock down: the office scene, the agent cards and the agent
 * detail view rendered the cached `Agent.currentStatus` column, which is
 * written once per collector ingest. Every agent therefore showed "Waiting"
 * regardless of what had actually been observed, the detail view could not
 * say when something was last seen, and "no job running" was
 * indistinguishable from "we have no data".
 *
 * These run against a real browser against the built dashboard served under
 * the "/agents" base path, backed by the fixture API (tests/support/
 * fixture-api.mjs) which answers the real V2 read routes with the real
 * stored snapshot shape. No real credential, host or fleet is involved.
 *
 * The fixture roster is deliberately built so each derived state appears
 * exactly once:
 *
 *   alpha   — fresh observation with a job running      -> Running
 *   bravo   — fresh observation with nothing running     -> Idle
 *   charlie — observation ten minutes old               -> Stale
 *   delta   — no observation at all                     -> Unavailable
 *
 * All three of bravo/charlie/delta carry the legacy cached status "WAITING",
 * so any test that sees "Waiting" on screen means the cached column is being
 * rendered again.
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

/** The agent card (grid view) for one agent. */
function agentCard(page: Page, agentId: string) {
  return page.locator(`a[href$="/${agentId}"]`).first();
}

test.describe("live agent state (no cached status)", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("the office panel shows the derived state, never the cached 'Waiting'", async ({
    page,
  }) => {
    const panel = page.getByTestId("agent-office-panel");
    await panel.locator("summary").click();
    await expect(panel).toBeVisible();

    // Bravo: fresh observation, nothing running -> Idle.
    const bravo = agentCard(page, "bravo");
    await expect(bravo.getByText("Idle", { exact: true })).toBeVisible();
    await expect(bravo).toContainText("No scheduled job running.");

    // Charlie: observation ten minutes old -> Stale, with the real age.
    const charlie = agentCard(page, "charlie");
    await expect(charlie.getByText("Stale", { exact: true })).toBeVisible();
    await expect(charlie).toContainText(/10m \d{2}s ago/);

    // Delta: never observed -> Unavailable, explicitly not "idle".
    const delta = agentCard(page, "delta");
    await expect(delta.getByText("Unavailable", { exact: true })).toBeVisible();
    await expect(delta).toContainText("Job list unavailable — no observation received.");
    await expect(delta).toContainText("never observed");

    // Alpha: a job was running in the newest observation -> Running.
    const alpha = agentCard(page, "alpha");
    await expect(alpha.getByText("Running", { exact: true })).toBeVisible();
    await expect(alpha).toContainText("Running: Fixture Alpha Job");

    // The cached "WAITING" column must not be rendered anywhere.
    await expect(page.getByText("Waiting", { exact: true })).toHaveCount(0);
  });

  test("the office scene renders the same derived states at the desks", async ({
    page,
  }) => {
    const panel = page.getByTestId("agent-office-panel");
    await panel.locator("summary").click();
    await panel.getByRole("tab", { name: "Office view" }).click();

    const scene = page.getByTestId("office-scene");
    await expect(scene).toBeVisible();

    await expect(page.getByRole("link", { name: /Bravo — idle/i })).toBeVisible();
    await expect(page.getByRole("link", { name: /Charlie — stale/i })).toBeVisible();
    await expect(
      page.getByRole("link", { name: /Delta — unavailable/i }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: /Alpha — running/i })).toBeVisible();
  });

  test("pixel office has four stable character links and respects reduced motion on mobile", async ({page}) => {
    await page.setViewportSize({width:390,height:844});
    await page.emulateMedia({reducedMotion:"reduce"});
    const panel=page.getByTestId("agent-office-panel");
    await panel.locator("summary").click();
    await panel.getByRole("tab",{name:"Office view"}).click();
    const scene=page.getByTestId("office-scene");
    await expect(scene.locator(".office-pixel-character")).toHaveCount(4);
    const running=scene.getByTestId("office-character-alpha");
    await expect(running).toHaveAttribute("data-activity","running");
    await expect(scene.getByTestId("office-character-bravo")).toHaveAttribute("data-activity","idle");
    await expect(scene.getByTestId("office-character-charlie")).toHaveAttribute("data-activity","stale");
    await expect(scene.getByTestId("office-character-delta")).toHaveAttribute("data-activity","unavailable");
    await expect(running.locator(".office-pixel-arm-a")).toHaveCSS("animation-name","none");
    await expect(running.locator(".office-pixel-name small")).toBeHidden();
    await expect(panel.getByRole("link",{name:"View Alpha details"})).toContainText("Running");
    expect(await scene.evaluate(el=>el.scrollWidth <= el.clientWidth)).toBeTruthy();
    await page.emulateMedia({reducedMotion:"no-preference"});
    await expect(running.locator(".office-pixel-arm-a")).toHaveCSS("animation-name","office-type");
    await running.focus();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/alpha$/);
    await expect(page.getByRole("region",{name:"Live state"})).toBeVisible();
  });

  test("pixel office artwork endpoint denies unverified sessions", async ({browser}) => {
    const anon=await browser.newContext();
    try {
      const url=dashboardUrl("/api/office-art");
      expect((await anon.request.get(url)).status()).toBe(401);
      await anon.addCookies([{name:"mc_owner_session",value:"invalid-session",url:BASE}]);
      expect((await anon.request.get(url)).status()).toBe(401);
    } finally {await anon.close();}
  });

  test("the agent detail view shows gateway, running jobs, last run and age", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/bravo"));

    const live = page.getByRole("region", { name: "Live state" });
    await expect(live).toBeVisible();
    // The headline pill sits in the hero header, the detail in the section.
    await expect(page.getByText("Idle", { exact: true })).toBeVisible();
    await expect(live).toContainText("No scheduled job running.");
    await expect(live).toContainText("ready"); // gateway readiness
    await expect(live).toContainText("0 · no scheduled job running");
    await expect(live).toContainText("Fixture Bravo Job"); // last completed run
    await expect(live).toContainText(/ago/); // last observation age
    await expect(page.getByText("Waiting", { exact: true })).toHaveCount(0);
  });

  test("a stale agent says its observation is stale, not idle", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/charlie"));

    const live = page.getByRole("region", { name: "Live state" });
    await expect(page.getByText("Stale", { exact: true })).toBeVisible();
    await expect(live).toContainText(/Last observation 10m \d{2}s ago/);
    // "unknown" because the job list is not current any more.
    await expect(live).toContainText("unknown · observation is stale");
    await expect(live).not.toContainText("no scheduled job running");
  });

  test("an agent that never reported says the data is unavailable", async ({
    page,
  }) => {
    await page.goto(dashboardUrl("/delta"));

    const live = page.getByRole("region", { name: "Live state" });
    await expect(page.getByText("Unavailable", { exact: true })).toBeVisible();
    await expect(live).toContainText("data unavailable");
    await expect(live).toContainText("unknown · data unavailable");
    await expect(live).toContainText("never observed");
    await expect(live).not.toContainText("no scheduled job running");
  });
});

test.describe("live activity feed", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("shows the real observed change and the real event row", async ({
    page,
  }) => {
    const feed = page.locator("ul.mc-scroll").first();
    await expect(feed).toBeVisible();

    const rows = feed.getByTestId("activity-row");
    await expect(rows.first()).toBeVisible();

    // The observed difference between two consecutive snapshots.
    const started = feed.locator('[data-testid="activity-row"][data-kind="job_started"]');
    await expect(started).toHaveCount(1);
    await expect(started).toContainText("job started");
    await expect(started).toContainText("Fixture Alpha Job");

    // The real event row the API stores.
    const event = feed.locator('[data-testid="activity-row"][data-source="event"]');
    await expect(event.first()).toBeVisible();
    await expect(event.first()).toContainText(/run completed|heartbeat/i);
  });

  test("the feed header reports events and observations separately", async ({
    page,
  }) => {
    const feed = page.locator("ul.mc-scroll").first();
    await expect(feed).toBeVisible();

    const header = page.locator("div.mc-card").filter({ hasText: "observations" }).first();
    await expect(header).toContainText("event");
    await expect(header).toContainText("observation");
  });
});
test("successful login rotates theme and office once, failure/reload/navigation do not", async ({page}) => {
  await signIn(page);
  const preference=()=>page.evaluate(()=>JSON.parse(localStorage.getItem("mc:appearance-v1")||"null"));
  await expect.poll(async()=> (await preference())?.loginEvent).toMatch(/^[0-9a-f-]{36}$/);
  const first=await preference();
  await page.reload();
  await expect.poll(preference).toEqual(first);
  // A copied or fabricated success query must not change cosmetic state.
  await page.goto(dashboardUrl("/?mc_login=success"));
  await expect.poll(preference).toEqual(first);
  await page.getByRole("button",{name:/Sign out/i}).click();
  await page.waitForURL(/\/login/);
  await page.getByLabel(/Owner token/i).fill("wrong-test-owner-token");
  await page.getByRole("button",{name:/Sign in/i}).click();
  await page.waitForURL(/error=invalid/);
  await expect.poll(preference).toEqual(first);
  await signIn(page);
  await expect.poll(async()=> (await preference())?.loginEvent).not.toBe(first.loginEvent);
  const second=await preference();
  expect(second.theme).not.toBe(first.theme);expect(second.office).not.toBe(first.office);
  await expect(page.locator("html")).toHaveAttribute("data-mc-theme",second.theme);
  await page.reload();
  await expect.poll(preference).toEqual(second);
});

test("all three offices display four distinct role sprites and valid anchored activity on desktop and mobile",async({page})=>{
  await signIn(page);
  const panel=page.getByTestId("agent-office-panel");
  if(!(await panel.evaluate(el=> (el as HTMLDetailsElement).open))) await panel.locator("summary").click();
  await panel.getByRole("tab",{name:"Office view"}).click();
  const scene=page.getByTestId("office-scene");
  for(const [room,label] of [["classic","Classic"],["atrium","Atrium"],["workshop","Workshop"]]){
    await panel.getByRole("button",{name:label,exact:true}).click();
    await expect(scene).toHaveAttribute("data-office",room);
    if(room!=="classic"){
      await expect.poll(async()=>scene.locator("img.office-pixel-backdrop").evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth===1536)).toBeTruthy();
    }
    const roles=await scene.locator("[data-character]").evaluateAll(nodes=>nodes.map(n=>n.getAttribute("data-character")));
    expect(new Set(roles)).toEqual(new Set(["jarvis","nova","quinn","rod"]));
    await expect(scene.getByTestId("office-character-alpha")).toHaveAttribute("data-activity","running");
    await expect(scene.getByTestId("office-character-bravo")).toHaveAttribute("data-activity","idle");
    await page.setViewportSize({width:1440,height:900});
    await scene.screenshot({path:test.info().outputPath("office-"+room+"-desktop.png"),animations:"disabled"});
    await page.setViewportSize({width:390,height:844});
    await expect(scene).toBeVisible();
    if(room!=="classic") await expect.poll(async()=>scene.locator("img.office-pixel-backdrop").evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth===1536&&getComputedStyle(img).visibility==="visible")).toBeTruthy();
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await page.waitForTimeout(250);
    expect(await scene.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
    await expect(scene.locator(".office-pixel-character")).toHaveCount(4);
    await scene.screenshot({path:test.info().outputPath("office-"+room+"-mobile.png"),animations:"disabled"});
  }
  const chosen=await page.evaluate(()=>JSON.parse(localStorage.getItem("mc:appearance-v1")!));
  await scene.getByTestId("office-character-alpha").click();
  await page.waitForURL(/\/alpha$/);
  await page.goBack();
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem("mc:appearance-v1")!))).toEqual(chosen);
});
