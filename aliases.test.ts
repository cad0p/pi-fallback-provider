import { mkdtempSync as mkdtempSyncRaw, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Every temp dir a test creates is removed after the file runs, so repeated
// runs do not pile fixture auth.json files up under $TMPDIR.
const createdTempDirs: string[] = [];
function mkdtempSync(prefix: string): string {
  const dir = mkdtempSyncRaw(prefix);
  createdTempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of createdTempDirs) rmSync(dir, { recursive: true, force: true });
});


import type { Api, Model, Provider } from "@earendil-works/pi-ai";

import {
  applyInheritance,
  buildAliasConfig,
  aliasAuthFor,
  buildNativeAliasProvider,
  buildPhase1OAuthStub,
  forgetNativeAlias,
  groupSiblings,
  isNativeAlias,
  markNativeAlias,
  parseAliasId,
  readAliasCache,
  readAuthEntryTypes,
  readModelsJsonSection,
  registerCachedAliases,
  shouldSkipNativePhase1,
  syncAliases,
  trackSessionRuntime,
  untrackSessionRuntime,
  writeAliasCache,
} from "./aliases";
import type { Phase1Deps, SyncAliasesDeps } from "./aliases";
import type { AliasCacheEntry, AliasModelDef, AliasProviderConfig, CloneSourceModel } from "./aliases";
import { fakeModel, fakeNativeProvider } from "./test-fakes";

describe("parseAliasId", () => {
  it("splits at the first -<digits> boundary, keeping the rest as account", () => {
    expect(parseAliasId("opencode-2-work")).toEqual({ base: "opencode", account: "2-work" });
  });

  it("handles a base id that itself contains a dash", () => {
    expect(parseAliasId("opencode-go-2")).toEqual({ base: "opencode-go", account: "2" });
  });

  it("rejects non-numeric suffixes", () => {
    expect(parseAliasId("opencode-personal")).toBeNull();
  });

  it("rejects bare provider ids", () => {
    expect(parseAliasId("opencode")).toBeNull();
  });

  it("handles multi-digit accounts", () => {
    expect(parseAliasId("opencode-22")).toEqual({ base: "opencode", account: "22" });
  });

  it("rejects a trailing dash", () => {
    expect(parseAliasId("opencode-")).toBeNull();
  });

  it("handles numeric content inside the base id", () => {
    expect(parseAliasId("mp3-4")).toEqual({ base: "mp3", account: "4" });
  });

  it("rejects an empty base", () => {
    expect(parseAliasId("-2")).toBeNull();
  });

  it("rejects empty input", () => {
    expect(parseAliasId("")).toBeNull();
  });
});

describe("groupSiblings", () => {
  it("groups alias ids by base and skips non-alias entries", () => {
    const groups = groupSiblings(["opencode", "opencode-2", "opencode-2-work", "opencode-personal"]);
    expect([...groups.keys()]).toEqual(["opencode"]);
    expect(groups.get("opencode")).toEqual(["opencode-2", "opencode-2-work"]);
  });

  it("dedups repeated keys and sorts deterministically", () => {
    const groups = groupSiblings(["opencode-2-work", "opencode-2", "opencode-2-work", "opencode-10"]);
    expect(groups.get("opencode")).toEqual(["opencode-10", "opencode-2", "opencode-2-work"]);
  });

  it("returns an empty map when no sibling slots exist", () => {
    expect(groupSiblings(["opencode", "anthropic"]).size).toBe(0);
    expect(groupSiblings([]).size).toBe(0);
  });
});

function fauxCatalog(): CloneSourceModel[] {
  return [
    {
      id: "model-a",
      name: "Model A",
      api: "anthropic-messages",
      baseUrl: "https://api.example.com",
      provider: "opencode",
      reasoning: true,
      thinkingLevelMap: { low: "low", high: "high" },
      input: ["text", "image"],
      cost: {
        input: 1,
        output: 2,
        cacheRead: 0.5,
        cacheWrite: 1,
        tiers: [{ inputTokensAbove: 1_000_000, input: 2, output: 3, cacheRead: 0.5, cacheWrite: 1 }],
      },
      contextWindow: 200000,
      maxTokens: 16384,
      samplingParams: { temperature: 0.7 },
      compat: { supportsStrictTools: true },
      promptCache: { short: 300, long: 3600 },
      inputLimits: { maxRequestBytes: 33554432, images: { maxPerRequest: 600, resize: { maxWidth: 2000 } } },
      headers: { "x-secret": "drop-me" },
    },
    {
      id: "model-b",
      name: "Model B",
      api: "anthropic-messages",
      baseUrl: "https://api.example.com",
      provider: "opencode",
      reasoning: false,
      input: ["text"],
      cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 8192,
    },
  ];
}

