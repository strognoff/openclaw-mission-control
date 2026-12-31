/**
 * Browser tests for the navigation between the sections of the overview.
 *
 * What is asserted here
 * ---------------------
 *   - the bar offers one link per REAL section of the page (overview,
 *     token & cost, fleet & jobs, agent office, live activity), each with
 *     a working anchor;
 *   - following a link scrolls the section into view BELOW the sticky bar
 *     instead of underneath it;
 *   - the link of the section being read is marked with aria-current;
 *   - the two sections that are collapsed disclosures (token & cost and
 *     agent office) are OPENED by the link, because an anchor into a closed
 *     disclosure lands on an empty box;
 *   - on a desktop window the bar sticks to the top of the window while
 *     the page scrolls;
 *   - on a phone window the bar collapses behind a "Sections" button, the
 *     button reports its state to assistive technology, Escape closes it
 *     and puts the focus back on the button;
 *   - the navigation takes NO width away from the Kanban board: the board
 *     still fills the window on a desktop, still scrolls on its own on a
 *     phone, and the page itself never scrolls sideways.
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
  process.env.MC_DASHBOARD_BASE_URL || "http://127.0.0.1:3213/agents"
).replace(/\/+$/, "");

/** The sections the navigation offers, in the order the page shows them. */
const SECTIONS = [
  { id: "mc-overview", label: "Overview" },
  { id: "mc-token-cost", label: "Token & cost" },
  { id: "mc-fleet", label: "Fleet & jobs" },
  { id: "mc-agents", label: "Agent office" },
  { id: "mc-live-activity", label: "Live activity" },
];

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

/** Wait until the page has stopped scrolling (smooth scrolling included). */
async function scrollSettled(page: Page) {
  await page.waitForFunction(
    () => {
      const store = window as unknown as { __mcScrollY?: number };
      const y = window.scrollY;
      const stable = store.__mcScrollY === y;
      store.__mcScrollY = y;
      return stable;
    },
    null,
    { timeout: 10_000, polling: 100 },
  );
}

/** The geometry of the navigation bar and of a section, in page pixels. */
async function navGeometry(page: Page, sectionId: string) {
  return await page.evaluate((id) => {
    const nav = document.querySelector('[data-testid="section-nav"]');
    const target = document.getElementById(id);
    const navRect = nav?.getBoundingClientRect() ?? null;
    const targetRect = target?.getBoundingClientRect() ?? null;
    const doc = document.documentElement;
    return {
      navTop: navRect?.top ?? 0,
      navBottom: navRect?.bottom ?? 0,
      navHeight: nav?.offsetHeight ?? 0,
      targetTop: targetRect?.top ?? 0,
      targetBottom: targetRect?.bottom ?? 0,
      targetDocTop: (targetRect?.top ?? 0) + window.scrollY,
      pageScrollHeight: doc.scrollHeight,
      viewportHeight: window.innerHeight,
      pageScrollWidth: doc.scrollWidth,
      pageClientWidth: doc.clientWidth,
      scrollY: window.scrollY,
    };
  }, sectionId);
}

/**
 * The bar sticks to the top of the window, so a section followed by an
 * anchor must not end up UNDER the bar.
 *
 * There are two honest cases:
 *
 *   - the page is long enough to bring the section to the top of the
 *     window, and it must land just below the bar (the page reserves
 *     `scroll-padding-top` for exactly that);
 *   - the page ran out of scroll — the section is the last thing on the
 *     page and the window cannot be scrolled any further — and then the
 *     section must still be fully in view.
 */
async function expectSectionVisibleBelowBar(
  page: Page,
  sectionId: string,
) {
  const geo = await navGeometry(page, sectionId);

  // Never hidden behind the bar, in either case.
  expect(
    geo.targetTop,
    `${sectionId} is hidden behind the navigation bar`,
  ).toBeGreaterThanOrEqual(geo.navBottom - 2);

  const maxScroll = geo.pageScrollHeight - geo.viewportHeight;
  // The position the section would take if the page could scroll it up to
  // the scroll-padding edge (96px, see globals.css).
  const wantedScroll = geo.targetDocTop - 96;

  if (wantedScroll <= maxScroll) {
    // The page is long enough: the section must sit just below the bar.
    expect(
      geo.targetTop,
      `${sectionId} did not land just below the bar`,
    ).toBeLessThan(geo.navBottom + 160);
  } else {
    // The page ran out of scroll: the section must still be in view.
    expect(
      geo.targetBottom,
      `${sectionId} is not fully in view`,
    ).toBeLessThanOrEqual(geo.viewportHeight + 1);
  }

  return geo;
}

/** The horizontal geometry of the Kanban board and of the page around it. */
async function boardGeometry(page: Page) {
  return await page.evaluate(() => {
    const region = document.querySelector(
      '[data-testid="kanban-scroll"]',
    ) as HTMLElement | null;
    const doc = document.documentElement;
    const regionRect = region?.getBoundingClientRect() ?? null;
    return {
      regionScrollWidth: region?.scrollWidth ?? 0,
      regionClientWidth: region?.clientWidth ?? 0,
      regionLeft: regionRect?.left ?? 0,
      regionRight: regionRect?.right ?? 0,
      regionWidth: regionRect?.width ?? 0,
      pageScrollWidth: doc.scrollWidth,
      pageClientWidth: doc.clientWidth,
    };
  });
}

