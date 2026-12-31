/**
 * The sections of the Mission Control overview, in the order they appear.
 *
 * One list, used by the navigation bar and by the page that renders the
 * sections, so a link can never point at an id that does not exist and the
 * order of the links always matches the order of the content.
 *
 * The ids are plain anchors on the real sections. Nothing here is a route:
 * the navigation never leaves the page, never asks the server for anything
 * and never opens a new connection of its own.
 */

export interface DashboardSection {
  /** The id of the section element on the page. */
  id: string;
  /** The short label shown in the navigation bar. */
  label: string;
}

export const DASHBOARD_SECTIONS: DashboardSection[] = [
  { id: "mc-overview", label: "Overview" },
  { id: "mc-token-cost", label: "Token & cost" },
  { id: "mc-fleet", label: "Fleet & jobs" },
  { id: "mc-agents", label: "Agent office" },
  { id: "mc-live-activity", label: "Live activity" },
];

/** The id of the overview section. */
export const OVERVIEW_SECTION_ID = "mc-overview";