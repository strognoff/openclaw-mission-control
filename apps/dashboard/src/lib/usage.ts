/**
 * Token/cost presentation helpers.
 *
 * Pure functions, no React, no DOM. Safe to import anywhere.
 *
 * The one rule this module enforces: an unknown value is never rendered as
 * a zero. A null token count or a null cost renders as an em dash, and a
 * fleet figure that could only be summed from some of the hosts says so.
 */

import type { UsageSummary, UsageWindow } from "@openclaw-mc/shared";

export type UsageCoverage = "complete" | "partial" | "unknown";

/** One host's contribution to the fleet view. */
export interface FleetUsageEntry {
  id: string;
  name: string;
  usage: UsageSummary | null | undefined;
}

/** A summed set of usage figures, with an honest coverage marker. */
export interface UsageTotals {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  total: number | null;
  cost: number | null;
  calls: number | null;
  coverage: UsageCoverage;
}

/** The fleet's combined view. */
export interface FleetUsageView {
  /** How many hosts the fleet has. */
  agentsTotal: number;
  /** How many hosts reported usage. */
  agentsReporting: number;
  /** How many hosts reported nothing. */
  agentsMissing: number;
  day: UsageTotals;
  month: UsageTotals;
  /**
   * The oldest "as of" among the hosts that reported, because a combined
   * figure is only as fresh as its stalest input. Null when nobody
   * reported.
   */
  asOf: string | null;
}

/** A window prepared for display. */
export interface UsageWindowView {
  period: "day" | "month";
  startAt: string;
  endAt: string;
  totals: UsageTotals;
  models: {
    provider: string | null;
    model: string | null;
    totals: UsageTotals;
  }[];
  truncated: boolean;
  agentDatabases: number | null;
}

/** Compact token count. A null is an em dash, never a zero. */
export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const magnitude = Math.abs(value);
  if (magnitude >= 1e9) return (value / 1e9).toFixed(2) + "B";
  if (magnitude >= 1e6) return (value / 1e6).toFixed(1) + "M";
  if (magnitude >= 1e3) return (value / 1e3).toFixed(1) + "K";
  return String(Math.round(value));
}

/** A USD amount. A null is an em dash, never a zero. */
export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.01) return "<$0.01";
  return "$" + value.toFixed(2);
}

/** Human label for a coverage marker. */
export function coverageLabel(coverage: UsageCoverage): string {
  if (coverage === "complete") return "Fully priced";
  if (coverage === "partial") return "Partially priced";
  return "Pricing unknown";
}

/** A model count. A null is an em dash, never a zero. */
export function formatCalls(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-GB");
}

function emptyTotals(coverage: UsageCoverage = "unknown"): UsageTotals {
  return {
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    total: null,
    cost: null,
    calls: null,
    coverage,
  };
}

/**
 * Sum a field across windows.
 *
 * One unknown input poisons the sum: the result is unknown rather than a
 * smaller number that looks complete.
 */
function sumField(windows: UsageWindow[], pick: (w: UsageWindow) => number | null): number | null {
  let total = 0;
  for (const window of windows) {
    const value = pick(window);
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

/** Sum one window across several hosts. */
export function sumWindows(windows: (UsageWindow | null | undefined)[]): UsageTotals {
  const present = windows.filter((w): w is UsageWindow => !!w);
  if (present.length === 0) return emptyTotals();

  const cost = sumField(present, (w) => w.cost.amount);
  let coverage: UsageCoverage = "complete";
  for (const window of present) {
    if (window.cost.coverage === "unknown") {
      coverage = "unknown";
      break;
    }
    if (window.cost.coverage === "partial") coverage = "partial";
  }
  if (cost === null) coverage = "unknown";

  return {
    input: sumField(present, (w) => w.tokens.input),
    output: sumField(present, (w) => w.tokens.output),
    cacheRead: sumField(present, (w) => w.tokens.cacheRead),
    cacheWrite: sumField(present, (w) => w.tokens.cacheWrite),
    total: sumField(present, (w) => w.tokens.total),
    cost,
    calls: sumField(present, (w) => w.calls),
    coverage,
  };
}

/** Prepare one window for display. */
export function usageWindowView(
  usage: UsageSummary | null | undefined,
  period: "day" | "month",
): UsageWindowView | null {
  if (!usage) return null;
  const window = usage[period];
  if (!window) return null;
  return {
    period,
    startAt: window.startAt,
    endAt: window.endAt,
    totals: sumWindows([window]),
    models: usage.models.map((model) => ({
      provider: model.provider,
      model: model.model,
      totals: sumWindows([
        {
          period,
          startAt: window.startAt,
          endAt: window.endAt,
          tokens: model.tokens,
          cost: model.cost,
          calls: model.calls,
        },
      ]),
    })),
    truncated: usage.truncated,
    agentDatabases: usage.agentDatabases ?? null,
  };
}

/**
 * Combine several hosts into the fleet view.
 *
 * A host that reported nothing is counted and named in the view: the fleet
 * figure covers the hosts that answered, and the coverage marker says so.
 */
export function fleetUsageView(entries: FleetUsageEntry[]): FleetUsageView {
  const reporting = entries.filter((entry) => !!entry.usage);
  const day = sumWindows(reporting.map((entry) => entry.usage?.day));
  const month = sumWindows(reporting.map((entry) => entry.usage?.month));

  // A fleet figure that could only be summed from some of the hosts is
  // partial by construction, even when every host that answered priced its
  // usage completely.
  if (reporting.length < entries.length) {
    if (reporting.length > 0) {
      if (day.coverage !== "unknown") day.coverage = "partial";
      if (month.coverage !== "unknown") month.coverage = "partial";
    }
  }

  const asOf = reporting.reduce<string | null>((oldest, entry) => {
    const value = entry.usage?.asOf;
    if (!value) return oldest;
    if (oldest === null) return value;
    return Date.parse(value) < Date.parse(oldest) ? value : oldest;
  }, null);

  return {
    agentsTotal: entries.length,
    agentsReporting: reporting.length,
    agentsMissing: entries.length - reporting.length,
    day,
    month,
    asOf,
  };
}

/**
 * The compact headline for the collapsed token/cost section.
 *
 * Two facts only: how many hosts answered, and today's estimated cost.
 * When nobody answered at all the subtotal is replaced by "No report", so
 * an empty fleet can never be read as a zero. A cost that could not be
 * priced stays an em dash, for the same reason.
 */
export interface UsageHeadline {
  /** Hosts that reported usage. */
  reporting: number;
  /** Hosts in the fleet. */
  total: number;
  /** "3/4 hosts reported". */
  coverage: string;
  /** Today's estimate, an unknown dash, or "No report". */
  today: string;
  /** True when no host reported any usage at all. */
  noReport: boolean;
}

/** Build the collapsed header's headline from the fleet view. */
export function usageHeadline(fleet: FleetUsageView): UsageHeadline {
  const noReport = fleet.agentsReporting === 0;
  return {
    reporting: fleet.agentsReporting,
    total: fleet.agentsTotal,
    coverage: fleet.agentsReporting + "/" + fleet.agentsTotal + " hosts reported",
    today: noReport ? "No report" : "Today est. " + formatUsd(fleet.day.cost),
    noReport,
  };
}

