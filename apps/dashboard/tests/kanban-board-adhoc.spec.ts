import { test, expect } from "@playwright/test";
test("ad hoc receipts are highlighted separately without counting as scheduled jobs",async({page})=>{
  const base=(process.env.MC_DASHBOARD_BASE_URL||"http://127.0.0.1:3211/agents").replace(/\/+$/,"");
  await page.goto(base+"/login");
  await page.getByLabel(/Owner token/i).fill(process.env.MC_TEST_OWNER_TOKEN||"test-owner-token-fixture-0123456789");
  await page.getByRole("button",{name:/Sign in/i}).click();
  await page.waitForURL(url=>!url.pathname.includes("/login"));
  await page.getByTestId("live-activity-tab-kanban").click();
  const activity=page.getByTestId("adhoc-activity");
  await expect(activity).toBeVisible();
  await expect(activity.getByTestId("adhoc-card")).toHaveCount(3);
  await expect(activity.locator('[data-agent="alpha"][data-state="running"]')).toContainText("Mission Control · review");
  await expect(activity.locator('[data-agent="bravo"][data-state="blocked"]')).toContainText("Runtime timed out");
  await expect(activity.locator('[data-agent="charlie"][data-state="unknown"]')).toContainText("Stale observation");
  await expect(activity).toContainText("Delta: ad hoc observation unavailable");
  await expect(activity).toContainText("Runtime success is not proof");
  await expect(page.locator('[data-testid="kanban-lane"][data-lane="scheduled"]').getByTestId("adhoc-card")).toHaveCount(0);
});
