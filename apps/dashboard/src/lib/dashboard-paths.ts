/**
 * Canonical dashboard paths.
 *
 * Next.js applies the configured `basePath` to `redirect()` exactly once:
 *
 *   - a server action redirect is forwarded internally to
 *     `${origin}${basePath}${path}` (Next's action handler), and
 *   - the client router prepends the base path to the action redirect header
 *     (`addBasePath` in the server-action reducer).
 *
 * `addPathPrefix()` in Next 14 is NOT idempotent: a target that already
 * contains the base path gets prefixed a second time. Under
 * `basePath: "/agents"` a `redirect("/agents/")` therefore lands on
 * "/agents/agents/" and 404s, because `/agents/<id>` is the agent detail
 * route.
 *
 * Rule enforced here: every `redirect()` target is a basePath-RELATIVE app
 * route ("/", "/login", "/login?error=invalid"). `dashboardRoute()` also
 * strips an accidental base-path prefix, so a target can never be doubled.
 */

const DEFAULT_DASHBOARD_BASE_PATH = "/agents";

/** The base path the dashboard is served under, without a trailing slash. */
export function normalizeDashboardBasePath(raw?: string | null): string {
  const value = (raw ?? "").trim().replace(/\/+$/, "");
  return value.length > 0 ? value : DEFAULT_DASHBOARD_BASE_PATH;
}

/**
 * Canonical redirect target for Next's `redirect()`.
 *
 * `route` is the app route relative to the base path. Absolute URLs are
 * returned untouched. If the route already carries the base path (a common
 * mistake) the prefix is removed so Next applies the base path exactly once.
 */
export function dashboardRoute(
  route: string,
  basePath?: string | null
): string {
  if (!route.startsWith("/")) return route; // absolute URL: leave untouched
  const base = normalizeDashboardBasePath(basePath);
  const cut = route.search(/[?#]/);
  const pathname = cut === -1 ? route : route.slice(0, cut);
  const suffix = cut === -1 ? "" : route.slice(cut);
  if (pathname === base) return "/" + suffix;
  if (pathname.startsWith(base + "/")) {
    return pathname.slice(base.length) + suffix;
  }
  return route;
}

/** Fetch actions use app-relative routes; native HTML form redirects need the public path. */
export function dashboardActionRedirect(route: string, basePath: string, isFetchAction: boolean): string {
  const relative = dashboardRoute(route, basePath);
  if (!relative.startsWith("/") || relative.startsWith("//")) throw new Error("Expected local dashboard route");
  return isFetchAction ? relative : normalizeDashboardBasePath(basePath) + relative;
}