describe("buildAliasConfig", () => {
  it("clones a 2-model catalog field-by-field", () => {
    const base = fauxCatalog();
    const config = buildAliasConfig("opencode-2", "opencode", base);
    expect(config.name).toBe("opencode (2)");
    expect(config.api).toBe("anthropic-messages");
    expect(config.models).toHaveLength(2);
    expect(config.models![0]).toEqual({
      id: "model-a",
      name: "Model A",
      api: "anthropic-messages",
      baseUrl: "https://api.example.com",
      reasoning: true,
      thinkingLevelMap: { low: "low", high: "high" },
      input: ["text", "image"],
      cost: {
        input: 1,
        output: 2,
        cacheRead: 0.5,
        cacheWrite: 1,
        tiers: [{ inputTokensAbove: 1_000_000, input: 2, output: 3, cacheRead: 0.5, cacheWrite: 1 }],
      },
      contextWindow: 200000,
      maxTokens: 16384,
      samplingParams: { temperature: 0.7 },
      compat: { supportsStrictTools: true },
      promptCache: { short: 300, long: 3600 },
      inputLimits: { maxRequestBytes: 33554432, images: { maxPerRequest: 600, resize: { maxWidth: 2000 } } },
    });
    expect(config.models![1]).toEqual({
      id: "model-b",
      name: "Model B",
      api: "anthropic-messages",
      baseUrl: "https://api.example.com",
      reasoning: false,
      input: ["text"],
      cost: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 8192,
    });
  });

  it("drops the whole deny set from a source that carries it (incl. apiKey/oauth)", () => {
    // The source normally never carries these; inject them so the test is not
    // vacuous. It pins buildAliasConfig's deny set (the Phase-2 registration
    // path); sanitizeModel's is pinned separately by the cache-file tests,
    // which read the raw JSON.
    const base = fauxCatalog();
    for (const m of base) {
      (m as unknown as Record<string, unknown>).apiKey = "sk-should-never-register";
      (m as unknown as Record<string, unknown>).oauth = { token: "should-never-register" };
      (m as unknown as Record<string, unknown>).streamSimple = () => {};
    }
    const config = buildAliasConfig("opencode-2", "opencode", base);
    expect("apiKey" in config).toBe(false);
    expect("streamSimple" in config).toBe(false);
    expect("oauth" in config).toBe(false);
    for (const m of config.models!) {
      const rec = m as unknown as Record<string, unknown>;
      expect("apiKey" in rec).toBe(false);
      expect("oauth" in rec).toBe(false);
      expect("streamSimple" in rec).toBe(false);
      expect("provider" in rec).toBe(false);
      expect("headers" in rec).toBe(false);
    }
    expect(JSON.stringify(config)).not.toContain("sk-should-never-register");
    expect(JSON.stringify(config)).not.toContain("should-never-register");
  });

  it("deep-copies input/cost/samplingParams/compat/promptCache/inputLimits (mutating the clone spares the base)", () => {
    const base = fauxCatalog();
    const config = buildAliasConfig("opencode-2", "opencode", base);
    const clone = config.models![0];
    (clone.input as string[]).push("video");
    (clone.cost as Record<string, unknown>).input = 999;
    (clone.samplingParams as Record<string, unknown>).temperature = 0;
    (clone.compat as Record<string, unknown>).supportsStrictTools = false;
    (clone.promptCache as Record<string, number>).short = 1;
    ((clone.inputLimits as Record<string, unknown>).images as Record<string, unknown>).maxPerRequest = 1;
    expect(base[0].input).toEqual(["text", "image"]);
    expect(base[0].cost.input).toBe(1);
    expect(base[0].samplingParams).toEqual({ temperature: 0.7 });
    expect(base[0].compat).toEqual({ supportsStrictTools: true });
    expect(base[0].promptCache).toEqual({ short: 300, long: 3600 });
    expect(base[0].inputLimits).toEqual({
      maxRequestBytes: 33554432,
      images: { maxPerRequest: 600, resize: { maxWidth: 2000 } },
    });
  });

  it("deep-copies thinkingLevelMap (spread clone decouples the map object)", () => {
    const base = fauxCatalog();
    const config = buildAliasConfig("opencode-2", "opencode", base);
    expect(config.models![0].thinkingLevelMap).toEqual(base[0].thinkingLevelMap);
    expect(config.models![0].thinkingLevelMap).not.toBe(base[0].thinkingLevelMap);
    // pi's ThinkingLevelMap values are string | null, so the deepest
    // isolation we can assert is the map object itself plus a level write.
    (config.models![0].thinkingLevelMap as Record<string, unknown>).low = "mutated";
    expect(base[0].thinkingLevelMap?.low).toBe("low");
  });

  it("inherits fields pi adds later and drops only the deny set (spread-and-delete)", () => {
    const base = fauxCatalog();
    (base[0] as unknown as Record<string, unknown>).someFutureField = { nested: true };
    const config = buildAliasConfig("opencode-2", "opencode", base);
    const clone = config.models![0] as unknown as Record<string, unknown>;
    expect(clone.someFutureField).toEqual({ nested: true });
    expect("provider" in clone).toBe(false);
    expect("headers" in clone).toBe(false);
  });

  it("omits top-level api when base models disagree", () => {
    const base = fauxCatalog();
    base[1].api = "openai-responses";
    const config = buildAliasConfig("opencode-2", "opencode", base);
    expect("api" in config).toBe(false);
    expect(config.models![0].api).toBe("anthropic-messages");
    expect(config.models![1].api).toBe("openai-responses");
  });

  it("uses the label override in the provider name", () => {
    const config = buildAliasConfig("opencode-2-work", "opencode", fauxCatalog(), { label: "work" });
    expect(config.name).toBe("opencode (work)");
  });
});

describe("applyInheritance", () => {
  const baseModels = fauxCatalog().slice(0, 1);

  function built(): AliasProviderConfig {
    return buildAliasConfig("opencode-2", "opencode", baseModels);
  }

  it("alias-set values win over both sections (replace-not-merge for headers)", () => {
    const config = { ...built(), headers: { a: "1" } };
    const out = applyInheritance(
      config,
      { headers: { b: "2" }, baseUrl: "https://base.example.com" },
      { headers: { c: "3" } },
    );
    expect(out.headers).toEqual({ a: "1" });
    expect(out.baseUrl).toBe("https://base.example.com");
  });

  it("alias section beats base section when the built config lacks the field", () => {
    const out = applyInheritance(
      built(),
      { headers: { b: "2" }, authHeader: true },
      { headers: { c: "3" } },
    );
    expect(out.headers).toEqual({ c: "3" });
    expect(out.authHeader).toBe(true);
  });

  it("base section fills the gap, otherwise the field stays absent", () => {
    const filled = applyInheritance(built(), { authHeader: false, compat: { x: 1 } }, undefined);
    expect(filled.authHeader).toBe(false);
    expect(filled.compat).toEqual({ x: 1 });
    expect("headers" in filled).toBe(false);

    const empty = applyInheritance(built(), undefined, undefined);
    expect("headers" in empty).toBe(false);
    expect("authHeader" in empty).toBe(false);
    expect("compat" in empty).toBe(false);
    expect("baseUrl" in empty).toBe(false);
  });

  it("base name fills a config that lacks one", () => {
    const { name: _dropped, ...withoutName } = built();
    const out = applyInheritance(withoutName, { name: "Base Name" }, undefined);
    expect(out.name).toBe("Base Name");
  });

  it("never inherits apiKey or oauth even when the base section has them", () => {
    const out = applyInheritance(
      built(),
      { apiKey: "sk-secret", oauth: { name: "x" }, headers: { h: "1" } },
      undefined,
    );
    expect("apiKey" in out).toBe(false);
    expect("oauth" in out).toBe(false);
    expect(JSON.stringify(out)).not.toContain("sk-secret");
  });

  it("leaves cloned per-model baseUrl values untouched (top-level only)", () => {
    const out = applyInheritance(built(), { baseUrl: "https://base.example.com" }, undefined);
    expect(out.baseUrl).toBe("https://base.example.com");
    expect(out.models![0].baseUrl).toBe("https://api.example.com");
  });
});

