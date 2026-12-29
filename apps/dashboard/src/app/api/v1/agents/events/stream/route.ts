/**
 * Server-side SSE proxy — owner authenticated.
 *
 * A browser EventSource cannot set an Authorization header, and the old
 * workaround (a token query parameter) leaked the admin key into the URL
 * (browser history, nginx access logs, referrers).
 *
 * The browser opens a same-origin stream; this handler attaches the
 * server-only admin key and pipes the upstream body through untouched.
 *
 * The stream is owner authenticated: an EventSource carries the same-origin
 * session cookie as any other request, so an unauthenticated caller gets a
 * 401 and no upstream connection is ever opened.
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

export async function GET(req: NextRequest) {
  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) {
    return new Response("owner auth not configured", {
      status: 503,
      headers: { "cache-control": "no-store" },
    });
  }

  const session = req.cookies?.get?.(OWNER_SESSION_COOKIE)?.value ?? null;
  const authenticated = await verifyOwnerSession({
    cookieValue: session,
    ownerToken,
  });
  if (!authenticated) {
    return new Response(
      JSON.stringify({
        error: "unauthorized",
        message: "Owner authentication required.",
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      }
    );
  }

  const key = process.env.MC_ADMIN_KEY || "";
  if (!key) {
    return new Response("MC_ADMIN_KEY is not set", { status: 503 });
  }

  const resolved = resolveUpstreamPath(["events", "stream"]);
  if (!resolved.ok) {
    return new Response("path not allowed", { status: 400 });
  }

  const target = buildUpstreamUrl(
    normaliseApiBase(process.env.MC_API_URL),
    resolved.path
  );

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      headers: {
        authorization: "Bearer " + key,
        accept: "text/event-stream",
      },
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    return new Response("upstream unavailable", { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    return new Response("upstream unavailable", { status: 502 });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
