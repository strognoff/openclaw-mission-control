"use client";

/**
 * SectionNav — navigation between the real sections of the overview page.
 *
 * The overview is a single long page: the fleet snapshot, the token and
 * cost disclosure, the agent fleet cards, the agent office disclosure and
 * the live activity board (timeline / kanban). Scrolling that page on a
 * phone means a lot of thumb work, so this bar adds anchors for the
 * sections that are already there.
 *
 * What it deliberately does NOT do
 * --------------------------------
 *   - it adds no route, no page and no request: every link is an anchor
 *     into the page that is already rendered;
 *   - it opens no stream and polls nothing: the live activity board keeps
 *     its own single cached SSE connection;
 *   - it takes no width away from the board. It is a horizontal bar across
 *     the top of the content, never a side column, so the Kanban board
 *     still gets the full window width.
 *
 * Behaviour
 * ---------
 *   - On a desktop window the links sit in one compact row that sticks to
 *     the top of the window while the page scrolls.
 *   - On a narrow window the row collapses behind a "Sections" button, so
 *     the bar never pushes the page sideways on a phone.
 *   - The link for the section you are reading is marked with
 *     `aria-current="true"` and is highlighted.
 *   - Two of the sections are collapsed disclosures. Following a link to
 *     one of them opens it, because an anchor into a closed disclosure
 *     would land on an empty box.
 *   - Every link is a real link with a real `href`, so it can be copied,
 *     opened in a new tab and reached with the keyboard.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { DashboardSection } from "@/lib/dashboard-sections";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The offset a section reached through an anchor lands at.
 *
 * `scroll-padding-top` on the root element is the single rule that decides
 * where an anchor, a fragment navigation and `scrollIntoView()` put the
 * target, so it is also the right yardstick for "which section is being
 * read". Zero when the browser does not report it.
 */
