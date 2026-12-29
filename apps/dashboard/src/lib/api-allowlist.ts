/**
 * Exact allowlist for the dashboard's server-side API proxy.
 *
 * The proxy used to be a transparent pass-through: any method, any path under
 * /v1/agents. That exposed the admin key-management routes (POST and DELETE
 * on /v1/agents/admin/keys) plus agent registration and ingest to anyone who
 * could reach the dashboard.
 *
 * The proxy is now GET-only and matches an EXACT list of read paths. Nothing
 * is derived from raw input: a request either matches one of the shapes
 * below or it is rejected. In particular:
 *
 *   - no mutation verbs (the route module exports no other method),
 *   - no admin / register / ingest paths,
 *   - no traversal: a segment must be a plain identifier, never a dot, a
 *     double dot, anything containing a separator or a percent sign.
 *
 * The resolved path is always rebuilt from scratch, so the upstream URL can
 * never escape the /v1/agents prefix.
 */

export type PathResolution =
  | { ok: true; path: string }
  | { ok: false; reason: string };

/** Single segments that are API namespaces, never agent ids. */
const RESERVED_SEGMENTS = new Set([
  "admin",
  "events",
  "register",
  "health",
  "heartbeat",
]);

/** Agent ids and path segments: plain identifiers only. */
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Query parameters the proxy is willing to forward. */
const ALLOWED_QUERY_PARAMS = new Set(["limit"]);

/**
 * Resolve a proxy request path to an allowlisted upstream path.
 *
 * The segments are the DECODED path segments (Next.js decodes route params).
 * Rejecting percent signs and separators means slash-encoded and
 * double-encoded traversal attempts fail here rather than downstream.
 */
export function resolveUpstreamPath(
  segments: string[] | undefined
): PathResolution {
  const raw = segments ?? [];
  if (raw.length > 2) return { ok: false, reason: "too_deep" };

  for (const segment of raw) {
    if (typeof segment !== "string" || segment.length === 0) {
      return { ok: false, reason: "empty_segment" };
    }
    if (segment === "." || segment === "..") {
      return { ok: false, reason: "traversal_segment" };
    }
    if (segment.includes("%")) {
      return { ok: false, reason: "encoded_segment" };
    }
    if (segment.includes("/") || segment.includes("\\")) {
      return { ok: false, reason: "separator_in_segment" };
    }
    if (!SEGMENT_PATTERN.test(segment)) {
      return { ok: false, reason: "segment_charset" };
    }
  }

  if (raw.length === 0) return { ok: true, path: "/v1/agents" };

  if (raw.length === 1) {
    const only = raw[0] as string;
    if (only === "snapshots") return { ok: true, path: "/v1/agents/snapshots" };
    if (RESERVED_SEGMENTS.has(only)) {
      return { ok: false, reason: "reserved_segment" };
    }
    return { ok: true, path: "/v1/agents/" + only };
  }

  const first = raw[0] as string;
  const second = raw[1] as string;
  if (first === "events") {
    if (second === "recent") {
      return { ok: true, path: "/v1/agents/events/recent" };
    }
    if (second === "stream") {
      return { ok: true, path: "/v1/agents/events/stream" };
    }
    return { ok: false, reason: "not_allowlisted" };
  }
  if (first === "snapshots") return { ok: false, reason: "not_allowlisted" };
  if (RESERVED_SEGMENTS.has(first)) {
    return { ok: false, reason: "reserved_segment" };
  }
  if (second === "snapshots") {
    return { ok: true, path: "/v1/agents/" + first + "/snapshots" };
  }
  return { ok: false, reason: "not_allowlisted" };
}

/**
 * Build the upstream URL from an allowlisted path.
 *
 * The pathname is ASSIGNED (not concatenated), so the URL parser normalises
 * it and no caller-supplied string can walk out of the API prefix.
 */
export function buildUpstreamUrl(
  base: string,
  allowlistedPath: string,
  searchParams?: URLSearchParams
): URL {
  const url = new URL(base);
  url.pathname = allowlistedPath;
  url.search = "";
  if (searchParams) {
    for (const [name, value] of searchParams.entries()) {
      if (!ALLOWED_QUERY_PARAMS.has(name)) continue;
      if (!/^\d{1,4}$/.test(value)) continue;
      url.searchParams.set(name, value);
    }
  }
  return url;
}

/** Normalise the API base URL so it never carries the API prefix twice. */
export function normaliseApiBase(raw: string | undefined): string {
  const base = (raw ?? "").trim() || "http://127.0.0.1:8788";
  const url = new URL(base);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash || !["", "/", "/v1/agents", "/v1/agents/"].includes(url.pathname)) {
    throw new Error("dashboard API must be the private loopback endpoint");
  }
  return url.origin;
}