describe("readModelsJsonSection", () => {
  it("reads sections from a tmp agent dir; missing/invalid handled gracefully", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-fallback-test-"));
    // Missing file → undefined, no warn.
    const warnings: string[] = [];
    expect(readModelsJsonSection(dir, "opencode", (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toEqual([]);

    // Valid file → section returned; unknown provider → undefined.
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { opencode: { baseUrl: "https://x.example.com" } } }),
    );
    expect(readModelsJsonSection(dir, "opencode")?.baseUrl).toBe("https://x.example.com");
    expect(readModelsJsonSection(dir, "nope")).toBeUndefined();

    // Invalid JSON → warn + undefined, never throws.
    writeFileSync(join(dir, "models.json"), "{not json");
    expect(readModelsJsonSection(dir, "opencode", (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });
});

describe("alias model cache", () => {
  function tmpAgentDir(): string {
    return mkdtempSync(join(tmpdir(), "pi-fallback-cache-"));
  }

  function cacheEntry(): AliasCacheEntry {
    return {
      base: "opencode",
      account: "2",
      models: [
        {
          id: "model-a",
          name: "Model A",
          api: "anthropic-messages",
          baseUrl: "https://api.example.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 8192,
          samplingParams: { temperature: 0.5 },
          compat: { supportsStrictTools: true },
          promptCache: { short: 300, long: 3600 },
          inputLimits: { maxRequestBytes: 33554432 },
        },
      ],
    };
  }

  it("round-trips models by value (samplingParams/compat/promptCache survive)", () => {
    const dir = tmpAgentDir();
    writeAliasCache(dir, { "opencode-2": cacheEntry() }, { now: () => "2026-09-04T00:00:00.000Z" });
    const back = readAliasCache(dir);
    expect(back["opencode-2"]).toEqual(cacheEntry());
    expect(back["opencode-2"].models[0].samplingParams).toEqual({ temperature: 0.5 });
    expect(back["opencode-2"].models[0].compat).toEqual({ supportsStrictTools: true });
    expect(back["opencode-2"].models[0].promptCache).toEqual({ short: 300, long: 3600 });
    expect(back["opencode-2"].models[0].inputLimits).toEqual({ maxRequestBytes: 33554432 });
  });

  it("returns empty silently when the cache is missing", () => {
    const warnings: string[] = [];
    expect(readAliasCache(tmpAgentDir(), (m: string) => warnings.push(m))).toEqual({});
    expect(warnings).toEqual([]);
  });

  it("returns empty with a warning on corrupt content or version mismatch", () => {
    const dir = tmpAgentDir();
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    writeFileSync(join(dir, "pi-fallback-alias-models.json"), "{nope");
    expect(readAliasCache(dir, warn)).toEqual({});
    writeFileSync(
      join(dir, "pi-fallback-alias-models.json"),
      JSON.stringify({ version: 999, updatedAt: "x", aliases: {} }),
    );
    expect(readAliasCache(dir, warn)).toEqual({});
    expect(warnings).toHaveLength(2);
  });

  it("never persists apiKey even if a caller passes one", () => {
    const dir = tmpAgentDir();
    const tainted = cacheEntry() as unknown as { base: string; account: string; models: Record<string, unknown>[] };
    tainted.models[0] = {
      ...tainted.models[0],
      apiKey: "sk-should-never-persist",
      provider: "opencode",
      headers: { "x-secret": "drop-me" },
      oauth: { token: "drop-me" },
    };
    writeAliasCache(dir, { "opencode-2": tainted as unknown as ReturnType<typeof cacheEntry> });
    const raw = readFileSync(join(dir, "pi-fallback-alias-models.json"), "utf-8");
    expect(raw).not.toContain("apiKey");
    expect(raw).not.toContain("sk-should-never-persist");
    expect(raw).not.toContain('"headers"');
    expect(raw).not.toContain('"oauth"');
    const backModel = readAliasCache(dir)["opencode-2"].models[0] as unknown as Record<string, unknown>;
    expect("apiKey" in backModel).toBe(false);
    expect("provider" in backModel).toBe(false);
    expect("headers" in backModel).toBe(false);
    expect("oauth" in backModel).toBe(false);
  });
});

describe("readAuthEntryTypes", () => {
  it("maps keys to credential types without exposing any credential value", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-fallback-authtypes-"));
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({
        anthropic: { type: "oauth", access: "secret-access", refresh: "secret-refresh", expires: 1 },
        "anthropic-2": { type: "oauth", access: "secret-access-2", refresh: "secret-refresh-2", expires: 2 },
        opencode: { type: "api_key", key: "secret-key" },
        broken: { noType: true },
      }),
    );
    // Exact equality is the shape pin; the serialized map must never
    // carry the credential VALUES (all marked "secret-" above). The type
    // strings themselves legitimately contain "key"/"access" as substrings.
    expect(readAuthEntryTypes(dir)).toEqual({ anthropic: "oauth", "anthropic-2": "oauth", opencode: "api_key" });
    expect(JSON.stringify(readAuthEntryTypes(dir))).not.toContain("secret");
  });

  it("throws on a missing file (callers translate to warn + skip)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-fallback-authtypes-"));
    expect(() => readAuthEntryTypes(dir)).toThrow();
  });
});

describe("buildPhase1OAuthStub", () => {
  it("login and refreshToken reject with a session-start error naming the alias", async () => {
    const stub = buildPhase1OAuthStub("anthropic-2", "anthropic (2)");
    expect(stub.name).toBe("anthropic (2)");
    await expect(stub.login({})).rejects.toThrow(/not available in the pre-session registration/);
    await expect(stub.login({})).rejects.toThrow(/anthropic-2/);
    await expect(stub.refreshToken({}, new AbortController().signal)).rejects.toThrow(/session start/);
  });

  it("getApiKey extracts the access token (never stores it)", () => {
    const stub = buildPhase1OAuthStub("anthropic-2", "anthropic (2)");
    expect(stub.getApiKey({ access: "token-value" })).toBe("token-value");
  });
});

