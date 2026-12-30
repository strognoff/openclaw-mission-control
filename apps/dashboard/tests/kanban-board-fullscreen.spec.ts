/** Fullscreen against the existing fixture dashboard, not the real fleet. */
import { expect, test, type Page } from "@playwright/test";

const OWNER_TOKEN =
  process.env.MC_TEST_OWNER_TOKEN || "test-owner-token-fixture-0123456789";
const BASE = (
  process.env.MC_DASHBOARD_BASE_URL || "http://127.0.0.1:3211/agents"
).replace(/\/+$/, "");

async function openKanban(page: Page) {
  await page.goto(new URL("login", BASE + "/").toString());
  await page.getByLabel(/Owner token/i).fill(OWNER_TOKEN);
  await page.getByRole("button", { name: /Sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.includes("/login"));
  await page.getByTestId("live-activity-tab-kanban").click();
  await expect(page.getByTestId("kanban-board")).toBeVisible();
}
const section = (page: Page) => page.getByTestId("live-activity-section");
const toggle = (page: Page) => page.getByTestId("live-activity-fullscreen");
async function laneHeight(page: Page) {
  return await page.getByTestId("kanban-lane").first().locator("ul")
    .evaluate((el) => el.getBoundingClientRect().height);
}

test.describe("fullscreen Live Activity", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("native fullscreen expands one board, then restores normal view and focus", async ({ page }) => {
    await openKanban(page);
    const supported = await page.evaluate(() => document.fullscreenEnabled && typeof HTMLElement.prototype.requestFullscreen === "function");
    test.skip(!supported, "Browser has no native element fullscreen API");
    const previousHeight = await laneHeight(page);
    const board = page.getByTestId("kanban-board");
    // Mark the existing board node; a remount would lose this marker.
    await board.evaluate((el) => el.setAttribute("data-test-board-instance", "original"));
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "native");
    expect(await page.evaluate(() => document.fullscreenElement?.getAttribute("data-testid"))).toBe("live-activity-section");
    await expect(board).toHaveCount(1);
    await expect(board).toHaveAttribute("data-test-board-instance", "original");
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    expect(await laneHeight(page)).toBeGreaterThan(previousHeight);
    const dimensions = await page.getByTestId("kanban-scroll").evaluate((el) => ({ width: el.clientWidth, scroll: el.scrollWidth }));
    expect(dimensions.scroll - dimensions.width).toBeLessThanOrEqual(1);
    // Simulate a browser-native exit notification (Escape/window control).
    await page.evaluate(() => document.exitFullscreen());
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "none");
    await expect(toggle(page)).toBeFocused();
    await expect(board).toHaveAttribute("data-test-board-instance", "original");
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "native");
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "none");
  });

  test("denied browser fullscreen falls back to keyboard-accessible overlay", async ({ page }) => {
    await page.addInitScript(() => {
      HTMLElement.prototype.requestFullscreen = () => Promise.reject(new DOMException("fixture denied", "NotAllowedError"));
    });
    await openKanban(page);
    const board = page.getByTestId("kanban-board");
    await board.evaluate((el) => el.setAttribute("data-test-board-instance", "original"));
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "overlay");
    await expect(section(page)).toHaveAttribute("aria-modal", "true");
    await expect(toggle(page)).toBeFocused();
    const geometry = await section(page).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight, pageLocked: document.body.style.overflow === "hidden", inertCount: document.querySelectorAll("[inert]").length };
    });
    expect(geometry).toMatchObject({ x: 0, y: 0, width: geometry.vw, height: geometry.vh, pageLocked: true });
    expect(geometry.inertCount).toBeGreaterThan(0);
    await page.keyboard.press("Tab");
    expect(await section(page).evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "none");
    await expect(toggle(page)).toBeFocused();
    await expect(board).toHaveAttribute("data-test-board-instance", "original");
    expect(await page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
    expect(await page.locator("[inert]").count()).toBe(0);
  });
});

test.describe("mobile fullscreen fallback", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("narrow screen keeps horizontal scrolling inside the single board", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(document, "fullscreenEnabled", { value: false });
    });
    await openKanban(page);
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "overlay");
    const geo = await page.getByTestId("kanban-scroll").evaluate((el) => ({
      boardWidth: el.clientWidth, scrollWidth: el.scrollWidth,
      pageWidth: document.documentElement.clientWidth, pageScroll: document.documentElement.scrollWidth,
    }));
    expect(geo.scrollWidth).toBeGreaterThan(geo.boardWidth);
    expect(geo.pageScroll).toBeLessThanOrEqual(geo.pageWidth + 1);
    await expect(page.getByTestId("kanban-board")).toHaveCount(1);
    await toggle(page).click();
    await expect(section(page)).toHaveAttribute("data-fullscreen-mode", "none");
  });
});
