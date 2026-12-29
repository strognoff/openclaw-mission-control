/**
 * Server-side API proxy — GET only, exact allowlist, owner authenticated.
 *
 * The browser used to hold the admin key and call the API directly. That put
 * a live credential in a public JS bundle. This route handler is the
 * replacement: the browser calls same-origin, the server attaches the
 * server-only MC_ADMIN_KEY, and the key never crosses the wire to the client.
 *
 * Three rules, all enforced here:
 *
 *   1. OWNER AUTH — the caller must hold a valid owner session. Without it
 *      the request is rejected before any upstream call is made.
 *   2. GET ONLY — the module exports no other verb, so mutations are
 *      answered with 405 by the router itself.
 *   3. EXACT ALLOWLIST — the path must resolve to one of the read-only
 *      shapes in api-allowlist. The admin key-management routes, the
 *      registration route and the ingest routes are not on the list, and
 *      traversal attempts are rejected before the URL is built.
 */

import "server-only";
import type { NextRequest } from "next/server";
import {
  buildUpstreamUrl,
  normaliseApiBase,
  resolveUpstreamPath,
} from "@/lib/api-allowlist";
import {
  OWNER_SESSION_COOKIE,
  readOwnerToken,
  verifyOwnerSession,
} from "@/lib/owner-auth";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: { path?: string[] } | Promise<{ path?: string[] }>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

/** API origin, without the /v1/agents suffix (the path is assigned later). */
function upstreamBase(): string {
  return normaliseApiBase(process.env.MC_API_URL);
}

function adminKey(): string | null {
  const key = process.env.MC_ADMIN_KEY || "";
  return key.length > 0 ? key : null;
}

async function handler(req: NextRequest, ctx: RouteContext) {
  if (req.method !== "GET") {
    return json(405, { error: "method_not_allowed" });
  }

  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) {
    return json(503, {
      error: "owner_auth_not_configured",
      message: "MC_OWNER_TOKEN is not set on the dashboard service.",
    });
  }

  const session = req.cookies?.get?.(OWNER_SESSION_COOKIE)?.value ?? null;
  const authenticated = await verifyOwnerSession({
    cookieValue: session,
    ownerToken,
  });
  if (!authenticated) {
    return json(401, {
      error: "unauthorized",
      message: "Owner authentication required.",
    });
  }

  const key = adminKey();
  if (!key) {
    return json(503, {
      error: "server_misconfigured",
      message: "MC_ADMIN_KEY is not set.",
    });
  }

  const params = await ctx.params;
  const resolved = resolveUpstreamPath(params?.path ?? []);
  if (!resolved.ok) {
    return json(400, {
      error: "path_not_allowed",
      reason: resolved.reason,
    });
  }

  const target = buildUpstreamUrl(
    upstreamBase(),
    resolved.path,
    req.nextUrl?.searchParams
  );

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers: {
        authorization: "Bearer " + key,
        accept: req.headers.get("accept") ?? "application/json",
      },
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    return json(502, { error: "upstream_unavailable" });
  }

  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  headers.set("cache-control", "no-store");

  return new Response(upstream.body, {
    status: upstream.status,
    headers,
  });
}

export const GET = handler;
