import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseAccountsJson } from "./shared/pi";

describe("parseAccountsJson", () => {
  it("reads the providers shape with order, auto and servable", () => {
    const groups = parseAccountsJson(
      JSON.stringify({
        providers: {
          anthropic: {
            order: ["anthropic", "anthropic-2", "anthropic-3"],
            auto: true,
            accounts: [
              { id: "anthropic", servable: true },
              { id: "anthropic-2", servable: false },
              { id: "anthropic-3", servable: true },
            ],
          },
          openai: { order: ["openai"], auto: false },
        },
      }),
    );
    expect(groups).toEqual([
      {
        base: "anthropic",
        order: ["anthropic", "anthropic-2", "anthropic-3"],
        auto: true,
        accounts: [
          { id: "anthropic", servable: true },
          { id: "anthropic-2", servable: false },
          { id: "anthropic-3", servable: true },
        ],
      },
      { base: "openai", order: ["openai"], auto: false, accounts: [{ id: "openai", servable: true }] },
    ]);
  });

  it("reads the root row map and accounts as strings or a map", () => {
    const groups = parseAccountsJson(
      JSON.stringify({
        anthropic: { order: ["anthropic", "anthropic-2"], accounts: ["anthropic", "anthropic-2"] },
        google: { accounts: { google: { servable: true }, "google-2": { servable: false } } },
      }),
    );
    expect(groups).toEqual([
      {
        base: "anthropic",
        order: ["anthropic", "anthropic-2"],
        auto: true,
        accounts: [
          { id: "anthropic", servable: true },
          { id: "anthropic-2", servable: true },
        ],
      },
      {
        base: "google",
        order: ["google", "google-2"],
        auto: true,
        accounts: [
          { id: "google", servable: true },
          { id: "google-2", servable: false },
        ],
      },
    ]);
  });

  it("skips malformed documents and empty rows", () => {
    expect(parseAccountsJson("not json")).toEqual([]);
    expect(parseAccountsJson("[]")).toEqual([]);
    expect(parseAccountsJson("null")).toEqual([]);
    expect(parseAccountsJson(JSON.stringify({ providers: { anthropic: {}, openai: { order: [] } } }))).toEqual([]);
    expect(parseAccountsJson(JSON.stringify({ providers: { anthropic: { order: ["anthropic", "anthropic"], auto: false } } }))).toEqual([
      { base: "anthropic", order: ["anthropic"], auto: false, accounts: [{ id: "anthropic", servable: true }] },
    ]);
  });
});

describe("Pi Roam plugin wrapper", () => {
  const read = (name: string): string => readFileSync(join(__dirname, name), "utf-8");

  it("plugin.json and plugin.ts name the same plugin", () => {
    const manifest = JSON.parse(read("plugin.json"));
    expect(manifest.name).toBe("pc.fallback-accounts");
    expect(manifest.title.length).toBeGreaterThan(0);
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(read("plugin.ts")).toContain('plugin("pc.fallback-accounts")');
  });

  it("the worker contributes the durable extension through HarnessPlugins", () => {
    const worker = read("worker.ts");
    expect(worker).toContain("HarnessPlugins");
    expect(worker).toContain("createAccountsExtension");
    expect(worker).toContain("./durable/index.ts");
    expect(worker).toContain("recover(");
    expect(worker).toContain("ACCOUNTS_FILE");
  });

  it("pc.json names the durable half and the archive carries its imports", () => {
    const pc = JSON.parse(read("pc.json"));
    expect(pc.name).toBe("fallbackaccounts");
    expect(pc.durable).toBe("durable/index.ts");
    expect(pc.tools).toEqual([]);
    expect(pc.ops).toEqual([]);
    // WHAT THIS HALF IS, SAID BY ITSELF (2026-12-22): a host reads pc.json's
    // provides to find the accounts half by what it declares, never by the
    // name its release happens to install under.
    expect(pc.provides).toEqual(["accounts"]);
    const pack = read("scripts/pack-pc.sh");
    for (const file of ["durable/index.ts", "shared/pi.ts", "accounts.ts", "classify.ts", "policy.ts", "plugin.json", "plugin.ts", "worker.ts"]) {
      expect(pack, file).toContain(file.split("/").pop() as string);
    }
  });
});