describe("registerCachedAliases (Phase 1)", () => {
  const cached: Record<string, AliasCacheEntry> = {
    "opencode-2": {
      base: "opencode",
      account: "2",
      models: [
        {
          id: "model-a",
          name: "Model A",
          api: "anthropic-messages",
          baseUrl: "https://api.example.com",
          reasoning: false,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 8192,
          promptCache: { short: 300, long: 3600 },
          inputLimits: { maxRequestBytes: 33554432 },
        },
      ],
    },
  };

  function deps(overrides: Partial<Phase1Deps> = {}) {
    const registered: Array<{ aliasId: string; config: unknown }> = [];
    const warnings: string[] = [];
    const debugs: string[] = [];
    return {
      registered,
      warnings,
      debugs,
      deps: {
        readCache: () => structuredClone(cached),
        readAuthKeys: () => ["opencode", "opencode-2"],
        readSection: () => undefined,
        register: (aliasId: string, config: unknown) => {
          registered.push({ aliasId, config });
        },
        warn: (m: string) => warnings.push(m),
        debug: (m: string) => debugs.push(m),
        ...overrides,
      },
    };
  }

  it("registers cached alias ids with rebuilt configs", () => {
    const t = deps();
    const ids = registerCachedAliases(t.deps);
    expect(ids).toEqual(["opencode-2"]);
    expect(t.registered).toHaveLength(1);
    const config = t.registered[0].config as Record<string, unknown>;
    expect(config.name).toBe("opencode (2)");
    const models = config.models as Array<Record<string, unknown>>;
    expect(models).toHaveLength(1);
    expect(models[0].promptCache).toEqual({ short: 300, long: 3600 });
    expect(models[0].inputLimits).toEqual({ maxRequestBytes: 33554432 });
    expect(t.warnings).toEqual([]);
  });

  it("registers nothing (debug, not warn) when the cache is empty and no slots exist", () => {
    const t = deps({ readCache: () => ({}), readAuthKeys: () => ["opencode"] });
    expect(registerCachedAliases(t.deps)).toEqual([]);
    expect(t.registered).toEqual([]);
    expect(t.warnings).toEqual([]);
    expect(t.debugs).toHaveLength(1);
  });

  it("warns when the cache is empty but auth.json holds sibling slots", () => {
    const t = deps({ readCache: () => ({}) });
    expect(registerCachedAliases(t.deps)).toEqual([]);
    expect(t.warnings).toHaveLength(1);
    expect(t.debugs).toEqual([]);
  });

  it("skips unparseable cached ids with a warn", () => {
    const t = deps({ readCache: () => ({ "not-an-alias!!-x": structuredClone(cached["opencode-2"]) }) });
    expect(registerCachedAliases(t.deps)).toEqual([]);
    expect(t.registered).toEqual([]);
    expect(t.warnings).toHaveLength(1);
  });

  it("adds the oauth stub to aliases whose stored credential type is oauth", () => {
    const t = deps({ readAuthTypes: () => ({ opencode: "api_key", "opencode-2": "oauth" }) });
    expect(registerCachedAliases(t.deps)).toEqual(["opencode-2"]);
    const config = t.registered[0].config as {
      name: string;
      oauth?: { name: string; login: () => Promise<never>; getApiKey: (c: { access: string }) => string };
    };
    expect(config.oauth).toBeDefined();
    expect(config.oauth!.name).toBe("opencode (2)");
    expect(config.oauth!.getApiKey({ access: "access-token" })).toBe("access-token");
    // The stub carries no credential material of its own.
    expect(JSON.stringify(config)).not.toContain("access-token");
  });

  it("leaves api_key-typed aliases without an oauth block", () => {
    const t = deps({ readAuthTypes: () => ({ opencode: "api_key", "opencode-2": "api_key" }) });
    expect(registerCachedAliases(t.deps)).toEqual(["opencode-2"]);
    const config = t.registered[0].config as Record<string, unknown>;
    expect("oauth" in config).toBe(false);
  });

  it("registers without the stub when readAuthTypes is absent or throws", () => {
    const absent = deps();
    expect(registerCachedAliases(absent.deps)).toEqual(["opencode-2"]);
    expect("oauth" in (absent.registered[0].config as Record<string, unknown>)).toBe(false);

    const throwing = deps({
      readAuthTypes: () => {
        throw new SyntaxError("bad auth.json");
      },
    });
    expect(registerCachedAliases(throwing.deps)).toEqual(["opencode-2"]);
    expect("oauth" in (throwing.registered[0].config as Record<string, unknown>)).toBe(false);
    expect(throwing.warnings).toEqual([]);
  });
});

describe("native alias marker (§3c)", () => {
  it("marks, reports and forgets alias ids per runtime", () => {
    const runtime = {};
    expect(isNativeAlias(runtime, "probe-1")).toBe(false);
    markNativeAlias(runtime, "probe-1");
    expect(isNativeAlias(runtime, "probe-1")).toBe(true);
    forgetNativeAlias(runtime, "probe-1");
    expect(isNativeAlias(runtime, "probe-1")).toBe(false);
  });

  it("is scoped to the runtime object: another runtime has no natives", () => {
    const runtimeA = {};
    const runtimeB = {};
    markNativeAlias(runtimeA, "probe-scoped");
    expect(isNativeAlias(runtimeA, "probe-scoped")).toBe(true);
    expect(isNativeAlias(runtimeB, "probe-scoped")).toBe(false);
    forgetNativeAlias(runtimeA, "probe-scoped");
  });

  it("stores the ids ON the runtime under Symbol.for, so a re-evaluated module still sees them", () => {
    const runtime = {} as Record<symbol, unknown>;
    markNativeAlias(runtime, "probe-2");
    const store = runtime[Symbol.for("pi-fallback-provider.native-alias-ids")];
    expect(store).toBeInstanceOf(Set);
    expect((store as Set<string>).has("probe-2")).toBe(true);
    forgetNativeAlias(runtime as object, "probe-2");
    expect((store as Set<string>).has("probe-2")).toBe(false);
  });
});

