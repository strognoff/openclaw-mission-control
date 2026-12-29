/**
 * Unit tests for the token/cost presentation helpers.
 *
 * The rule these lock down: an unknown value is never rendered as a zero.
 * A null token count, a null cost and a host that reported nothing all
 * have to be visibly different from a measured zero, because "we do not
 * know" and "it was free" are completely different facts.
 */

import { describe, expect, it } from "vitest";
import type { UsageSummary, UsageWindow } from "@openclaw-mc/shared";
import {
  coverageLabel,
  fleetUsageView,
  formatCalls,
  formatTokenCount,
  formatUsd,
  sumWindows,
  usageHeadline,
  usageWindowView,
} from "@/lib/usage";

function window(
  overrides: Partial<UsageWindow> = {},
): UsageWindow {
  return {
    period: "day",
    startAt: "2026-12-29T00:00:00.000Z",
    endAt: "2026-12-30T00:00:00.000Z",
    tokens: { input: 100, output: 50, cacheRead: 200, cacheWrite: 10, total: 360 },
    cost: {
      amount: 1.25,
      currency: "USD",
      basis: "runtime-estimated",
      coverage: "complete",
      missingCostEntries: 0,
      cacheUnmeasuredInputTokens: 0,
    },
    calls: 4,
    ...overrides,
  };
}

function summary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  return {
    source: "session-usage",
    asOf: "2026-12-29T12:00:00.000Z",
    timezone: "UTC",
    day: window(),
    month: window({
      period: "month",
      startAt: "2026-12-01T00:00:00.000Z",
      endAt: "2027-01-01T00:00:00.000Z",
      tokens: { input: 200, output: 100, cacheRead: 400, cacheWrite: 20, total: 720 },
      cost: {
        amount: 2.5,
        currency: "USD",
        basis: "runtime-estimated",
        coverage: "complete",
        missingCostEntries: 0,
        cacheUnmeasuredInputTokens: 0,
      },
      calls: 8,
    }),
    models: [],
    truncated: false,
    agentDatabases: 1,
    untimedRows: 0,
    ...overrides,
  };
}

describe("formatTokenCount", () => {
  it("renders a null as an em dash, never as zero", () => {
    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(undefined)).toBe("—");
    expect(formatTokenCount(Number.NaN)).toBe("—");
  });

  it("renders a measured zero as zero", () => {
    expect(formatTokenCount(0)).toBe("0");
  });

  it("compacts large counts", () => {
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1500)).toBe("1.5K");
    expect(formatTokenCount(2_500_000)).toBe("2.5M");
    expect(formatTokenCount(3_200_000_000)).toBe("3.20B");
  });
});

describe("formatUsd", () => {
  it("renders a null as an em dash, never as zero", () => {
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd(undefined)).toBe("—");
    expect(formatUsd(Number.NaN)).toBe("—");
  });

  it("renders a measured zero as a real zero", () => {
    expect(formatUsd(0)).toBe("$0.00");
  });

  it("does not round a tiny amount away to nothing", () => {
    expect(formatUsd(0.0004)).toBe("<$0.01");
    expect(formatUsd(1.5)).toBe("$1.50");
  });
});

describe("formatCalls", () => {
  it("renders a null as an em dash", () => {
    expect(formatCalls(null)).toBe("—");
    expect(formatCalls(4)).toBe("4");
    expect(formatCalls(1234)).toBe("1,234");
  });
});

describe("coverageLabel", () => {
  it("names each coverage state in plain words", () => {
    expect(coverageLabel("complete")).toBe("Fully priced");
    expect(coverageLabel("partial")).toBe("Partially priced");
    expect(coverageLabel("unknown")).toBe("Pricing unknown");
  });
});

describe("sumWindows", () => {
  it("adds the token kinds and the cost", () => {
    const totals = sumWindows([window(), window()]);
    expect(totals.input).toBe(200);
    expect(totals.output).toBe(100);
    expect(totals.cacheRead).toBe(400);
    expect(totals.cacheWrite).toBe(20);
    expect(totals.total).toBe(720);
    expect(totals.cost).toBeCloseTo(2.5, 10);
    expect(totals.calls).toBe(8);
    expect(totals.coverage).toBe("complete");
  });

  it("reports unknown, not zero, when a window has no cost", () => {
    const totals = sumWindows([
      window(),
      window({
        cost: {
          amount: null,
          currency: "USD",
          basis: "runtime-estimated",
          coverage: "unknown",
          missingCostEntries: null,
          cacheUnmeasuredInputTokens: null,
        },
      }),
    ]);
    expect(totals.cost).toBeNull();
    expect(totals.coverage).toBe("unknown");
    // The token counts are still known.
    expect(totals.total).toBe(720);
  });

  it("reports partial coverage when some entries could not be priced", () => {
    const totals = sumWindows([
      window(),
      window({
        cost: {
          amount: 0.5,
          currency: "USD",
          basis: "runtime-estimated",
          coverage: "partial",
          missingCostEntries: 3,
          cacheUnmeasuredInputTokens: 0,
        },
      }),
    ]);
    expect(totals.coverage).toBe("partial");
    expect(totals.cost).toBeCloseTo(1.75, 10);
  });

  it("reports nothing at all when no window is present", () => {
    const totals = sumWindows([]);
    expect(totals.total).toBeNull();
    expect(totals.cost).toBeNull();
    expect(totals.coverage).toBe("unknown");
  });
});

