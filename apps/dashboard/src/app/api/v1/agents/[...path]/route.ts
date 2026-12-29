/**
 * Server-side API proxy.
 *
 * The browser used to hold the admin key and call the API directly. That
 * put a live credential in a public JS bundle. This route handler is the
 * replacement: the browser calls same-origin, the server attaches the
 * server-only `MC_ADMIN_KEY`, and the key never crosses the wire to the
 * client.
 *
 * It is a thin, allowlisted pass-through — only the paths under
 * `/v1/agents` are reachable, and the upstream is the operator-configured
 * `MC_API_URL` (a loopback address in production).
 */

import "server-only";
import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: { path: string[] };
}

function upstreamBase(): string {
  const base = process.env.MC_API_URL || "http://127.0.0.1:8787/v1/agents";
  return base.replace(/\/+$/, "");
}

function adminKey(): string | null {
  const key = process.env.MC_ADMIN_KEY || "";
  return key.length > 0 ? key : null;
}

async function handler(req: NextRequest, ctx: RouteContext) {
  const key = adminKey();
  if (!key) {
    return new Response(
      JSON.stringify({ error: "server_misconfigured", message: "MC_ADMIN_KEY is not set." }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  }

  const segments = (ctx.params?.path ?? []).map(encodeURIComponent);
  const target = new URL(`${upstreamBase()}/${segments.join("/")}`);
  req.nextUrl.searchParams.forEach((value, name) => {
    target.searchParams.append(name, value);
  });

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(target, {
    method: req.method,
    headers: {
      authorization: `Bearer ${key}`,
      accept: req.headers.get("accept") ?? "application/json",
      ...(hasBody ? { "content-type": "application/json" } : {}),
    },
    body: hasBody ? await req.text() : undefined,
    cache: "no-store",
  });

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
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;