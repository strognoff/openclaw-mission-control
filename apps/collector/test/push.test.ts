/**
 * Push tests — one POST, bounded timeout, no body echo on failure.
 */

import { describe, expect, it, vi } from "vitest";
import type { AgentSnapshot } from "@openclaw-mc/shared";
import { pushSnapshot } from "../src/push.js";

const SNAPSHOT: AgentSnapshot = {
  agentId: "quinn-local",
  name: "Quinn",
  hostname: "vps",
  platform: "linux/x64",
  openclawVersion: "2026.12.29",
  status: "IDLE",
  task: null,
  activity: null,
  tool: null,
  jobs: [],
  gateway: null,
  resources: null,
  tokens: null,
  logs: [],
  collectedAt: "2026-12-29T16:05:00.000Z",
  health: "ok",
  origin: "local",
  errorReason: null,
};

describe("pushSnapshot", () => {
  it("POSTs the snapshot to the ingest endpoint with the admin bearer", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 202 }));
    const result = await pushSnapshot({
      apiBase: "http://127.0.0.1:8788/v1/agents",
      adminKey: "secret-key",
      snapshot: SNAPSHOT,
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(202);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8788/v1/agents/snapshots");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer secret-key",
    );
    const body = JSON.parse(String(init.body));
    expect(body.snapshots).toHaveLength(1);
    expect(body.snapshots[0].agentId).toBe("quinn-local");
  });

  it("reports a rejected push without echoing the body", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response("internal detail: token=abc", { status: 500 }),
    );
    const result = await pushSnapshot({
      apiBase: "http://127.0.0.1:8788/v1/agents",
      adminKey: "secret-key",
      snapshot: SNAPSHOT,
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(result.error).toContain("500");
    expect(result.error).not.toContain("token=abc");
  });

  it("reports a network failure", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED 127.0.0.1:8788");
    });
    const result = await pushSnapshot({
      apiBase: "http://127.0.0.1:8788/v1/agents",
      adminKey: "secret-key",
      snapshot: SNAPSHOT,
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("does not leak the admin key in the error text", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("failed for Bearer secret-key");
    });
    const result = await pushSnapshot({
      apiBase: "http://127.0.0.1:8788/v1/agents",
      adminKey: "secret-key",
      snapshot: SNAPSHOT,
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.error).not.toContain("secret-key");
  });
});