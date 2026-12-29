/**
 * Pure gate decision for the dashboard's Edge middleware.
 *
 * Kept free of Next and Node imports so it can be unit tested directly.
 *
 * The middleware does NOT verify the owner token: Edge middleware cannot see
 * runtime-injected server environment variables, and a secret must never be
 * baked into a bundle. It only checks whether an owner session cookie is
 * PRESENT. The authoritative signature and expiry check runs in the Node
 * runtime (route handlers and server components) against MC_OWNER_TOKEN.
 */

export type GateDecision =
  | { action: "allow" }
  | { action: "redirect"; location: string }
  | { action: "deny"; status: number; reason: string };

/** Paths that are reachable without a session. */
const PUBLIC_PATHS = new Set(["/login"]);

export function stripBasePath(pathname: string, basePath: string): string {
  const base = basePath.replace(/\/+$/, "");
  if (base && base !== "/" && pathname.startsWith(base)) {
    const rest = pathname.slice(base.length);
    return rest.length > 0 ? rest : "/";
  }
  return pathname;
}

export function isApiPath(relativePath: string): boolean {
  return relativePath === "/api" || relativePath.startsWith("/api/");
}

export function decideOwnerGate(opts: {
  pathname: string;
  basePath: string;
  hasSessionCookie: boolean;
}): GateDecision {
  const base = opts.basePath.replace(/\/+$/, "") || "";
  const relative = stripBasePath(opts.pathname, base);

  if (PUBLIC_PATHS.has(relative)) return { action: "allow" };
  if (relative.startsWith("/_next/")) return { action: "allow" };
  if (relative === "/favicon.ico") return { action: "allow" };

  if (opts.hasSessionCookie) return { action: "allow" };

  if (isApiPath(relative)) {
    return {
      action: "deny",
      status: 401,
      reason: "owner_session_required",
    };
  }

  return { action: "redirect", location: (base || "") + "/login" };
}
