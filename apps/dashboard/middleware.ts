/**
 * Owner gate for every dashboard path.
 *
 * Before this change the dashboard served agent telemetry to anyone who
 * could reach it: the pages fetched data server-side and the API proxy
 * forwarded any method on any path under /v1/agents.
 *
 * The middleware now rejects requests that carry no owner session cookie:
 *
 *   - page requests are redirected to the login form,
 *   - API and SSE requests get a 401 and never touch the upstream.
 *
 * It deliberately does NOT read the owner token. Edge middleware cannot see
 * runtime-injected server environment variables, and baking a secret into a
 * bundle is exactly what we are avoiding. The cookie PRESENCE check is the
 * cheap gate here; the signature and expiry check is authoritative in the
 * Node runtime (route handlers and server components).
 */

import { NextResponse, type NextRequest } from "next/server";
import { OWNER_SESSION_COOKIE } from "./src/lib/owner-auth";
import { decideOwnerGate } from "./src/lib/owner-gate";

const BASE_PATH =
  (process.env.MC_DASHBOARD_BASE_PATH || "/agents").replace(/\/+$/, "") || "";

export async function middleware(req: NextRequest) {
  const hasSessionCookie = Boolean(
    req.cookies?.get?.(OWNER_SESSION_COOKIE)?.value
  );

  const decision = decideOwnerGate({
    pathname: req.nextUrl?.pathname ?? "/",
    basePath: BASE_PATH,
    hasSessionCookie,
  });

  if (decision.action === "allow") return NextResponse.next();

  if (decision.action === "deny") {
    return NextResponse.json(
      {
        error: "unauthorized",
        message: "Owner authentication required.",
      },
      { status: decision.status, headers: { "cache-control": "no-store" } }
    );
  }

  const url = req.nextUrl.clone();
  url.pathname = decision.location;
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