/** Open the Kanban view and wait for the board to be on screen. */
async function openKanban(page: Page) {
  const board = page.getByTestId("kanban-board");
  if (await board.isVisible().catch(() => false)) return;
  await page.getByTestId("live-activity-tab-kanban").click();
  await expect(board).toBeVisible();
}

for (const width of [1440, 1920]) {
  test.describe(`section navigation on a ${width}px desktop window`, () => {
    test.use({ viewport: { width, height: 900 } });

    test.beforeEach(async ({ page }) => {
      await signIn(page);
    });

    test("offers one link per real section", async ({ page }) => {
      const nav = page.getByTestId("section-nav");
      await expect(nav).toBeVisible();

      for (const section of SECTIONS) {
        const link = page.getByTestId(`section-nav-link-${section.id}`);
        await expect(link).toBeVisible();
        await expect(link).toHaveText(section.label);
        await expect(link).toHaveAttribute("href", `#${section.id}`);
      }
    });

    test("stays on screen while the page scrolls", async ({ page }) => {
      const nav = page.getByTestId("section-nav");
      await expect(nav).toBeVisible();

      // Far down the page the bar is still on screen, pinned to the top.
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await scrollSettled(page);

      const box = (await nav.boundingBox()) ?? { x: 0, y: 0, height: 0 };
      expect(box.y).toBeGreaterThanOrEqual(-1);
      expect(box.y).toBeLessThanOrEqual(4);
    });

    test("scrolls a section into view below the bar", async ({ page }) => {
      // A section in the middle of the page has room to scroll up, so it
      // must land just below the sticky bar.
      await page.getByTestId("section-nav-link-mc-fleet").click();
      await scrollSettled(page);

      const geo = await expectSectionVisibleBelowBar(page, "mc-fleet");
      expect(geo.targetTop).toBeGreaterThanOrEqual(geo.navBottom - 2);
      expect(geo.targetTop).toBeLessThan(geo.navBottom + 160);
      expect(page.url()).toContain("#mc-fleet");

      // The last section on the page is either scrolled up the same way or
      // already in view — either way it is never under the bar.
      await page.getByTestId("section-nav-link-mc-live-activity").click();
      await scrollSettled(page);
      await expectSectionVisibleBelowBar(page, "mc-live-activity");
      expect(page.url()).toContain("#mc-live-activity");
    });

    test("marks the section being read", async ({ page }) => {
      const liveActivity = page.getByTestId("section-nav-link-mc-live-activity");
      await liveActivity.click();
      await scrollSettled(page);

      await expect(liveActivity).toHaveAttribute("aria-current", "true");

      const overview = page.getByTestId("section-nav-link-mc-overview");
      await expect(overview).not.toHaveAttribute("aria-current", "true");

      // And the mark follows the reader back up the page.
      await page.getByTestId("section-nav-link-mc-overview").click();
      await scrollSettled(page);
      await expect(overview).toHaveAttribute("aria-current", "true");
    });

    test("marks a section that lands exactly on the anchor offset", async ({
      page,
    }) => {
      // Reproduces the live page: a section reached through an anchor lands
      // `scroll-padding-top` below the top of the window. That offset is
      // BELOW the bottom of the sticky bar, so a reading line placed just
      // under the bar would keep the mark on the PREVIOUS section while the
      // new one is on screen.
      //
      // Extra room at the bottom of the page keeps every target reachable
      // at that offset, so the case is not replaced by the "the very bottom
      // of the document belongs to the last section" rule.
      await page.addStyleTag({
        content: "body { padding-bottom: 3000px; }",
      });

      for (const id of ["mc-fleet", "mc-agents", "mc-live-activity"]) {
        await page.evaluate((sectionId) => {
          const element = document.getElementById(sectionId);
          if (!element) throw new Error(`missing section ${sectionId}`);
          const padding = Number.parseFloat(
            window.getComputedStyle(document.documentElement).scrollPaddingTop,
          );
          const top = element.getBoundingClientRect().top + window.scrollY;
          window.scrollTo({
            top: Math.max(0, top - padding),
            behavior: "instant",
          });
        }, id);
        await scrollSettled(page);

        const state = await page.evaluate((sectionId) => {
          const element = document.getElementById(sectionId);
          const nav = document.querySelector('[data-testid="section-nav"]');
          const marked = Array.from(
            document.querySelectorAll<HTMLElement>(
              "[data-testid^='section-nav-link-']",
            ),
          )
            .filter((el) => el.getAttribute("aria-current") === "true")
            .map((el) => el.getAttribute("data-testid"))
            .join(",");
          return {
            marked,
            targetTop: element?.getBoundingClientRect().top ?? 0,
            navBottom: (nav?.getBoundingClientRect().bottom ?? 0) + 12,
            atBottom:
              window.scrollY + window.innerHeight >=
              document.documentElement.scrollHeight - 2,
          };
        }, id);

        // The section is on screen, just under the bar, and the page is not
        // at the bottom — so it is the section being read.
        expect(state.atBottom).toBe(false);
        expect(state.targetTop).toBeGreaterThan(state.navBottom - 40);
        expect(state.marked).toBe(`section-nav-link-${id}`);
      }
    });

    test("opens the collapsed sections it links to", async ({ page }) => {
      const tokenCost = page.locator("#mc-token-cost");
      await expect(tokenCost).not.toHaveAttribute("open", /.*/);

      await page.getByTestId("section-nav-link-mc-token-cost").click();
      await scrollSettled(page);
      await expect(tokenCost).toHaveAttribute("open", /.*/);

      const office = page.locator("#mc-agents");
      await expect(office).not.toHaveAttribute("open", /.*/);

      await page.getByTestId("section-nav-link-mc-agents").click();
      await scrollSettled(page);
      await expect(office).toHaveAttribute("open", /.*/);
    });

    test("is reachable with the keyboard", async ({ page }) => {
      const link = page.getByTestId("section-nav-link-mc-fleet");
      await link.focus();
      await expect(link).toBeFocused();

      await page.keyboard.press("Enter");
      await scrollSettled(page);

      await expectSectionVisibleBelowBar(page, "mc-fleet");
      expect(page.url()).toContain("#mc-fleet");
    });

    test("takes no width away from the Kanban board", async ({ page }) => {
      await openKanban(page);
      const geo = await boardGeometry(page);

      // The board still fills the window, minus the page's own gutter.
      expect(geo.regionWidth).toBeGreaterThanOrEqual(width - 96);
      expect(geo.regionLeft).toBeLessThanOrEqual(48);
      expect(width - geo.regionRight).toBeLessThanOrEqual(48);

      // The board does not need a horizontal scrollbar of its own ...
      expect(geo.regionScrollWidth - geo.regionClientWidth).toBeLessThanOrEqual(1);

      // ... and the page never scrolls sideways.
      expect(geo.pageScrollWidth - geo.pageClientWidth).toBeLessThanOrEqual(1);
    });

    test("never makes the page scroll sideways", async ({ page }) => {
      for (const section of SECTIONS) {
        await page.getByTestId(`section-nav-link-${section.id}`).click();
        await scrollSettled(page);
        const geo = await navGeometry(page, section.id);
        expect(
          geo.pageScrollWidth - geo.pageClientWidth,
          `the page scrolls sideways at ${section.id}`,
        ).toBeLessThanOrEqual(1);
      }
    });

    test("leaves the overview itself unchanged", async ({ page }) => {
      // The navigation is added to the overview, so the overview still has
      // to render exactly what it rendered before: the page heading, the
      // fleet, the token and cost disclosure, the agent office and the
      // live activity feed.
      await expect(
        page.getByRole("heading", { name: /Mission Control/i }).first(),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: /Agent fleet/i }),
      ).toBeVisible();
      await expect(page.getByTestId("token-cost-details")).toBeVisible();
      await expect(page.getByTestId("agent-office-panel")).toBeVisible();
      await expect(page.getByTestId("live-activity-section")).toBeVisible();

      // The header of the page is untouched: the navigation bar is a
      // section list, not a replacement for the page header.
      await expect(page.getByRole("link", { name: "Agents" })).toBeVisible();
    });
  });
}

