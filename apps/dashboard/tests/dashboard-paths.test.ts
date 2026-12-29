/**
 * Regression tests for the canonical dashboard redirect target.
 *
 * The live bug: the login/logout server actions prefixed the base path
 * themselves, so Next.js applied it a second time and the browser ended on
 * "/agents/agents" (404). Next's addPathPrefix() is not idempotent, so the
 * redirect target must stay basePath-relative.
 */

import { describe, expect, it } from "vitest";
import {
  dashboardRoute,
  normalizeDashboardBasePath,
} from "@/lib/dashboard-paths";

describe("normalizeDashboardBasePath", () => {
  it("strips trailing slashes and falls back to /agents", () => {
    expect(normalizeDashboardBasePath("/agents/")).toBe("/agents");
    expect(normalizeDashboardBasePath("/agents")).toBe("/agents");
    expect(normalizeDashboardBasePath("  /agents  ")).toBe("/agents");
    expect(normalizeDashboardBasePath("")).toBe("/agents");
    expect(normalizeDashboardBasePath(undefined)).toBe("/agents");
  });
});

describe("dashboardRoute", () => {
  it("keeps basePath-relative app routes untouched", () => {
    expect(dashboardRoute("/", "/agents")).toBe("/");
    expect(dashboardRoute("/login", "/agents")).toBe("/login");
    expect(dashboardRoute("/login?error=invalid", "/agents")).toBe(
      "/login?error=invalid"
    );
    expect(dashboardRoute("/login?error=not_configured", "/agents")).toBe(
      "/login?error=not_configured"
    );
  });

  it("strips a base path that was already applied", () => {
    expect(dashboardRoute("/agents", "/agents")).toBe("/");
    expect(dashboardRoute("/agents/", "/agents")).toBe("/");
    expect(dashboardRoute("/agents/login", "/agents")).toBe("/login");
    expect(dashboardRoute("/agents/login?error=invalid", "/agents")).toBe(
      "/login?error=invalid"
    );
  });

  it("never produces a doubled base path", () => {
    const routes = [
      "/",
      "/login",
      "/login?error=invalid",
      "/agents",
      "/agents/",
      "/agents/login",
      "/agents/login?error=invalid",
    ];
    for (const route of routes) {
      const result = dashboardRoute(route, "/agents");
      expect(result.startsWith("/agents/agents")).toBe(false);
      expect(result.match(/\/agents/g)?.length ?? 0).toBeLessThanOrEqual(1);
    }
  });

  it("leaves absolute URLs untouched", () => {
    expect(dashboardRoute("https://example.com/x", "/agents")).toBe(
      "https://example.com/x"
    );
  });
});

import { dashboardActionRedirect } from "../src/lib/dashboard-paths";

it("preserves exactly one base path for native form and client navigation", () => {
  expect(dashboardActionRedirect("/", "/agents", true)).toBe("/");
  expect(dashboardActionRedirect("/", "/agents", false)).toBe("/agents/");
  expect(dashboardActionRedirect("/login?error=invalid", "/agents", false)).toBe("/agents/login?error=invalid");
  expect(dashboardActionRedirect("/agents/login", "/agents", true)).toBe("/login");
});
