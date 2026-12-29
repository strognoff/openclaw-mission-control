/**
 * Dashboard security tests.
 *
 * Four groups, matching the four failure modes that mattered:
 *
 *   1. unauthorized dashboard  - no owner session, no data, no upstream call
 *   2. proxy GET / SSE         - the allowed read paths still work
 *   3. mutation / encoded path bypass - no mutation verbs, no traversal
 *   4. public port             - the service is loopback only
 *
 * All credentials here are test fixtures. No real secret is used or read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUpstreamUrl,
  normaliseApiBase,
  resolveUpstreamPath,
} from "@/lib/api-allowlist";
import {
  OWNER_SESSION_COOKIE,
  createOwnerSession,
  verifyOwnerSession,
} from "@/lib/owner-auth";
import { decideOwnerGate } from "@/lib/owner-gate";
import { dashboardBindHost } from "@/lib/server-bind";
import * as proxyRoute from "@/app/api/v1/agents/[...path]/route";
import * as sseRoute from "@/app/api/v1/agents/events/stream/route";

const OWNER_TOKEN = "test-owner-token-fixture-0123456789";
const ADMIN_KEY = "test-admin-key-fixture-0123456789";
const API_BASE = "http://127.0.0.1:8794";

type FakeRequest = {
  method: string;
  nextUrl: { pathname: string; searchParams: URLSearchParams };
  headers: { get: (name: string) => string | null };
  cookies: { get: (name: string) => { name: string; value: string } | undefined };
};

function fakeRequest(opts: {
  method?: string;
  url?: string;
  session?: string | null;
  headers?: Record<string, string>;
}): FakeRequest {
  const url = new URL(
    opts.url ?? "http://127.0.0.1:8791/agents/api/v1/agents/events/recent"
  );
  const headers = new Headers(opts.headers ?? {});
  const session = opts.session ?? null;
  if (session) {
    headers.set("cookie", OWNER_SESSION_COOKIE + "=" + session);
  }
  return {
    method: opts.method ?? "GET",
    nextUrl: { pathname: url.pathname, searchParams: url.searchParams },
    headers: { get: (name: string) => headers.get(name) },
    cookies: {
      get: (name: string) =>
        name === OWNER_SESSION_COOKIE && session
          ? { name, value: session }
          : undefined,
    },
  };
}

async function validSession(): Promise<string> {
  return createOwnerSession({ ownerToken: OWNER_TOKEN });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  process.env.MC_OWNER_TOKEN = OWNER_TOKEN;
  process.env.MC_ADMIN_KEY = ADMIN_KEY;
  process.env.MC_API_URL = API_BASE;
  fetchMock = vi.fn(async () => {
    return new Response(JSON.stringify({ agents: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MC_OWNER_TOKEN;
  delete process.env.MC_ADMIN_KEY;
  delete process.env.MC_API_URL;
});

describe("1. unauthorized dashboard", () => {
  it("rejects missing, garbage, expired and tampered sessions", async () => {
    expect(
      await verifyOwnerSession({ cookieValue: null, ownerToken: OWNER_TOKEN })
    ).toBe(false);
    expect(
      await verifyOwnerSession({ cookieValue: "", ownerToken: OWNER_TOKEN })
    ).toBe(false);
    expect(
      await verifyOwnerSession({
        cookieValue: "not-a-session",
        ownerToken: OWNER_TOKEN,
      })
    ).toBe(false);
    expect(
      await verifyOwnerSession({ cookieValue: "v1.9999999999999.n.sig", ownerToken: OWNER_TOKEN })
    ).toBe(false);

    const expired = await createOwnerSession({
      ownerToken: OWNER_TOKEN,
      ttlMs: 1000,
      now: Date.now() - 60_000,
    });
    expect(
      await verifyOwnerSession({ cookieValue: expired, ownerToken: OWNER_TOKEN })
    ).toBe(false);

    const good = await validSession();
    const tampered = good.replace(/v1\.(\d+)\./, "v1.99999999999999.");
    expect(
      await verifyOwnerSession({ cookieValue: tampered, ownerToken: OWNER_TOKEN })
    ).toBe(false);

    expect(
      await verifyOwnerSession({
        cookieValue: good,
        ownerToken: "a-different-owner-token",
      })
    ).toBe(false);
  });

  it("accepts a fresh session and rejects it after the TTL", async () => {
    const session = await createOwnerSession({
      ownerToken: OWNER_TOKEN,
      ttlMs: 60_000,
      now: Date.now(),
    });
    expect(
      await verifyOwnerSession({
        cookieValue: session,
        ownerToken: OWNER_TOKEN,
        now: Date.now() + 1000,
      })
    ).toBe(true);
    expect(
      await verifyOwnerSession({
        cookieValue: session,
        ownerToken: OWNER_TOKEN,
        now: Date.now() + 120_000,
      })
    ).toBe(false);
  });

  it("answers API requests with 401 and never calls the upstream", async () => {
    const res = await proxyRoute.GET(
      fakeRequest({ session: null }) as never,
      { params: { path: ["events", "recent"] } } as never
    );
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers SSE requests with 401 and never calls the upstream", async () => {
    const res = await sseRoute.GET(fakeRequest({ session: null }) as never);
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a session signed with a different owner token", async () => {
    const foreign = await createOwnerSession({ ownerToken: "someone-else" });
    const res = await proxyRoute.GET(
      fakeRequest({ session: foreign }) as never,
      { params: { path: [] } } as never
    );
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when owner auth is not configured", async () => {
    delete process.env.MC_OWNER_TOKEN;
    const res = await proxyRoute.GET(
      fakeRequest({ session: await validSession() }) as never,
      { params: { path: [] } } as never
    );
    expect(res.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gates pages by redirect and APIs by 401 at the edge", () => {
    const page = decideOwnerGate({
      pathname: "/agents/",
      basePath: "/agents",
      hasSessionCookie: false,
    });
    expect(page).toEqual({ action: "redirect", location: "/agents/login" });

    const api = decideOwnerGate({
      pathname: "/agents/api/v1/agents/events/stream",
      basePath: "/agents",
      hasSessionCookie: false,
    });
    expect(api).toEqual({
      action: "deny",
      status: 401,
      reason: "owner_session_required",
    });

    expect(
      decideOwnerGate({
        pathname: "/agents/",
        basePath: "/agents",
        hasSessionCookie: true,
      })
    ).toEqual({ action: "allow" });

    expect(
      decideOwnerGate({
        pathname: "/agents/login",
        basePath: "/agents",
        hasSessionCookie: false,
      })
    ).toEqual({ action: "allow" });
  });
});

describe("2. proxy GET and SSE", () => {
  it("proxies the allowlisted read paths to the API", async () => {
    const session = await validSession();
    const cases: Array<[string[], string]> = [
      [[], "/v1/agents"],
      [["events", "recent"], "/v1/agents/events/recent"],
      [["snapshots"], "/v1/agents/snapshots"],
      [["quinn"], "/v1/agents/quinn"],
      [["quinn", "snapshots"], "/v1/agents/quinn/snapshots"],
    ];

    for (const [segments, expected] of cases) {
      fetchMock.mockClear();
      const res = await proxyRoute.GET(
        fakeRequest({ session }) as never,
        { params: { path: segments } } as never
      );
      expect(res.status).toBe(200);
      const called = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
      expect(String(called[0])).toBe(API_BASE + expected);
      expect(called[1].method).toBe("GET");
      const headers = called[1].headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer " + ADMIN_KEY);
    }
  });

  it("streams SSE from the upstream with the server-side admin key", async () => {
    const session = await validSession();
    fetchMock.mockImplementation(async () => {
      return new Response("event: hello\ndata: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const res = await sseRoute.GET(fakeRequest({ session }) as never);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");

    const called = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(called[0])).toBe(API_BASE + "/v1/agents/events/stream");
    const headers = called[1].headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer " + ADMIN_KEY);
    expect(headers.accept).toBe("text/event-stream");
  });

  it("ignores a client supplied authorization header", async () => {
    const session = await validSession();
    await proxyRoute.GET(
      fakeRequest({
        session,
        headers: { authorization: "Bearer attacker-supplied" },
      }) as never,
      { params: { path: [] } } as never
    );
    const called = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    const headers = called[1].headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer " + ADMIN_KEY);
  });

  it("does not forward a token query parameter to the upstream", async () => {
    const session = await validSession();
    await proxyRoute.GET(
      fakeRequest({
        session,
        url: "http://127.0.0.1:8791/agents/api/v1/agents?token=attacker",
      }) as never,
      { params: { path: [] } } as never
    );
    const called = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(called[0])).not.toContain("token");
  });

  it("normalises an API base that already carries the /v1/agents suffix", () => {
    expect(normaliseApiBase("http://127.0.0.1:8794/v1/agents")).toBe(
      "http://127.0.0.1:8794"
    );
    expect(normaliseApiBase("http://127.0.0.1:8794/")).toBe(
      "http://127.0.0.1:8794"
    );
    expect(normaliseApiBase(undefined)).toBe("http://127.0.0.1:8794");
  });
});

describe("3. mutation and encoded path bypass", () => {
  it("exports no mutation verb from the proxy", () => {
    const mod = proxyRoute as unknown as Record<string, unknown>;
    expect(mod.POST).toBeUndefined();
    expect(mod.PUT).toBeUndefined();
    expect(mod.PATCH).toBeUndefined();
    expect(mod.DELETE).toBeUndefined();
    expect(typeof mod.GET).toBe("function");
  });

  it("rejects a non GET method at the handler", async () => {
    const res = await proxyRoute.GET(
      fakeRequest({ method: "POST", session: await validSession() }) as never,
      { params: { path: [] } } as never
    );
    expect(res.status).toBe(405);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects every non allowlisted path", () => {
    const rejected: string[][] = [
      ["admin", "keys"],
      ["admin"],
      ["register"],
      ["heartbeat"],
      ["events"],
      ["events", "admin"],
      ["snapshots", "quinn"],
      [".."],
      [".", "admin"],
      ["%2e%2e"],
      ["%252e%252e"],
      ["admin%2fkeys"],
      ["admin/keys"],
      ["a b"],
      ["a", "b", "c"],
    ];
    for (const segments of rejected) {
      const result = resolveUpstreamPath(segments);
      expect(result.ok, "expected " + JSON.stringify(segments) + " to be rejected").toBe(
        false
      );
    }
  });

  it("accepts exactly the allowlisted read paths", () => {
    const allowed: Array<[string[], string]> = [
      [[], "/v1/agents"],
      [["events", "recent"], "/v1/agents/events/recent"],
      [["events", "stream"], "/v1/agents/events/stream"],
      [["snapshots"], "/v1/agents/snapshots"],
      [["quinn"], "/v1/agents/quinn"],
      [["quinn", "snapshots"], "/v1/agents/quinn/snapshots"],
    ];
    for (const [segments, expected] of allowed) {
      const result = resolveUpstreamPath(segments);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.path).toBe(expected);
    }
  });

  it("never builds an upstream URL outside /v1/agents", () => {
    const hostile = [
      [".."],
      ["..", "admin"],
      ["%2e%2e"],
      ["admin", "keys"],
      ["..", "..", "..", "v1", "agents", "admin", "keys"],
    ];
    for (const segments of hostile) {
      const resolved = resolveUpstreamPath(segments);
      if (resolved.ok) {
        const url = buildUpstreamUrl(API_BASE, resolved.path);
        expect(url.pathname.startsWith("/v1/agents")).toBe(true);
        expect(url.pathname).not.toContain("..");
        expect(url.pathname).not.toContain("admin");
      }
    }
  });

  it("rejects a traversal attempt at the proxy without calling upstream", async () => {
    const res = await proxyRoute.GET(
      fakeRequest({ session: await validSession() }) as never,
      { params: { path: ["..", "admin", "keys"] } } as never
    );
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("4. public port", () => {
  it("binds loopback only and refuses a wildcard bind", () => {
    expect(dashboardBindHost({})).toBe("127.0.0.1");
    expect(dashboardBindHost({ MC_DASHBOARD_HOST: "0.0.0.0" })).toBe("127.0.0.1");
    expect(dashboardBindHost({ MC_DASHBOARD_HOST: "::" })).toBe("127.0.0.1");
    expect(dashboardBindHost({ MC_DASHBOARD_HOST: "10.0.0.5" })).toBe("127.0.0.1");
    expect(dashboardBindHost({ MC_DASHBOARD_HOST: "127.0.0.1" })).toBe("127.0.0.1");
    expect(dashboardBindHost({ MC_DASHBOARD_HOST: "localhost" })).toBe("localhost");
  });
});
