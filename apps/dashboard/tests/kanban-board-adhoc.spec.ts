import { test, expect } from "@playwright/test";
test("ad hoc receipts share the existing lanes without counting as cron jobs",async({page})=>{
  const base=(process.env.MC_DASHBOARD_BASE_URL||"http://127.0.0.1:3211/agents").replace(/\/+$/,"");
  await page.goto(base+"/login");
  await page.getByLabel(/Owner token/i).fill(process.env.MC_TEST_OWNER_TOKEN||"test-owner-token-fixture-0123456789");
  await page.getByRole("button",{name:/Sign in/i}).click();
  await page.waitForURL(url=>!url.pathname.includes("/login"));
  await page.getByTestId("live-activity-tab-kanban").click();
  const board=page.getByTestId("kanban-board");
  const lane=(id:string)=>board.locator(`[data-testid="kanban-lane"][data-lane="${id}"]`);
  await expect(board).toHaveCount(1);
  await expect(page.getByTestId("adhoc-activity")).toHaveCount(0);
  await expect(board.getByTestId("kanban-lane")).toHaveCount(5);
  await expect(board.getByTestId("adhoc-card")).toHaveCount(4);
  await expect(lane("running").getByTestId("adhoc-card")).toContainText("Mission Control · review");
  await expect(lane("completed").getByTestId("adhoc-card")).toContainText("deliverable not verified");
  await expect(lane("failed").getByTestId("adhoc-card")).toContainText("Runtime timed out");
  await expect(lane("unknown").getByTestId("adhoc-card")).toContainText("Stale observation");
  for(const id of ["running","completed","failed","unknown"]) {
    await expect(lane(id).getByTestId("kanban-lane-adhoc-count")).toHaveText("+1 ad hoc");
    await expect(lane(id).getByTestId("adhoc-card")).toContainText("Ad hoc");
  }
  const keys=await board.getByTestId("adhoc-card").evaluateAll(els=>els.map(el=>el.getAttribute("data-adhoc-key")));
  expect(new Set(keys).size).toBe(4);
  await expect(board.getByTestId("kanban-adhoc-count")).toContainText("4 ad hoc");
  await expect(board.getByTestId("kanban-adhoc-note")).toContainText("Delta: ad hoc observation unavailable");
  await expect(board.getByTestId("kanban-adhoc-note")).toContainText("Runtime success is not proof");
  await expect(lane("scheduled").getByTestId("adhoc-card")).toHaveCount(0);
  await expect(lane("scheduled").getByTestId("kanban-lane-adhoc-count")).toHaveCount(0);
  const next=await lane("scheduled").getByTestId("kanban-card").evaluateAll(els=>els.map(el=>el.getAttribute("data-agent")));
  expect(next.length).toBeLessThanOrEqual(4);
  expect(new Set(next).size).toBe(next.length);
  const title=lane("completed").getByTestId("adhoc-task-title");
  await expect(title).toHaveText("Mission Control · Fix Jarvis ad hoc compatibility");
  await page.setViewportSize({width:390,height:844});
  await expect(title).toBeVisible();
  const layout=await title.evaluate(el=>({
    available:el.clientWidth,actual:el.scrollWidth,wrap:getComputedStyle(el).overflowWrap,
    titleHeight:el.getBoundingClientRect().height,
  }));
  expect(layout.actual).toBeLessThanOrEqual(layout.available+1);
  expect(layout.wrap).toBe("anywhere");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});
