/**
 * Server-side API client.
 *
 * The dashboard fetches data on the server (Next 14 App Router server
 * components). The upstream admin key is header-only, server-side, no
 * cookies: it never reaches the browser.
 *
 * Every call is owner gated. The session check runs BEFORE the upstream
 * request, so no agent data is fetched for an unauthenticated caller.
 *
 * For the live SSE feed we use a separate client (the URL builder lives here
 * for sharing). EventSource does not run on the server.
 */

import "server-only";
import type { Agent, Event, Run, SnapshotRecord } from "@openclaw-mc/shared";
import { normaliseApiBase } from "./api-allowlist";
import { requireOwnerSession } from "./owner-session";

export interface ApiConfig {
  url: string;
  adminKey: string;
}

/**
 * API base URL, always ending in /v1/agents.
 *
 * MC_API_URL is accepted with or without the /v1/agents suffix — the old
 * code concatenated the prefix twice when the env value already carried it,
 * which silently produced 404s for the agent list and the agent detail.
 */
export function getApiConfig(): ApiConfig {
  const url = (normaliseApiBase(process.env.MC_API_URL) + "/v1/agents").replace(
    /\/+$/,
    ""
  );
  const adminKey = process.env.MC_ADMIN_KEY || "";
  if (!adminKey) {
    throw new Error("MC_ADMIN_KEY is not set");
  }
  return { url, adminKey };
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  await requireOwnerSession();
  const { url, adminKey } = getApiConfig();
  const res = await fetch(url + path, {
    ...init,
    cache: "no-store",
    headers: {
      ...init.headers,
      authorization: "Bearer " + adminKey,
      "content-type": "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      "API " + path + " returned " + res.status + ": " + text.slice(0, 200)
    );
  }
  return (await res.json()) as T;
}

export async function listAgents(): Promise<Agent[]> {
  const r = await call<{ agents: Agent[] }>("/");
  return r.agents;
}

export async function getAgent(id: string): Promise<{
  agent: Agent;
  events: Event[];
  runs: Run[];
} | null> {
  try {
    return await call("/" + encodeURIComponent(id));
  } catch (err) {
    if ((err as Error).message.includes("404")) return null;
    throw err;
  }
}

export async function listRecentEvents(
  limit = 30
): Promise<{ events: Event[] }> {
  return call("/events/recent?limit=" + limit);
}

/**
 * Latest collector snapshots, newest first.
 *
 * The collector replaces the picture wholesale on every poll, so the
 * newest snapshot per agent is the current state; older rows are only
 * useful as a time series.
 */
export async function listSnapshots(limit = 50): Promise<SnapshotRecord[]> {
  const r = await call<{ snapshots: SnapshotRecord[] }>("/snapshots?limit=" + limit);
  return r.snapshots;
}

/** Time series for one agent, oldest first. */
export async function listAgentSnapshots(
  agentId: string,
  limit = 60
): Promise<SnapshotRecord[]> {
  const r = await call<{ snapshots: SnapshotRecord[] }>(
    "/" + encodeURIComponent(agentId) + "/snapshots?limit=" + limit
  );
  return r.snapshots;
}

/**
 * Build the SSE URL the browser EventSource will subscribe to.
 *
 * The browser cannot set an Authorization header on an EventSource, and
 * putting the admin key in the query string leaked it into browser history
 * and server access logs. The stream now goes through the same-origin
 * Next.js proxy, which attaches the server-only key server-side and
 * requires the owner session cookie.
 *
 * NEXT_PUBLIC_MC_API_PROXY is inlined at build time; it is a path, not a
 * credential.
 */
export function liveStreamUrl(): string {
  const prefix =
    process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents";
  return prefix.replace(/\/+$/, "") + "/events/stream";
}
