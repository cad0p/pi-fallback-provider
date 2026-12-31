import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseAccountsJson, parseModelList, parseModelScope, readModelList, withOwn } from "./shared/pi";

describe("parseModelScope (the person's ordered model list)", () => {
  it("reads <row>/<model-id> entries and is off unless auto is exactly true", () => {
    // The document carries the list beside the rows; OFF is the default, because
    // a cross-model move hands the conversation to another provider.
    const doc = {
      rows: { anthropic: { order: ["anthropic"], auto: true, accounts: ["anthropic"] } },
      models: { order: ["anthropic/claude-opus-5-6", "openai-codex/gpt-5.1-codex"], auto: true },
    };
    expect(parseModelScope(JSON.stringify(doc))).toEqual({
      order: ["anthropic/claude-opus-5-6", "openai-codex/gpt-5.1-codex"],
      auto: true,
    });
    expect(parseModelScope(JSON.stringify({ ...doc, models: { order: doc.models.order } }))).toEqual({
      order: doc.models.order,
      auto: false,
    });
  });

  it("keeps an entry that names several rows with a star, and one with a thinking level", () => {
    const order = ["mistral*/devstral", "openai-codex/gpt-5.1-codex:high"];
    expect(parseModelScope(JSON.stringify({ models: { order, auto: true } }))).toEqual({ order, auto: true });
  });

  it("treats the models key as the document's own setting, never as a row of accounts", () => {
    // The root-object-as-row-map shape is accepted too, and there "models" sits
    // next to the rows: read as a row it would invent one provider whose
    // accounts are called by model ids.
    const rootShape = {
      anthropic: { order: ["anthropic"], auto: true, accounts: ["anthropic", "anthropic-2"] },
      models: { order: ["anthropic/claude-opus-5-6"], auto: true },
    };
    const groups = parseAccountsJson(JSON.stringify(rootShape));
    expect(groups.map((group) => group.base)).toEqual(["anthropic"]);
    expect(parseModelScope(JSON.stringify(rootShape))).toEqual({ order: ["anthropic/claude-opus-5-6"], auto: true });
  });

  it("is no list when the document says nothing, and a malformed entry costs that entry", () => {
    expect(parseModelScope("not json")).toBeUndefined();
    expect(parseModelScope(JSON.stringify({ rows: {} }))).toBeUndefined();
    expect(parseModelScope(JSON.stringify({ models: { order: [] } }))).toBeUndefined();
    expect(parseModelScope(JSON.stringify({ models: { order: ["no-slash", "/no-row", "row/", 7, null] } }))).toBeUndefined();
    expect(
      parseModelScope(
        JSON.stringify({ models: { order: ["anthropic/claude-opus-5-6", "bad", "anthropic/claude-opus-5-6", "openrouter/openrouter/fusion"] } }),
      ),
    ).toEqual({ order: ["anthropic/claude-opus-5-6", "openrouter/openrouter/fusion"], auto: false });
  });
});

describe("parseModelList (the person's scoped models, resolved)", () => {
  const groups = parseAccountsJson(
    JSON.stringify({
      anthropic: { order: ["anthropic", "anthropic-3"], accounts: ["anthropic", "anthropic-3"] },
      "custom-lab": { order: ["custom-lab"], accounts: ["custom-lab"] },
    }),
  );
  const read = (order: unknown, patterns?: unknown) => parseModelList(JSON.stringify({ order, patterns }), groups);

  it("keeps the person's order and levels, whatever order the accounts have", () => {
    const order = ["anthropic-3/claude-opus-5-6:high", "anthropic/claude-opus-5-6:high"];
    expect(read(order)).toEqual({ order });
  });

  it("names an added provider as the accounts do", () => {
    expect(read(["pc-relay-custom-lab/some-model"])).toEqual({ order: ["custom-lab/some-model"] });
  });

  it("is no list when it names no account here", () => {
    expect(read(["openai/gpt-6-luna:max"])).toBeUndefined();
    expect(read(undefined)).toBeUndefined();
    expect(read([], [])).toBeUndefined();
  });

  it("stays the person's list when none of it can be used now", () => {
    const written = ["openai*/gpt-6-luna:max"];
    expect(read([], written)).toEqual({ order: [], unusable: written });
    expect(read(["openai/gpt-6-luna:max"], written)).toEqual({ order: [], unusable: written });
    expect(read(["anthropic/claude-opus-5-6"], written)).toEqual({ order: ["anthropic/claude-opus-5-6"] });
  });

  it("is no list only without the file: one that can't be read is an error, as are accounts that can't", () => {
    const folder = mkdtempSync(join(tmpdir(), "model-list-"));
    try {
      const [list, accounts] = [join(folder, "model-list.json"), join(folder, "accounts.json")];
      const order = ["anthropic/claude-opus-5-6"];
      expect(readModelList(list, accounts)).toBeUndefined();
      writeFileSync(list, JSON.stringify({ order, patterns: order }));
      expect(() => readModelList(list, accounts)).toThrow();
      writeFileSync(accounts, "{");
      expect(() => readModelList(list, accounts)).toThrow();
      writeFileSync(accounts, JSON.stringify({ rows: { anthropic: { order: ["anthropic"], accounts: ["anthropic"] } } }));
      expect(readModelList(list, accounts)).toEqual({ order });
      writeFileSync(list, "{");
      expect(() => readModelList(list, accounts)).toThrow();
    } finally {
      rmSync(folder, { recursive: true });
    }
  });
});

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

  it("keeps the accounts of one project beside the list, and gives them first to who has them", () => {
    const groups = parseAccountsJson(
      JSON.stringify({
        rows: {
          anthropic: { order: ["anthropic"], accounts: ["anthropic"], projects: { one: ["anthropic-2"], two: ["anthropic-3"] } },
          mistral: { order: [], accounts: [], projects: { two: ["mistral"] } },
        },
      }),
    );
    expect(groups.map(({ order, own }) => [order, own])).toEqual([
      [["anthropic"], ["anthropic-2", "anthropic-3"]],
      [[], ["mistral"]],
    ]);
    const seen = (here: string[]) => withOwn(groups, (id) => here.includes(id)).map(({ order, accounts }) => [order, accounts.map(({ id }) => id)]);
    expect(seen(["anthropic", "anthropic-2"])).toEqual([[["anthropic-2", "anthropic"], ["anthropic-2", "anthropic"]]]);
    expect(seen([])).toEqual([[["anthropic"], ["anthropic"]]]);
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
    const shared = read("roam-host.ts");
    expect(shared).toContain("HarnessPlugins");
    expect(shared).toContain("createAccountsExtension");
    expect(shared).toContain("./durable/index.ts");
    expect(shared).toContain("recover(");
    const worker = read("worker.ts");
    expect(worker).toContain("accountsWorker(host");
    expect(worker).toContain("accountsFilePath");
    // The store is the serving Pi's, found from its worker, never from the home.
    expect(worker).toContain("() => runtime.value.dir");
    expect(worker).not.toContain("homedir");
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
    for (const file of ["durable/index.ts", "shared/pi.ts", "accounts.ts", "classify.ts", "policy.ts", "plugin.json", "plugin.ts", "worker.ts", "roam-host.ts"]) {
      expect(pack, file).toContain(file.split("/").pop() as string);
    }
  });
});
