import { describe, it, expect } from "vitest";
import { RemoteSource, isTailnetHost } from "../src/sources/remote-source.js";

const TOKEN = "remote-token-value-do-not-log";

function response(body: string, init: { ok?: boolean; status?: number } = {}) {
  const encoder = new TextEncoder();
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    }),
    text: async () => body,
  } as unknown as Response;
}

describe("isTailnetHost", () => {
  it("accepts the tailnet range and ts.net names", () => {
    expect(isTailnetHost("100.110.128.52")).toBe(true);
    expect(isTailnetHost("100.64.0.1")).toBe(true);
    expect(isTailnetHost("100.127.255.254")).toBe(true);
    expect(isTailnetHost("beterraba.ts.net")).toBe(true);
  });

  it("rejects everything else", () => {
    expect(isTailnetHost("100.128.0.1")).toBe(false);
    expect(isTailnetHost("8.8.8.8")).toBe(false);
    expect(isTailnetHost("example.com")).toBe(false);
    expect(isTailnetHost("notats.net.evil.com")).toBe(false);
    expect(isTailnetHost("999.1.1.1")).toBe(false);
  });
});

describe("RemoteSource", () => {
  it("refuses to construct against a non-tailnet host", () => {
    expect(
      () =>
        new RemoteSource({
          id: "rod",
          name: "Rod",
          url: "http://8.8.8.8:8788/v1/agents/snapshot",
          token: TOKEN,
        }),
    ).toThrow(/tailnet/);
  });

  it("rejects a malformed or non-http url", () => {
    expect(
      () =>
        new RemoteSource({ id: "rod", name: "Rod", url: "not a url", token: TOKEN }),
    ).toThrow();
    expect(
      () =>
        new RemoteSource({ id: "rod", name: "Rod", url: "file:///etc/passwd", token: TOKEN }),
    ).toThrow();
  });

  it("polls a tailnet peer with a bearer token over GET only", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      fetchImpl: (async (url: string, init: RequestInit) => {
        seenUrl = String(url);
        seenInit = init;
        return response(JSON.stringify({ snapshot: { agentId: "rod", name: "Rod" } }));
      }) as unknown as typeof fetch,
    });
    const snap = await source.poll({
      signal: new AbortController().signal,
      now: 0,
    });
    expect(seenUrl).toBe("http://100.105.231.33:8788/v1/agents/snapshot");
    expect(seenInit?.method).toBe("GET");
    expect((seenInit?.headers as Record<string, string>).authorization).toBe("Bearer " + TOKEN);
    expect(snap.agentId).toBe("rod");
    expect(snap.origin).toBe("remote");
  });

  it("re-projects a peer payload through the allowlist", async () => {
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      fetchImpl: (async () =>
        response(
          JSON.stringify({
            snapshot: {
              agentId: "rod",
              name: "Rod",
              extraField: "should not survive",
              prompt: "secret prompt",
            },
          }),
        ),
      ) as unknown as typeof fetch,
    });
    const snap = await source.poll({ signal: new AbortController().signal, now: 0 });
    expect(snap).not.toHaveProperty("extraField");
    expect(snap).not.toHaveProperty("prompt");
  });

  it("refuses an oversized response", async () => {
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      maxBytes: 128,
      fetchImpl: (async () => response("x".repeat(4096))) as unknown as typeof fetch,
    });
    await expect(
      source.poll({ signal: new AbortController().signal, now: 0 }),
    ).rejects.toThrow(/size limit/);
  });

  it("never puts the token into an error message", async () => {
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      fetchImpl: (async () =>
        response("nope", { ok: false, status: 500 }),
      ) as unknown as typeof fetch,
    });
    await expect(
      source.poll({ signal: new AbortController().signal, now: 0 }),
    ).rejects.toThrow(/HTTP 500/);
    await expect(
      source.poll({ signal: new AbortController().signal, now: 0 }),
    ).rejects.not.toThrow(new RegExp(TOKEN));
  });

  it("rejects a non-JSON payload", async () => {
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      fetchImpl: (async () => response("<html>nope</html>")) as unknown as typeof fetch,
    });
    await expect(
      source.poll({ signal: new AbortController().signal, now: 0 }),
    ).rejects.toThrow(/non-JSON/);
  });

  it("aborts the request when the poll signal fires", async () => {
    const controller = new AbortController();
    const source = new RemoteSource({
      id: "rod",
      name: "Rod",
      url: "http://100.105.231.33:8788/v1/agents/snapshot",
      token: TOKEN,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        })) as unknown as typeof fetch,
    });
    const pending = source.poll({ signal: controller.signal, now: 0 });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });
});