function readScrollPaddingTop(): number {
  if (typeof window === "undefined" || !document.documentElement) return 0;
  const raw = window
    .getComputedStyle(document.documentElement)
    .scrollPaddingTop;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Open a collapsed disclosure.
 *
 * The token and cost panel and the agent office panel are `<details>`
 * elements that start closed. An anchor into a closed disclosure lands on
 * a summary with nothing under it, so the disclosure is opened first.
 */
function openDisclosure(element: HTMLElement): void {
  if (element instanceof HTMLDetailsElement && !element.open) {
    element.open = true;
  }
}

/** Move the keyboard focus to a section without scrolling the page again. */
function focusSection(element: HTMLElement): void {
  if (element instanceof HTMLDetailsElement) {
    const summary = element.querySelector("summary");
    if (summary instanceof HTMLElement) {
      summary.focus({ preventScroll: true });
      return;
    }
  }
  if (!element.hasAttribute("tabindex")) {
    element.setAttribute("tabindex", "-1");
  }
  element.focus({ preventScroll: true });
}

export function SectionNav({ sections }: { sections: DashboardSection[] }) {
  const [activeId, setActiveId] = useState(sections[0]?.id ?? "");
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  /**
   * Which section is being read.
   *
   * The line is the top of the reading area: the sticky bar ends at
   * `navTop + navHeight`, and a section reached through an anchor lands
   * `scroll-padding-top` below the top of the window. The line therefore
   * has to sit at the LARGER of the two, otherwise a section that was
   * just followed stays below the line and the previous section keeps
   * the mark — visible on the live page, where the last section lands
   * exactly on the anchor offset.
   */
  const computeActive = useCallback(() => {
    const nav = navRef.current;
    const navRect = nav?.getBoundingClientRect();
    const navHeight = nav?.offsetHeight ?? 0;
    const navTop = navRect?.top ?? 0;
    const scrollPadding = readScrollPaddingTop();
    const line = navTop + Math.max(navHeight + 12, scrollPadding);

    let bestId = "";
    let bestTop = Number.NEGATIVE_INFINITY;
    for (const section of sections) {
      const element = document.getElementById(section.id);
      if (!element) continue;
      const top = element.getBoundingClientRect().top;
      // A section that sits exactly ON the line has been reached.
      if (top <= line + 2 && top > bestTop) {
        bestTop = top;
        bestId = section.id;
      }
    }

    const doc = document.documentElement;
    const atBottom =
      window.scrollY + window.innerHeight >= doc.scrollHeight - 2;
    if (atBottom && sections.length > 0) {
      bestId = sections[sections.length - 1].id;
    }

    setActiveId((current) => (current === bestId ? current : bestId || current));
  }, [sections]);

  // Track the section being read while the page scrolls.
  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        computeActive();
      });
    };

    computeActive();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [computeActive]);

  /**
   * Follow a section.
   *
   * The bar is closed first and the scroll happens after the browser has
   * laid the page out again: on a narrow window the open menu makes the
   * bar taller, and scrolling into a position that is calculated before
   * the bar shrinks would put the section under it.
   *
   * The hash is kept in the address bar so the position can be copied and
   * shared, and so a reload lands on the same section with its disclosure
   * open.
   */
  const goTo = useCallback((id: string) => {
    setActiveId(id);
    setMenuOpen(false);
    setPendingTarget(id);
  }, []);

  // The scroll runs after the render that closed the menu, so the page is
  // measured in its final layout.
  useEffect(() => {
    if (!pendingTarget) return;
    const element = document.getElementById(pendingTarget);
    if (element) {
      openDisclosure(element);
      element.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start",
      });
      focusSection(element);
      if (typeof window.history?.pushState === "function") {
        window.history.pushState(null, "", `#${pendingTarget}`);
      }
    }
    setPendingTarget(null);
  }, [pendingTarget]);

  // A link that points at the section you are already in still has to open
  // its disclosure, and a hash that arrives from outside the page (a shared
  // link, the back button) has to open its disclosure too.
  useEffect(() => {
    const applyHash = () => {
      const id = window.location.hash.replace(/^#/, "");
      if (!id) return;
      const element = document.getElementById(id);
      if (!element) return;
      openDisclosure(element);
      setActiveId(id);
      element.scrollIntoView({ behavior: "auto", block: "start" });
    };

    applyHash();
    window.addEventListener("hashchange", applyHash);
    window.addEventListener("popstate", applyHash);
    return () => {
      window.removeEventListener("hashchange", applyHash);
      window.removeEventListener("popstate", applyHash);
    };
  }, []);

  // Escape closes the menu and puts the focus back on the button that
  // opened it; a click outside closes it as well.
  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      toggleRef.current?.focus();
    };
    const onPointerDown = (event: MouseEvent) => {
      const nav = navRef.current;
      if (nav && event.target instanceof Node && !nav.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [menuOpen]);

  return (
    <nav
      ref={navRef}
      aria-label="Dashboard sections"
      data-testid="section-nav"
      className="sticky top-0 z-30 -mx-4 border-b border-slate-800/80 bg-slate-950/90 px-4 py-2 backdrop-blur sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={menuOpen}
          aria-controls="mc-section-menu"
          onClick={() => setMenuOpen((open) => !open)}
          data-testid="section-nav-toggle"
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 lg:hidden"
        >
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            className="h-4 w-4"
          >
            {menuOpen ? (
              <path d="M6 6l12 12M18 6L6 18" />
            ) : (
              <path d="M4 7h16M4 12h16M4 17h16" />
            )}
          </svg>
          Sections
        </button>

        <ul
          id="mc-section-menu"
          data-testid="section-nav-menu"
          hidden={!menuOpen}
          className={
            menuOpen
              ? "flex w-full flex-col gap-1 pt-1 lg:w-auto lg:flex-row lg:items-center lg:gap-1 lg:pt-0"
              : "hidden lg:flex lg:items-center lg:gap-1"
          }
        >
          {sections.map((section) => {
            const active = activeId === section.id;
            return (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  onClick={(event) => {
                    event.preventDefault();
                    goTo(section.id);
                  }}
                  aria-current={active ? "true" : undefined}
                  data-testid={`section-nav-link-${section.id}`}
                  className={`block rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 ${
                    active
                      ? "bg-indigo-500/20 text-indigo-100 ring-1 ring-indigo-400/40"
                      : "text-slate-300 hover:bg-slate-800/70 hover:text-slate-100"
                  }`}
                >
                  {section.label}
                </a>
              </li>
            );
          })}
        </ul>
      </div>
    </nav>
  );
}