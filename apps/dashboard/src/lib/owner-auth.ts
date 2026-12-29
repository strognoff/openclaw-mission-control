/**
 * Owner authentication for the Mission Control dashboard.
 *
 * SECURITY MODEL (dashboard-only credential):
 *
 *   - The dashboard has its OWN credential, MC_OWNER_TOKEN. It is NOT the
 *     API's MC_ADMIN_KEY. The admin key stays masked: it is only ever
 *     attached server-side by the API proxy and never reaches the browser.
 *   - MC_OWNER_TOKEN is injected at runtime by the protected service
 *     (systemd EnvironmentFile, root-owned 0640). It is never committed and
 *     never exposed as a NEXT_PUBLIC_* value.
 *   - The browser proves ownership once by presenting the owner token to the
 *     login form. The server exchanges it for a signed, short-lived session
 *     cookie. The raw token is never stored in a cookie.
 *
 * This module is dependency-free and Edge-safe: it uses the Web Crypto API
 * (globalThis.crypto.subtle), so the same code runs in the Node server
 * runtime, in route handlers and in middleware.
 */

export const OWNER_SESSION_COOKIE = "mc_owner_session";
export const OWNER_SESSION_VERSION = "v1";
export const OWNER_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8h

const textEncoder = new TextEncoder();

/** Constant-time string compare. Length differences short-circuit. */
export function safeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Read the dashboard owner token from an env bag. Null when unset/blank. */
export function readOwnerToken(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): string | null {
  const raw = env.MC_OWNER_TOKEN;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** True when owner auth can be evaluated at all. */
export function ownerAuthConfigured(
  env: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): boolean {
  return readOwnerToken(env) !== null;
}

function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacKey(ownerToken: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(ownerToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

async function sign(ownerToken: string, payload: string): Promise<string> {
  const key = await hmacKey(ownerToken);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payload));
  return base64UrlEncode(sig);
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/**
 * Create a signed session value: v1.<expiryMs>.<nonce>.<hmac>.
 * The signature covers the version, the expiry and the nonce, so neither the
 * expiry nor the nonce can be edited by the client.
 */
export async function createOwnerSession(opts: {
  ownerToken: string;
  ttlMs?: number;
  now?: number;
}): Promise<string> {
  const { ownerToken, ttlMs = OWNER_SESSION_TTL_MS, now = Date.now() } = opts;
  if (!ownerToken) throw new Error("ownerToken is required");
  const expiry = now + ttlMs;
  const payload = OWNER_SESSION_VERSION + "." + expiry + "." + randomNonce();
  const sig = await sign(ownerToken, payload);
  return payload + "." + sig;
}

/**
 * Verify a session value against the owner token.
 *
 * Returns false for: missing/garbage values, wrong version, expired values,
 * tampered payloads and values signed with a different token.
 */
export async function verifyOwnerSession(opts: {
  cookieValue: string | null | undefined;
  ownerToken: string;
  now?: number;
}): Promise<boolean> {
  const { cookieValue, ownerToken } = opts;
  const now = opts.now ?? Date.now();
  if (!cookieValue || !ownerToken) return false;
  const parts = cookieValue.split(".");
  if (parts.length !== 4) return false;
  const version = parts[0] as string;
  const expiryRaw = parts[1] as string;
  const nonce = parts[2] as string;
  const sig = parts[3] as string;
  if (version !== OWNER_SESSION_VERSION) return false;
  if (!nonce || !sig) return false;
  const expiry = Number(expiryRaw);
  if (!Number.isFinite(expiry)) return false;
  if (expiry <= now) return false;
  let expected: string;
  try {
    expected = await sign(ownerToken, version + "." + expiryRaw + "." + nonce);
  } catch {
    return false;
  }
  return safeEqual(expected, sig);
}

/** Pull one cookie value out of a raw Cookie header. */
export function extractOwnerSessionFromCookieHeader(
  cookieHeader: string | null | undefined
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== OWNER_SESSION_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export interface OwnerCookieOptions {
  httpOnly: true;
  sameSite: "strict";
  secure: boolean;
  path: string;
  maxAge: number;
}

/**
 * Cookie flags for the owner session.
 *
 * "secure" defaults to on in production. It can be forced on for a local
 * verification run behind TLS, and forced off only for plain-HTTP local dev.
 */
export function ownerCookieOptions(opts: {
  basePath: string;
  secure?: boolean;
  maxAgeMs?: number;
  env?: Record<string, string | undefined>;
}): OwnerCookieOptions {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const explicit = env.MC_OWNER_COOKIE_SECURE;
  const secure =
    typeof explicit === "string"
      ? explicit === "1" || explicit.toLowerCase() === "true"
      : opts.secure ?? env.NODE_ENV === "production";
  const base = opts.basePath.endsWith("/")
    ? opts.basePath.slice(0, -1)
    : opts.basePath;
  return {
    httpOnly: true,
    sameSite: "strict",
    secure,
    path: base || "/",
    maxAge: Math.floor((opts.maxAgeMs ?? OWNER_SESSION_TTL_MS) / 1000),
  };
}