describe("Phase-1 skip decision (§3c runtime reuse)", () => {
  // The tracker is globalThis-shared, so each test drives it back to a clean
  // slate: untrack until no runtime is candidate anymore.
  function resetTracker() {
    for (let i = 0; i < 8; i += 1) untrackSessionRuntime("new");
  }

  it("registers into a fresh runtime after a /new transition, even though runtime A has natives", () => {
    // The review scenario: natives were registered into runtime A, the user
    // starts a /new session, pi builds a FRESH runtime B — Phase 1 must NOT
    // skip, or enabledModels entries for the alias fail to resolve.
    resetTracker();
    const runtimeA = {};
    trackSessionRuntime(runtimeA);
    markNativeAlias(runtimeA, "opencode-2");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(true);
    untrackSessionRuntime("new");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(false);
    resetTracker();
  });

  it("still skips across a /reload transition, which reuses the runtime", () => {
    resetTracker();
    const runtime = {};
    trackSessionRuntime(runtime);
    markNativeAlias(runtime, "opencode-2");
    untrackSessionRuntime("reload");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(true);
    resetTracker();
  });

  it("skips while any session is live, even after another session ended without reload", () => {
    // A child session ending while its parent lives must not clear the
    // runtime the parent still uses (both share it).
    resetTracker();
    const runtime = {};
    trackSessionRuntime(runtime);
    trackSessionRuntime(runtime);
    markNativeAlias(runtime, "opencode-2");
    untrackSessionRuntime("quit");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(true);
    untrackSessionRuntime("quit");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(false);
    resetTracker();
  });

  it("never skips when nothing was tracked (startup, unreachable internals)", () => {
    resetTracker();
    expect(shouldSkipNativePhase1("opencode-2")).toBe(false);
  });

  it("re-registers after the runtime was forgotten entirely", () => {
    resetTracker();
    const runtime = {};
    trackSessionRuntime(runtime);
    markNativeAlias(runtime, "opencode-2");
    forgetNativeAlias(runtime, "opencode-2");
    expect(shouldSkipNativePhase1("opencode-2")).toBe(false);
    resetTracker();
  });
});

describe("registerCachedAliases skips live native clones", () => {
  const cached: Record<string, AliasCacheEntry> = {
    "opencode-2": { base: "opencode", account: "2", models: [] },
    "opencode-3": { base: "opencode", account: "3", models: [] },
  };

  function deps(overrides: Partial<Phase1Deps> = {}) {
    const registered: string[] = [];
    const debugs: string[] = [];
    return {
      registered,
      debugs,
      deps: {
        readCache: () => structuredClone(cached),
        readAuthKeys: () => ["opencode", "opencode-2", "opencode-3"],
        readSection: () => undefined,
        register: (aliasId: string) => registered.push(aliasId),
        warn: () => {},
        debug: (m: string) => debugs.push(m),
        ...overrides,
      } as Phase1Deps,
    };
  }

  it("keeps Phase 2's native clone instead of overwriting it with the cached config", () => {
    // A reused runtime (/reload, in-process child) still holds the native
    // clone, and registerProvider(id, config) would delete it (taking OAuth
    // with it).
    const t = deps({ isNative: (aliasId: string) => aliasId === "opencode-2" });
    expect(registerCachedAliases(t.deps)).toEqual(["opencode-3"]);
    expect(t.registered).toEqual(["opencode-3"]);
    expect(t.debugs).toEqual([expect.stringContaining("Keeping the live native clone of \"opencode-2\"")]);
  });

  it("still registers everything when no clone is marked", () => {
    const t = deps({ isNative: () => false });
    expect(registerCachedAliases(t.deps)).toEqual(["opencode-2", "opencode-3"]);
  });
});

describe("syncAliases (Phase 2)", () => {
  const liveModels = [
    {
      id: "model-a",
      name: "Model A",
      api: "anthropic-messages",
      baseUrl: "https://api.example.com",
      provider: "opencode",
      reasoning: false,
      input: ["text"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 8192,
      promptCache: { short: 300, long: 3600 },
      inputLimits: { maxRequestBytes: 33554432 },
    },
  ];

  function deps(overrides: Partial<SyncAliasesDeps> = {}) {
    const registered: Array<{ aliasId: string; config: unknown }> = [];
    const warnings: string[] = [];
    let written: Record<string, unknown> | undefined;
    return {
      registered,
      warnings,
      get written() {
        return written;
      },
      deps: {
        readAuthKeys: () => ["opencode", "opencode-2", "opencode-2-work", "opencode-personal"],
        getBaseModels: (base: string) => (base === "opencode" ? structuredClone(liveModels) : []),
        readSection: () => undefined,
        register: (aliasId: string, config: unknown) => {
          registered.push({ aliasId, config });
        },
        writeCache: (aliases: Record<string, unknown>) => {
          written = aliases;
        },
        warn: (m: string) => warnings.push(m),
        ...overrides,
      } as SyncAliasesDeps,
    };
  }

  it("clones live models per sibling, skips non-numeric suffixes, writes cache", () => {
    const t = deps();
    const result = syncAliases(t.deps);
    expect(result).toEqual({ registered: ["opencode-2", "opencode-2-work"], skipped: [], aborted: false, cacheWriteFailed: false });
    expect(t.registered.map((r) => r.aliasId)).toEqual(["opencode-2", "opencode-2-work"]);
    const config = t.registered[0].config as { name: string; models: Array<Record<string, unknown>> };
    expect(config.name).toBe("opencode (2)");
    expect(config.models).toHaveLength(1);
    expect(config.models[0].promptCache).toEqual({ short: 300, long: 3600 });
    expect(config.models[0].inputLimits).toEqual({ maxRequestBytes: 33554432 });
    expect(JSON.stringify(t.registered)).not.toContain("apiKey");
    expect(Object.keys(t.written ?? {}).sort()).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.warnings).toEqual([]);
  });

  it("aborts with warn (no register, no cache write) on malformed auth.json", () => {
    let wrote = false;
    const t = deps({
      readAuthKeys: () => {
        throw new SyntaxError("Unexpected token");
      },
      writeCache: () => {
        wrote = true;
      },
    });
    const result = syncAliases(t.deps);
    expect(result.aborted).toBe(true);
    expect(t.registered).toEqual([]);
    expect(wrote).toBe(false);
    expect(t.warnings).toHaveLength(1);
  });

  it("warn-and-skips unknown-base aliases without touching the cache for them", () => {
    const t = deps({ getBaseModels: () => [] });
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual([]);
    expect(result.skipped).toEqual(["opencode-2", "opencode-2-work"]);
    expect(result.aborted).toBe(false);
    expect(t.warnings).toHaveLength(1);
    expect(t.written).toEqual({});
  });

  it("skips a failing alias registration and continues with the rest", () => {
    const seen: string[] = [];
    const t2 = deps({
      register: (aliasId: string) => {
        if (aliasId === "opencode-2") throw new Error("validation boom");
        seen.push(aliasId);
      },
    });
    const result = syncAliases(t2.deps);
    expect(result.registered).toEqual(["opencode-2-work"]);
    expect(result.skipped).toEqual(["opencode-2"]);
    expect(seen).toEqual(["opencode-2-work"]);
    expect(Object.keys(t2.written ?? {})).toEqual(["opencode-2-work"]);
    expect(t2.warnings).toHaveLength(1);
  });
});

