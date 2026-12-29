"use client";

/**
 * Browser-side API path helper.
 *
 * The browser never holds the admin key: it calls the same-origin Next
 * proxy, which attaches the server-only key. The proxy path is inlined at
 * build time (NEXT_PUBLIC_MC_API_PROXY) and defaults to the base-path
 * aware route the production dashboard serves.
 */

export function apiProxyPrefix(): string {
  return (
    process.env.NEXT_PUBLIC_MC_API_PROXY || "/agents/api/v1/agents"
  ).replace(/\/+$/, "");
}