describe("usageWindowView", () => {
  it("returns null when the host reported nothing", () => {
    expect(usageWindowView(null, "day")).toBeNull();
    expect(usageWindowView(undefined, "day")).toBeNull();
  });

  it("prepares the day window for display", () => {
    const view = usageWindowView(summary(), "day")!;
    expect(view.period).toBe("day");
    expect(view.totals.total).toBe(360);
    expect(view.totals.cost).toBeCloseTo(1.25, 10);
    expect(view.agentDatabases).toBe(1);
  });

  it("prepares the month window for display", () => {
    const view = usageWindowView(summary(), "month")!;
    expect(view.period).toBe("month");
    expect(view.totals.total).toBe(720);
    expect(view.startAt).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("fleetUsageView", () => {
  it("sums the hosts that reported and names the ones that did not", () => {
    const view = fleetUsageView([
      { id: "alpha", name: "Alpha", usage: summary() },
      { id: "bravo", name: "Bravo", usage: summary({ asOf: "2026-12-29T11:00:00.000Z" }) },
      { id: "delta", name: "Delta", usage: null },
    ]);
    expect(view.agentsTotal).toBe(3);
    expect(view.agentsReporting).toBe(2);
    expect(view.agentsMissing).toBe(1);
    expect(view.day.total).toBe(720);
    expect(view.day.cost).toBeCloseTo(2.5, 10);
    // A fleet figure summed from only some hosts is partial by construction.
    expect(view.day.coverage).toBe("partial");
    expect(view.month.coverage).toBe("partial");
  });

  it("reports nothing when nobody reported", () => {
    const view = fleetUsageView([
      { id: "delta", name: "Delta", usage: null },
      { id: "echo", name: "Echo", usage: undefined },
    ]);
    expect(view.agentsTotal).toBe(2);
    expect(view.agentsReporting).toBe(0);
    expect(view.agentsMissing).toBe(2);
    expect(view.day.total).toBeNull();
    expect(view.day.cost).toBeNull();
    expect(view.day.coverage).toBe("unknown");
    expect(view.asOf).toBeNull();
  });

  it("is as fresh as its stalest input", () => {
    const view = fleetUsageView([
      { id: "alpha", name: "Alpha", usage: summary({ asOf: "2026-12-29T12:00:00.000Z" }) },
      { id: "bravo", name: "Bravo", usage: summary({ asOf: "2026-12-29T09:00:00.000Z" }) },
    ]);
    expect(view.asOf).toBe("2026-12-29T09:00:00.000Z");
  });

  it("is complete when every host reported and priced fully", () => {
    const view = fleetUsageView([
      { id: "alpha", name: "Alpha", usage: summary() },
      { id: "bravo", name: "Bravo", usage: summary() },
    ]);
    expect(view.agentsMissing).toBe(0);
    expect(view.day.coverage).toBe("complete");
  });
});

describe("usageHeadline", () => {
  it("names the reporting hosts and today's estimate", () => {
    const fleet = fleetUsageView([
      { id: "alpha", name: "Alpha", usage: summary() },
      { id: "bravo", name: "Bravo", usage: summary() },
      { id: "charlie", name: "Charlie", usage: summary({ day: window({ cost: { amount: null, currency: "USD", basis: "runtime-estimated", coverage: "unknown", missingCostEntries: null, cacheUnmeasuredInputTokens: null } }) }) },
      { id: "delta", name: "Delta", usage: null },
    ]);
    const headline = usageHeadline(fleet);
    expect(headline.reporting).toBe(3);
    expect(headline.total).toBe(4);
    expect(headline.coverage).toBe("3/4 hosts reported");
    expect(headline.noReport).toBe(false);
    // One host could not price its usage, so the fleet estimate is
    // unknown: an em dash, never a zero.
    expect(headline.today).toBe("Today est. —");
  });

  it("shows the estimated subtotal when the hosts priced their usage", () => {
    const fleet = fleetUsageView([
      { id: "alpha", name: "Alpha", usage: summary() },
      { id: "bravo", name: "Bravo", usage: summary() },
    ]);
    const headline = usageHeadline(fleet);
    expect(headline.today).toBe("Today est. $2.50");
    expect(headline.coverage).toBe("2/2 hosts reported");
  });

  it("says No report when nobody reported at all", () => {
    const fleet = fleetUsageView([
      { id: "delta", name: "Delta", usage: null },
      { id: "echo", name: "Echo", usage: undefined },
    ]);
    const headline = usageHeadline(fleet);
    expect(headline.noReport).toBe(true);
    expect(headline.today).toBe("No report");
    expect(headline.coverage).toBe("0/2 hosts reported");
  });
});