describe("buildNativeAliasProvider", () => {
  function liveCatalog(): Array<Model<Api>> {
    const a = fakeModel("opencode", "model-a");
    a.name = "Model A";
    const b = fakeModel("opencode", "model-b");
    b.name = "Model B";
    return [a, b];
  }

  it("clones the id and names the provider after the base's DISPLAY name (#39)", () => {
    const clone = buildNativeAliasProvider(fakeNativeProvider("opencode", liveCatalog()), "opencode-2");
    expect(clone.id).toBe("opencode-2");
    expect(clone.name).toBe("opencode display (2)");
  });

  it("falls back to the base id when the base has no display name", () => {
    const base = { ...fakeNativeProvider("opencode", liveCatalog()), name: "" } as unknown as Provider;
    expect(buildNativeAliasProvider(base, "opencode-2").name).toBe("opencode (2)");
  });

  it("narrows the clone's auth to the slot's stored credential type (#39)", () => {
    const base = withBothMethods(fakeNativeProvider("anthropic", liveCatalog()));
    const keyClone = buildNativeAliasProvider(base, "anthropic-1-api", { authType: "api_key" });
    expect(Object.keys(keyClone.auth)).toEqual(["apiKey"]);
    expect(keyClone.auth.apiKey).toBe(base.auth.apiKey);
    const oauthClone = buildNativeAliasProvider(base, "anthropic-2", { authType: "oauth" });
    expect(Object.keys(oauthClone.auth)).toEqual(["oauth"]);
    expect(oauthClone.auth.oauth).toBe(base.auth.oauth);
    // The base itself is never mutated.
    expect(Object.keys(base.auth).sort()).toEqual(["apiKey", "oauth"]);
  });

  it("uses the label override in the provider name only", () => {
    const clone = buildNativeAliasProvider(fakeNativeProvider("opencode", liveCatalog()), "opencode-2", {
      label: "work",
    });
    expect(clone.name).toBe("opencode display (work)");
    expect(clone.getModels()[0].name).toBe("Model A");
  });

  it("re-tags models to the alias id and keeps the base model names unchanged (#40)", () => {
    const clone = buildNativeAliasProvider(fakeNativeProvider("opencode", liveCatalog()), "opencode-2-work");
    const models = clone.getModels();
    expect(models.map((m) => m.id)).toEqual(["model-a", "model-b"]);
    expect(models.map((m) => m.provider)).toEqual(["opencode-2-work", "opencode-2-work"]);
    expect(models.map((m) => m.name)).toEqual(["Model A", "Model B"]);
  });

  it("shares the base auth object by identity (OAuth-capable, never copied)", () => {
    const base = fakeNativeProvider("opencode", liveCatalog());
    const clone = buildNativeAliasProvider(base, "opencode-2");
    expect(clone.auth).toBe(base.auth);
  });

  it("drops refreshModels/refreshModelsAuth from the clone without touching the base", () => {
    const base = fakeNativeProvider("opencode", liveCatalog());
    const clone = buildNativeAliasProvider(base, "opencode-2");
    expect("refreshModels" in clone).toBe(false);
    expect("refreshModelsAuth" in clone).toBe(false);
    expect("refreshModels" in base).toBe(true);
    expect("refreshModelsAuth" in base).toBe(true);
  });

  it("does not mutate the base provider or its catalog models", () => {
    const base = fakeNativeProvider("opencode", liveCatalog());
    buildNativeAliasProvider(base, "opencode-2");
    expect(base.id).toBe("opencode");
    expect(base.name).toBe("opencode display");
    expect(base.getModels().map((m) => m.provider)).toEqual(["opencode", "opencode"]);
    expect(base.getModels().map((m) => m.name)).toEqual(["Model A", "Model B"]);
  });

  it("reflects later base catalog changes (live-following, not a snapshot)", () => {
    const catalog = liveCatalog();
    const clone = buildNativeAliasProvider(fakeNativeProvider("opencode", catalog), "opencode-2");
    expect(clone.getModels()).toHaveLength(2);
    const c = fakeModel("opencode", "model-c");
    c.name = "Model C";
    catalog.push(c);
    const models = clone.getModels();
    expect(models).toHaveLength(3);
    expect(models[2].provider).toBe("opencode-2");
    expect(models[2].name).toBe("Model C");
  });

  it("re-tags getAllModels when the base has it, omits it otherwise", () => {
    const withAll = buildNativeAliasProvider(
      fakeNativeProvider("opencode", liveCatalog(), { getAllModels: true }),
      "opencode-2",
    );
    const all = withAll.getAllModels?.() ?? [];
    expect(all.map((m) => m.provider)).toEqual(["opencode-2", "opencode-2"]);
    expect(all.map((m) => m.name)).toEqual(["Model A", "Model B"]);

    const without = buildNativeAliasProvider(fakeNativeProvider("opencode", liveCatalog()), "opencode-2");
    expect("getAllModels" in without).toBe(false);
  });
});

