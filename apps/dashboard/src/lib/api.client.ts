/**
 * Client-side API helpers — used by client components for the Keys page
 * (mint/revoke). Safe to import from `"use client"` modules.
 *
 * IMPORTANT — no credential ever lives in the browser.
 *
 * The previous version read `NEXT_PUBLIC_MC_ADMIN_KEY` and sent the admin
 * key from the browser to the API. `NEXT_PUBLIC_*` values are inlined into
 * the public JS bundle, so the admin key was downloadable by anyone who
 * loaded the dashboard. It is gone: the browser now talks to a same-origin
 * Next.js route handler, which attaches the server-only `MC_ADMIN_KEY` on
 * the way to the API. The browser never sees a key.
 */

import type { Event, SseMessage } from "@openclaw-mc/shared";

/**
 * Same-origin prefix of the server-side API proxy, e.g.
 * `/agents/api/v1/agents`. Inlined at build time by Next.js.
 */
function apiProxy(): string {
  const prefix =
    process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents";
  return prefix.replace(/\/+$/, "");
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${apiProxy()}${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      "content-type": "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API ${path} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export async function mintKey(agentId: string, label?: string): Promise<{
  id: string;
  agentId: string;
  apiKey: string;
  keyPrefix: string;
  label: string | null;
  createdAt: string;
}> {
  return call(`/admin/keys`, {
    method: "POST",
    body: JSON.stringify({ agentId, label }),
  });
}

export async function revokeKey(id: string): Promise<void> {
  const res = await fetch(`${apiProxy()}/admin/keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    cache: "no-store",
  });
  if (!res.ok && res.status !== 204) {
    throw new Error(`API DELETE key returned ${res.status}`);
  }
}

/** Build the SSE URL the browser EventSource will subscribe to. */
export function liveStreamUrl(): string {
  return `${apiProxy()}/events/stream`;
}

export type { Event, SseMessage };