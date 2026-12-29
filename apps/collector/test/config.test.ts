/**
 * Config loader tests — the permission and secret rules are the point.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ConfigError,
  assertPrivateFile,
  loadConfig,
  parseConfig,
  resolveAdminKey,
} from "../src/config.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mc-collector-"));
});

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(name: string, body: unknown, mode = 0o600): string {
  const p = path.join(dir, name);
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  chmodSync(p, mode);
  return p;
}

describe("config file permissions", () => {
  it("accepts a 0600 config", () => {
    const p = writeConfig("collector.json", { agentId: "quinn-local" });
    expect(() => assertPrivateFile(p)).not.toThrow();
  });

  it("accepts a 0400 config", () => {
    const p = writeConfig("collector.json", { agentId: "quinn-local" }, 0o400);
    expect(() => assertPrivateFile(p)).not.toThrow();
  });

  it("rejects a world-readable config", () => {
    const p = writeConfig("collector.json", { agentId: "quinn-local" }, 0o644);
    expect(() => assertPrivateFile(p)).toThrow(/group\/world/);
  });

  it("rejects a group-readable config", () => {
    const p = writeConfig("collector.json", { agentId: "quinn-local" }, 0o640);
    expect(() => assertPrivateFile(p)).toThrow(/group\/world/);
  });

  it("rejects a missing file", () => {
    expect(() => assertPrivateFile(path.join(dir, "nope.json"))).toThrow(/cannot read/);
  });
});

describe("config parsing", () => {
  it("refuses a config that carries the admin key", () => {
    expect(() =>
      parseConfig({ agentId: "x", adminKey: "deadbeef" }, "/tmp/x.json"),
    ).toThrow(/must not contain an adminKey/);
  });

  it("rejects an out-of-range interval", () => {
    expect(() => parseConfig({ intervalSeconds: 0 }, "/tmp/x.json")).toThrow(/intervalSeconds/);
  });

  it("rejects a non-http apiBase", () => {
    expect(() => parseConfig({ apiBase: "file:///etc/passwd" }, "/tmp/x.json")).toThrow(
      /apiBase must be an http/,
    );
  });

  it("rejects a non-object config", () => {
    expect(() => parseConfig(["a"], "/tmp/x.json")).toThrow(/JSON object/);
  });

  it("applies bounded defaults", () => {
    const cfg = parseConfig({}, "/tmp/x.json");
    expect(cfg.intervalSeconds).toBe(60);
    expect(cfg.jitterMs).toBe(15000);
    expect(cfg.timeoutMs).toBe(20000);
    expect(cfg.staleAfterMs).toBe(180000);
    expect(cfg.healthHost).toBe("127.0.0.1");
  });
});

describe("admin key resolution", () => {
  it("reads the key from the environment", () => {
    const cfg = parseConfig({}, "/tmp/x.json");
    expect(resolveAdminKey(cfg, { MC_COLLECTOR_ADMIN_KEY: "abc123" })).toBe("abc123");
  });

  it("reads the key from a 0600 key file", () => {
    const keyPath = path.join(dir, "key");
    writeFileSync(keyPath, "filekey\n");
    chmodSync(keyPath, 0o600);
    const cfg = parseConfig({ adminKeyFile: keyPath }, "/tmp/x.json");
    expect(resolveAdminKey(cfg, {})).toBe("filekey");
  });

  it("refuses a world-readable key file", () => {
    const keyPath = path.join(dir, "key");
    writeFileSync(keyPath, "filekey");
    chmodSync(keyPath, 0o644);
    const cfg = parseConfig({ adminKeyFile: keyPath }, "/tmp/x.json");
    expect(() => resolveAdminKey(cfg, {})).toThrow(/group\/world/);
  });

  it("fails when no key is available", () => {
    const cfg = parseConfig({}, "/tmp/x.json");
    expect(() => resolveAdminKey(cfg, {})).toThrow(/no admin key/);
  });
});

describe("loadConfig", () => {
  it("loads a private config and the key from the env", () => {
    const p = writeConfig("collector.json", { agentId: "quinn-local", name: "Quinn" });
    const loaded = loadConfig(p, { MC_COLLECTOR_ADMIN_KEY: "k" });
    expect(loaded.config.agentId).toBe("quinn-local");
    expect(loaded.adminKey).toBe("k");
  });

  it("refuses a world-readable config", () => {
    const p = writeConfig("collector.json", { agentId: "x" }, 0o644);
    expect(() => loadConfig(p, { MC_COLLECTOR_ADMIN_KEY: "k" })).toThrow(ConfigError);
  });

  it("refuses malformed JSON", () => {
    const p = writeConfig("collector.json", "{not json");
    expect(() => loadConfig(p, { MC_COLLECTOR_ADMIN_KEY: "k" })).toThrow(/cannot parse/);
  });
});
describe("protected four-agent config", () => {
  const hosts=["quinn","jarvis","nova","rod"].map((id,i)=>({id,name:id,address:"100.64.0."+(i+1),user:"fixture",hostKeyFingerprint:"SHA256:"+"A".repeat(43),credentialId:"ssh-"+id}));
  it("validates all four unique, literal pinned hosts",()=>{
    expect(parseConfig({hosts},"/tmp/x.json").hosts).toHaveLength(4);
    expect(()=>parseConfig({hosts:hosts.slice(0,3)},"/tmp/x.json")).toThrow();
    expect(()=>parseConfig({hosts:[hosts[0],hosts[0],hosts[2],hosts[3]]},"/tmp/x.json")).toThrow();
    expect(()=>parseConfig({hosts:hosts.map((h,i)=>i===0?{...h,credentialId:"api-key"}:h)},"/tmp/x.json")).toThrow();
    expect(()=>parseConfig({hosts:hosts.map((h,i)=>i===0?{...h,password:"secret"}:h)},"/tmp/x.json")).toThrow();
  });
  it("refuses non-loopback API and health binds",()=>{
    expect(()=>parseConfig({apiBase:"https://example.com"},"/tmp/x.json")).toThrow();
    expect(()=>parseConfig({healthHost:"0.0.0.0"},"/tmp/x.json")).toThrow();
  });
});
