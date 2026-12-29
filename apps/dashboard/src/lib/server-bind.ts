/**
 * Bind address policy for the dashboard.
 *
 * The dashboard (and the API) are loopback-only services. A wildcard bind
 * would expose the owner session and the agent telemetry on every
 * interface, so the wildcard address is refused even when it is explicitly
 * configured: a misconfiguration degrades to loopback rather than exposing
 * the service.
 */

export const LOOPBACK_HOST = "127.0.0.1";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "::1", "[::1]"]);

function isLoopbackAddress(host: string): boolean {
  if (LOOPBACK_HOSTNAMES.has(host)) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Resolve the address the dashboard should bind to.
 *
 * Only loopback addresses are honoured. Anything else (including 0.0.0.0 and
 * ::) falls back to 127.0.0.1.
 */
export function dashboardBindHost(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >
): string {
  const raw = (env.MC_DASHBOARD_HOST ?? "").trim();
  if (!raw) return LOOPBACK_HOST;
  if (!isLoopbackAddress(raw)) return LOOPBACK_HOST;
  return raw;
}