test.describe("section navigation on a 390px phone window", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("collapses the links behind a button", async ({ page }) => {
    const toggle = page.getByTestId("section-nav-toggle");
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // The links are not on screen while the bar is closed.
    await expect(page.getByTestId("section-nav-link-mc-overview")).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("section-nav-link-mc-overview")).toBeVisible();
  });

  test("follows a link and closes the menu", async ({ page }) => {
    const toggle = page.getByTestId("section-nav-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    await page.getByTestId("section-nav-link-mc-live-activity").click();
    await scrollSettled(page);

    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await expectSectionVisibleBelowBar(page, "mc-live-activity");
  });

  test("closes on Escape and keeps the focus on the button", async ({
    page,
  }) => {
    const toggle = page.getByTestId("section-nav-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
  });

  test("opens a collapsed section from the menu", async ({ page }) => {
    await page.getByTestId("section-nav-toggle").click();
    await page.getByTestId("section-nav-link-mc-token-cost").click();
    await scrollSettled(page);

    await expect(page.locator("#mc-token-cost")).toHaveAttribute("open", /.*/);
  });

  test("never makes the page scroll sideways", async ({ page }) => {
    const toggle = page.getByTestId("section-nav-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    const geo = await navGeometry(page, "mc-overview");
    expect(geo.pageScrollWidth - geo.pageClientWidth).toBeLessThanOrEqual(1);
  });

  test("leaves the Kanban board scrolling on its own", async ({ page }) => {
    await openKanban(page);
    const geo = await boardGeometry(page);

    // The board keeps its own horizontal scroll on a phone.
    expect(geo.regionScrollWidth - geo.regionClientWidth).toBeGreaterThan(0);

    // And the page still does not scroll sideways.
    expect(geo.pageScrollWidth - geo.pageClientWidth).toBeLessThanOrEqual(1);
  });
});