describe("syncAliases native path", () => {
  function liveCatalog(): Array<Model<Api>> {
    const a = fakeModel("opencode", "model-a");
    a.name = "Model A";
    return [a];
  }

  function nativeDeps(overrides: Partial<SyncAliasesDeps> = {}) {
    const legacyRegistered: Array<{ aliasId: string; config: unknown }> = [];
    const nativeRegistered: Array<ReturnType<typeof buildNativeAliasProvider>> = [];
    const warnings: string[] = [];
    let written: Record<string, AliasCacheEntry> | undefined;
    const baseProvider = fakeNativeProvider("opencode", liveCatalog());
    return {
      legacyRegistered,
      nativeRegistered,
      warnings,
      baseProvider,
      get written() {
        return written;
      },
      deps: {
        readAuthKeys: () => ["opencode", "opencode-2", "opencode-2-work"],
        getBaseModels: (base: string) => (base === "opencode" ? structuredClone(liveCatalog()) : []),
        getBaseProvider: (base: string) => (base === "opencode" ? baseProvider : undefined),
        readSection: () => undefined,
        register: (aliasId: string, config: unknown) => {
          legacyRegistered.push({ aliasId, config });
        },
        registerNative: (provider) => {
          nativeRegistered.push(provider);
        },
        writeCache: (aliases: Record<string, AliasCacheEntry>) => {
          written = aliases;
        },
        warn: (m: string) => warnings.push(m),
        ...overrides,
      } as SyncAliasesDeps,
    };
  }

  it("registers native clones (auth identity, retagged+renamed) instead of legacy configs", () => {
    const t = nativeDeps();
    const result = syncAliases(t.deps);
    expect(result).toEqual({ registered: ["opencode-2", "opencode-2-work"], skipped: [], aborted: false, cacheWriteFailed: false });
    expect(t.legacyRegistered).toEqual([]);
    expect(t.nativeRegistered.map((p) => p.id)).toEqual(["opencode-2", "opencode-2-work"]);
    const provider = t.nativeRegistered[0];
    expect(provider.name).toBe("opencode display (2)");
    // No credential types read → the base auth is kept unchanged.
    expect(provider.auth).toBe(t.baseProvider.auth);
    expect("refreshModels" in provider).toBe(false);
    expect(provider.getModels()[0].provider).toBe("opencode-2");
    expect(provider.getModels()[0].name).toBe("Model A");
    expect(t.warnings).toEqual([]);
  });

  it("writes the cache with the alias's models under their original names (#40)", () => {
    const t = nativeDeps();
    syncAliases(t.deps);
    expect(Object.keys(t.written ?? {}).sort()).toEqual(["opencode-2", "opencode-2-work"]);
    const entry = (t.written ?? {})["opencode-2"];
    expect(entry.base).toBe("opencode");
    expect(entry.account).toBe("2");
    expect(entry.models).toHaveLength(1);
    expect(entry.models[0].id).toBe("model-a");
    expect(entry.models[0].name).toBe("Model A");
  });

  it("keeps the legacy path when the base provider does not resolve", () => {
    const t = nativeDeps({ getBaseProvider: () => undefined });
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.nativeRegistered).toEqual([]);
    expect(t.legacyRegistered.map((r) => r.aliasId)).toEqual(["opencode-2", "opencode-2-work"]);
    // Legacy registrations and cache entries keep the base model names.
    const config = t.legacyRegistered[0].config as { models: Array<{ name: string }> };
    expect(config.models[0].name).toBe("Model A");
    expect((t.written ?? {})["opencode-2"].models[0].name).toBe("Model A");
  });

  it("falls back to legacy with a warn when getBaseProvider throws (sync not aborted)", () => {
    const t = nativeDeps({
      getBaseProvider: () => {
        throw new Error("registry boom");
      },
    });
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.nativeRegistered).toEqual([]);
    expect(t.legacyRegistered.map((r) => r.aliasId)).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.warnings).toHaveLength(1);
    expect(Object.keys(t.written ?? {}).sort()).toEqual(["opencode-2", "opencode-2-work"]);
  });

  it("keeps the legacy path when registerNative is absent (older pi)", () => {
    const t = nativeDeps();
    delete t.deps.registerNative;
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.nativeRegistered).toEqual([]);
    expect(t.legacyRegistered.map((r) => r.aliasId)).toEqual(["opencode-2", "opencode-2-work"]);
    expect(Object.keys(t.written ?? {}).sort()).toEqual(["opencode-2", "opencode-2-work"]);
  });

  it("registers a native clone even when the base catalog is still empty", () => {
    // A dynamic provider (copilot, radius) has no models before its first
    // fetch. Skipping it left the Phase-1 stub live, and that stub can only
    // reject token refresh -- so the native clone must be registered anyway.
    const baseProvider = fakeNativeProvider("radius", []);
    const t = nativeDeps({
      getBaseProvider: () => baseProvider,
      getBaseModels: () => [],
    });
    let baseModelsAsked = false;
    const deps = { ...t.deps, getBaseModels: () => ((baseModelsAsked = true), []) } as SyncAliasesDeps;
    const result = syncAliases(deps);
    expect(result).toEqual({ registered: ["opencode-2", "opencode-2-work"], skipped: [], aborted: false, cacheWriteFailed: false });
    expect(t.legacyRegistered).toEqual([]);
    expect(t.nativeRegistered.map((p) => p.id)).toEqual(["opencode-2", "opencode-2-work"]);
    expect(baseModelsAsked).toBe(false);
    // The cache follows the base later, because getModels closes over it.
    expect(t.written?.["opencode-2"].models).toEqual([]);
    expect(t.warnings).toEqual([]);
  });

  it("drops the Phase-1 registration when the legacy path has no base catalog", () => {
    const unregistered: string[] = [];
    const t = nativeDeps({
      getBaseProvider: () => undefined,
      getBaseModels: () => [],
      unregister: (aliasId) => unregistered.push(aliasId),
    });
    const result = syncAliases(t.deps);
    expect(result).toEqual({ registered: [], skipped: ["opencode-2", "opencode-2-work"], aborted: false, cacheWriteFailed: false });
    expect(unregistered).toEqual(["opencode-2", "opencode-2-work"]);
    expect(t.legacyRegistered).toEqual([]);
    expect(t.warnings).toHaveLength(1);
  });

  it("a failing native registration does not stop the other aliases", () => {
    const seen: string[] = [];
    const t = nativeDeps({
      registerNative: (provider) => {
        if (provider.id === "opencode-2") throw new Error("validation boom");
        seen.push(provider.id);
      },
    });
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual(["opencode-2-work"]);
    expect(result.skipped).toEqual(["opencode-2"]);
    expect(seen).toEqual(["opencode-2-work"]);
    expect(Object.keys(t.written ?? {})).toEqual(["opencode-2-work"]);
    expect(t.warnings).toHaveLength(1);
  });
});

