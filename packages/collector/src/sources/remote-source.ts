/**
 * OpenClaw Mission Control — collector: remote source.
 *
 * Pulls one snapshot from another agent host over a pinned, read-only
 * HTTP transport.
 *
 * Least-privilege rules enforced here:
 *  - The target must live on the tailnet: a 100.64.0.0/10 address or a
 *    .ts.net host name. A public address is rejected outright, so a
 *    misconfiguration cannot turn this into an internet-wide scraper.
 *  - GET only. There is no code path that can write to the remote host.
 *  - A per-host token is sent as a bearer header. It is never logged,
 *    never included in an error message, and never stored in the snapshot.
 *  - The response body is capped, so a hostile or broken peer cannot make
 *    the collector allocate without bound.
 *  - The payload is pushed through the allowlist projector, so even a
 *    trusted peer cannot smuggle extra fields through.
 */

import { projectSnapshot } from "../allowlist.js";
import type { PollContext, SourceAdapter } from "../types.js";
import type { AgentSnapshot } from "@openclaw-mc/shared";

export interface RemoteSourceOptions {
  id: string;
  name: string;
  /** Full URL of the peer read-only snapshot endpoint. */
  url: string;
  /** Per-host read-only token. */
  token: string;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Max response bytes. Default 256 KiB. */
  maxBytes?: number;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 262144;

/** True when a hostname or address is inside the Tailscale CGNAT range. */
export function isTailnetHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h.endsWith(".ts.net")) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const octets = m.slice(1).map((v) => Number(v));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export class RemoteSource implements SourceAdapter {
  readonly id: string;
  readonly name: string;
  readonly origin = "remote" as const;
  private readonly url: URL;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: RemoteSourceOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.fetchImpl = opts.fetchImpl ?? fetch;

    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new Error("remote source url is not a valid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("remote source url must be http or https");
    }
    if (!isTailnetHost(parsed.hostname)) {
      throw new Error(
        "remote source host is not on the tailnet; refusing to poll a non-tailnet address",
      );
    }
    this.url = parsed;
  }

  async poll(ctx: PollContext): Promise<AgentSnapshot> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.url.toString(), {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: "Bearer " + this.token,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        // Never include the response body: it may echo the token.
        throw new Error("remote source returned HTTP " + res.status);
      }
      const body = await this.readBounded(res);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(body);
      } catch {
        throw new Error("remote source returned a non-JSON payload");
      }
      const container = parsedBody as Record<string, unknown>;
      const inner =
        container && typeof container === "object" && container.snapshot !== undefined
          ? container.snapshot
          : parsedBody;
      // The origin is decided by the collector, never by the peer: a remote
      // peer cannot claim to be local.
      const stamped = {
        ...(inner as Record<string, unknown>),
        origin: "remote",
      };
      return projectSnapshot(stamped);
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  /** Read at most maxBytes from the response, then cancel the stream. */
  private async readBounded(res: Response): Promise<string> {
    const body = res.body;
    if (!body) {
      const text = await res.text();
      return text.length > this.maxBytes ? text.slice(0, this.maxBytes) : text;
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > this.maxBytes) {
          throw new Error("remote source response exceeded the size limit");
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
}
