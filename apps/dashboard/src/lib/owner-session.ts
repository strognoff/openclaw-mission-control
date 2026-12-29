/**
 * Server-side glue for the owner session.
 *
 * The session is verified in the Node runtime (route handlers and server
 * components), where the runtime-injected MC_OWNER_TOKEN is available. The
 * Edge middleware only performs a cheap cookie-PRESENCE check; the
 * authoritative signature/expiry check always happens here.
 */

import "server-only";
import { cookies } from "next/headers";
import {
  OWNER_SESSION_COOKIE,
  readOwnerToken,
  verifyOwnerSession,
} from "./owner-auth";

/** The public base path the dashboard is served under. */
export function dashboardBasePath(): string {
  const raw = (process.env.MC_DASHBOARD_BASE_PATH || "/agents").trim();
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : "/agents";
}

/** True when a valid, unexpired owner session is present. */
export async function readOwnerSession(): Promise<boolean> {
  const ownerToken = readOwnerToken(process.env);
  if (!ownerToken) return false;
  const jar = await cookies();
  const value = jar.get(OWNER_SESSION_COOKIE)?.value ?? null;
  return verifyOwnerSession({ cookieValue: value, ownerToken });
}

export class OwnerAuthRequired extends Error {
  constructor() {
    super("Owner authentication required");
    this.name = "OwnerAuthRequired";
  }
}

/**
 * Gate for every server-side data path.
 *
 * Throws before any upstream call is made, so no agent data can be fetched
 * or rendered for an unauthenticated request.
 */
export async function requireOwnerSession(): Promise<void> {
  if (!(await readOwnerSession())) {
    throw new OwnerAuthRequired();
  }
}