describe("syncAliases stale alias pruning", () => {
  function cleanup(overrides: Partial<SyncAliasesDeps> = {}) {
    const unregistered: string[] = [];
    const warnings: string[] = [];
    let written: Record<string, AliasCacheEntry> | undefined;
    const deps = {
      readAuthKeys: () => ["opencode", "opencode-2"],
      getBaseModels: () => [fakeModel("opencode", "model-a")],
      readSection: () => undefined,
      register: () => {},
      unregister: (aliasId: string) => unregistered.push(aliasId),
      readPreviousAliasIds: () => ["opencode-2", "opencode-3", "opencode-4-work"],
      writeCache: (aliases: Record<string, AliasCacheEntry>) => {
        written = aliases;
      },
      warn: (m: string) => warnings.push(m),
      ...overrides,
    } as SyncAliasesDeps;
    return {
      unregistered,
      warnings,
      get written() {
        return written;
      },
      deps,
    };
  }

  it("unregisters ids cached before that have no auth.json slot now", () => {
    const t = cleanup();
    syncAliases(t.deps);
    expect(t.unregistered).toEqual(["opencode-3", "opencode-4-work"]);
    expect(Object.keys(t.written ?? {}).sort()).toEqual(["opencode-2"]);
  });

  it("never prunes an id still in auth.json, even when its registration failed", () => {
    const t = cleanup({
      register: () => {
        throw new Error("registration boom");
      },
      readPreviousAliasIds: () => ["opencode-2"],
    });
    const result = syncAliases(t.deps);
    expect(result.skipped).toEqual(["opencode-2"]);
    // Pruning is for slots deleted from auth.json only: a registration that
    // failed now may succeed on the next session_start.
    expect(t.unregistered).toEqual([]);
  });

  it("keeps syncing when unregistering a stale id throws", () => {
    const t = cleanup({
      unregister: () => {
        throw new Error("runner gone");
      },
    });
    const result = syncAliases(t.deps);
    expect(result.aborted).toBe(false);
    expect(result.registered).toEqual(["opencode-2"]);
    expect(t.warnings).toHaveLength(2);
    for (const warning of t.warnings) {
      expect(warning).toContain("Could not unregister stale alias");
    }
  });

  it("ignores an unreadable previous cache", () => {
    const t = cleanup({
      readPreviousAliasIds: () => {
        throw new Error("ENOENT");
      },
    });
    const result = syncAliases(t.deps);
    expect(result.registered).toEqual(["opencode-2"]);
    expect(t.unregistered).toEqual([]);
  });
});

describe("type derivation from pi's Model<Api>", () => {
  // These `@ts-expect-error` directives are the pin: if CloneSourceModel or
  // AliasModelDef ever revert to a hand-written mirror with an index
  // signature, the illegal assignments below become legal, the directives go
  // unused, and `pnpm check` fails. The runtime assertions are deliberately
  // trivial — the compile-time checks are the test.
  it("pins the derived types: pi-typed fields are checked, provider/headers omitted", () => {
    const base = fauxCatalog();
    // @ts-expect-error `inputLimits` is pi's ModelInputLimits, not an arbitrary record
    base[0].inputLimits = { nope: true };
    // @ts-expect-error `thinkingLevelMap` values are string | null
    base[0].thinkingLevelMap = { high: { nested: true } };
    // @ts-expect-error cost tiers need inputTokensAbove plus the four rates
    base[0].cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers: [{ ghi: 1 }] };
    // @ts-expect-error `compat` is pi's closed compat union
    base[0].compat = { foo: "bar" };
    // @ts-expect-error `provider` is omitted from AliasModelDef (pi's composer sets it)
    const alias: AliasModelDef = { ...base[0], provider: "opencode" };
    // @ts-expect-error `input` is pi's ModelInputModality[], not an arbitrary string[]
    const invalidInput: AliasModelDef = { ...base[0], input: ["video", "smell"] };
    const { provider: _provider, headers: _headers, ...withoutProvider } = base[0];
    // @ts-expect-error CloneSourceModel keeps pi's required `provider`
    const missingProvider: CloneSourceModel = withoutProvider;
    // @ts-expect-error `headers` is omitted from AliasModelDef alongside `provider`
    const withHeaders: AliasModelDef = { ...base[0], headers: { "x-a": "1" } };
    expect(alias).toBeDefined();
    expect(invalidInput).toBeDefined();
    expect(missingProvider).toBeDefined();
    expect(withHeaders).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// #39: one login method per alias clone
// ---------------------------------------------------------------------------

function withBothMethods(base: Provider): Provider {
  return {
    ...base,
    auth: {
      apiKey: base.auth.apiKey,
      oauth: { name: "fake subscription" } as unknown as NonNullable<Provider["auth"]["oauth"]>,
    },
  } as Provider;
}

describe("aliasAuthFor", () => {
  const base = withBothMethods(fakeNativeProvider("anthropic", [fakeModel("anthropic", "m")]));

  it("keeps only the API-key method for an api_key slot, by identity", () => {
    const auth = aliasAuthFor(base.auth, "api_key");
    expect(auth).toEqual({ apiKey: base.auth.apiKey });
    expect(auth.apiKey).toBe(base.auth.apiKey);
  });

  it("keeps only the OAuth method for an oauth slot, by identity", () => {
    const auth = aliasAuthFor(base.auth, "oauth");
    expect(auth).toEqual({ oauth: base.auth.oauth });
    expect(auth.oauth).toBe(base.auth.oauth);
  });

  it("keeps the base auth unchanged for an unknown or missing type", () => {
    expect(aliasAuthFor(base.auth, undefined)).toBe(base.auth);
    expect(aliasAuthFor(base.auth, "something-new")).toBe(base.auth);
  });

  it("never narrows to a method the base does not offer (no empty auth)", () => {
    const keyOnly = fakeNativeProvider("mistral", [fakeModel("mistral", "m")]);
    expect(aliasAuthFor(keyOnly.auth, "oauth")).toBe(keyOnly.auth);
  });
});

describe("syncAliases narrows native clones by stored credential type (#39)", () => {
  function run(readAuthTypes: SyncAliasesDeps["readAuthTypes"]) {
    const base = withBothMethods(fakeNativeProvider("anthropic", [fakeModel("anthropic", "m")]));
    const nativeRegistered: Provider[] = [];
    const deps: SyncAliasesDeps = {
      readAuthKeys: () => ["anthropic", "anthropic-1-api", "anthropic-2"],
      readAuthTypes,
      getBaseModels: () => [],
      readSection: () => undefined,
      register: () => {
        throw new Error("legacy path must not run");
      },
      getBaseProvider: (id) => (id === "anthropic" ? base : undefined),
      registerNative: (provider) => {
        nativeRegistered.push(provider);
      },
      writeCache: () => {},
    };
    syncAliases(deps);
    return { base, byId: new Map(nativeRegistered.map((p) => [p.id, p])) };
  }

  it("lists an API-key account only under API keys and a subscription only under accounts", () => {
    const { base, byId } = run(() => ({ anthropic: "oauth", "anthropic-1-api": "api_key", "anthropic-2": "oauth" }));
    expect(byId.get("anthropic-1-api")!.auth).toEqual({ apiKey: base.auth.apiKey });
    expect(byId.get("anthropic-2")!.auth).toEqual({ oauth: base.auth.oauth });
  });

  it("keeps the base auth when the credential types cannot be read", () => {
    const { base, byId } = run(() => {
      throw new Error("EACCES");
    });
    expect(byId.get("anthropic-1-api")!.auth).toBe(base.auth);
    expect(byId.get("anthropic-2")!.auth).toBe(base.auth);
  });
});

