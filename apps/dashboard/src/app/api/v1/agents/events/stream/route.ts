/**
 * Server-side SSE proxy.
 *
 * A browser EventSource cannot set an Authorization header, and the old
 * workaround — `?token=<adminKey>` — leaked the admin key into the URL
 * (browser history, nginx access logs, referrers).
 *
 * The browser now opens a same-origin stream; this handler attaches the
 * server-only key and pipes the upstream body through untouched.
 */

import "server-only";

export const dynamic = "force-dynamic";

export async function GET() {
  const key = process.env.MC_ADMIN_KEY || "";
  if (!key) {
    return new Response("MC_ADMIN_KEY is not set", { status: 503 });
  }

  const base = (process.env.MC_API_URL || "http://127.0.0.1:8787/v1/agents").replace(/\/+$/, "");

  let upstream: Response;
  try {
    upstream = await fetch(`${base}/events/stream`, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: "text/event-stream",
      },
      cache: "no-store",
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