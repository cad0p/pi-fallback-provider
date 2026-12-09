/**
 * Phase-2 fingerprint skip — wiring tests driven through the real factory
 * (index.ts), a fake ExtensionAPI and a real temp agent dir, plus the
 * content-addressed writeAliasCache unit tests.
 *
 * The fingerprint exists because every session_start — every pi-subagents
 * child sharing the parent's runtime included — re-registered every alias
 * clone into the same runtime, and each registration rebuilds pi's whole
 * model snapshot. With unchanged inputs the sync must be skipped entirely;
 * any changed input must re-run it. The owner's rule: one more alias
 * appearing (a new auth.json key) is a change, and it MUST re-sync.
 *
 * Nothing outside a temp agent dir is read or written.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piFallbackProvider from "./index";
import { PHASE2_RUNTIME_KEY, readAliasCache, writeAliasCache } from "./aliases";
import type { AliasCacheEntry } from "./aliases";
import { fakeModel } from "./test-fakes";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Native base provider: the catalog array is captured by reference, so a
 * test can push a model later and observe the fingerprint change. */
function baseProvider(id: string, catalog: Array<Model<Api>>): Provider {
  return {
    id,
    name: `${id} display`,
    baseUrl: "http://localhost:1",
    auth: {
      apiKey: { name: `${id} API key`, resolve: async () => undefined },
    },
    getModels: () => catalog,
    stream: () => {
      throw new Error("stream not implemented");
    },
    streamSimple: () => {
      throw new Error("streamSimple not implemented");
    },
  } as unknown as Provider;
}

interface FakeRuntime {
  /** The composed catalog — what pi's getProvider resolves (natives AND legacy-composed). */
  providers: Map<string, Provider>;
  /**
   * pi's nativeExtensionProviders: ONLY native registrations. pi's legacy
   * `registerProvider(id, config)` deletes the native entry for the id while
   * the composed catalog keeps resolving it — the overwrite the gate must catch.
   */
  nativeExtensionProviders: Map<string, Provider>;
  getProvider: (id: string) => Provider | undefined;
  login: (...args: unknown[]) => Promise<unknown>;
}

function fakeRuntime(baseCatalogs: Record<string, Array<Model<Api>>>): FakeRuntime {
  const providers = new Map<string, Provider>();
  for (const [id, catalog] of Object.entries(baseCatalogs)) providers.set(id, baseProvider(id, catalog));
  return {
    providers,
    nativeExtensionProviders: new Map<string, Provider>(),
    getProvider: (id) => providers.get(id),
    login: async () => ({ type: "api_key" }),
  };
}

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;

interface FakePi {
  handlers: Map<string, Handler[]>;
  commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  /** Every provider id pi.registerProvider received, native or config. */
  registered: string[];
  unregistered: string[];
  /** Extra hook inside registerProvider (test 13 mutates auth.json here). */
  onRegister: (() => void) | undefined;
  api: unknown;
}

function fakePi(runtime: FakeRuntime): FakePi {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const registered: string[] = [];
  const unregistered: string[] = [];
  const state: FakePi = {
    handlers,
    commands,
    registered,
    unregistered,
    onRegister: undefined,
    api: {
      on: (event: string, handler: Handler) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerProvider: (providerOrId: Provider | string, config?: { models?: Array<Model<Api>> }) => {
        if (typeof providerOrId === "string") {
          // Legacy ProviderConfig path: pi composes a provider whose catalog
          // is the config's models, re-tagged to the alias id — and DELETES
          // the native registration for the id (model-runtime.js:710).
          const id = providerOrId;
          const models = (config?.models ?? []).map((m) => ({ ...m, provider: id }));
          runtime.nativeExtensionProviders.delete(id);
          runtime.providers.set(id, baseProvider(id, models as Array<Model<Api>>));
          registered.push(id);
        } else {
          runtime.nativeExtensionProviders.set(providerOrId.id, providerOrId);
          runtime.providers.set(providerOrId.id, providerOrId);
          registered.push(providerOrId.id);
        }
        state.onRegister?.();
      },
      unregisterProvider: (id: string) => {
        unregistered.push(id);
        runtime.nativeExtensionProviders.delete(id);
        runtime.providers.delete(id);
      },
      registerCommand: (name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, spec);
      },
      setModel: async () => true,
      setThinkingLevel: () => {},
      events: { emit: () => {}, on: () => () => {} },
    },
  };
  return state;
}

/** The slice of ctx the session_start path touches, cast at the boundary.
 * legacy: a pi without getProvider — the legacy registration path. */
function fakeCtx(runtime: FakeRuntime, opts?: { legacy?: boolean }): ExtensionContext {
  const legacy = opts?.legacy === true;
  return {
    hasUI: false,
    mode: "print",
    cwd: "/tmp",
    model: undefined,
    scopedModels: [],
    modelRegistry: {
      runtime,
      getAll: () =>
        [...runtime.providers.values()].flatMap((p) => {
          try {
            return p.getModels();
          } catch {
            return [];
          }
        }),
      ...(legacy
        ? {}
        : {
            getProvider: (id: string) => runtime.getProvider(id),
            getRegisteredNativeProvider: (id: string) => runtime.nativeExtensionProviders.get(id),
          }),
      find: () => undefined,
    },
    ui: { notify: () => {} },
    sessionManager: {},
    isIdle: () => true,
    isProjectTrusted: () => true,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
  } as unknown as ExtensionContext;
}

async function fire(pi: FakePi, event: string, ctx: ExtensionContext, payload: unknown = {}): Promise<void> {
  for (const handler of pi.handlers.get(event) ?? []) await handler(payload, ctx);
}

// ---------------------------------------------------------------------------
// Fixture scaffolding
// ---------------------------------------------------------------------------

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-fallback-phase2-key-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

function writeAuth(entries: Record<string, { type: string; key: string }>): void {
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(entries));
}

function twoAccountAuth(): Record<string, { type: string; key: string }> {
  return {
    anthropic: { type: "api_key", key: "dummy" },
    "anthropic-2": { type: "api_key", key: "dummy2" },
  };
}

function catalog(): Array<Model<Api>> {
  return [fakeModel("anthropic", "claude-sonnet-4")];
}

interface Harness {
  runtime: FakeRuntime;
  pi: FakePi;
  ctx: ExtensionContext;
  models: Array<Model<Api>>;
}

/** Factory + one runtime with one base (anthropic) and a live catalog. */
function harness(): Harness {
  const models = catalog();
  const runtime = fakeRuntime({ anthropic: models });
  const pi = fakePi(runtime);
  piFallbackProvider(pi.api as never);
  const ctx = fakeCtx(runtime);
  return { runtime, pi, ctx, models };
}

async function sessionStart(h: Harness): Promise<void> {
  await fire(h.pi, "session_start", h.ctx, { type: "session_start", reason: "startup" });
}

/**
 * Bring a runtime to the converged state: the first sync creates the cache
 * file, so the key it stores carries the PRE-write stat (the key is computed
 * before the sync, by design); exactly one more full sync lets the cache-stat
 * component catch up — the "at worst one extra sync" the design accepts.
 * From the third session on, an unchanged world skips.
 */
async function converge(h: Harness): Promise<void> {
  writeAuth(twoAccountAuth());
  await sessionStart(h);
  expect(h.pi.registered).toContain("anthropic-2");
  await sessionStart(h);
  expect(h.pi.registered).toContain("anthropic-2");
  expect((h.runtime as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeTypeOf("string");
  h.pi.registered.length = 0;
  h.pi.unregistered.length = 0;
}

function cacheStatKey(): string {
  try {
    const st = statSync(join(agentDir, "pi-fallback-alias-models.json"), { bigint: true });
    return `${st.ino}.${st.mtimeNs}.${st.size}`;
  } catch {
    return "absent";
  }
}

// ---------------------------------------------------------------------------
// 1. Unchanged inputs → the sync is skipped entirely
// ---------------------------------------------------------------------------

describe("phase-2 fingerprint skip", () => {
  it("skips the second session_start on the same runtime when nothing changed", async () => {
    const h = harness();
    await converge(h);
    const cacheBefore = cacheStatKey();

    await sessionStart(h);

    expect(h.pi.registered).toEqual([]);
    expect(h.pi.unregistered).toEqual([]);
    expect(cacheStatKey()).toBe(cacheBefore);
  });

  // -------------------------------------------------------------------------
  // 2. MANDATORY: a new alias appearing re-syncs (the owner's "one more alias")
  // -------------------------------------------------------------------------
  it("re-syncs when a new alias appears in auth.json, registering and caching it", async () => {
    const h = harness();
    await converge(h);
    writeAuth({
      ...twoAccountAuth(),
      "anthropic-3": { type: "api_key", key: "dummy3" },
    });

    await sessionStart(h);

    expect(h.pi.registered).toContain("anthropic-3");
    expect(h.pi.registered).toContain("anthropic-2");
    expect(h.runtime.providers.has("anthropic-3")).toBe(true);
    const cache = readAliasCache(agentDir);
    expect(Object.keys(cache)).toContain("anthropic-3");
    // The cache content changed, so its stat changed: exactly one convergence
    // sync (the key is stored pre-sync, by design) and then the world skips.
    h.pi.registered.length = 0;
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    h.pi.registered.length = 0;
    await sessionStart(h);
    expect(h.pi.registered).toEqual([]);
  });

  // 3. An alias removed from auth.json re-syncs and unregisters the stale clone.
  it("re-syncs when an alias disappears, unregistering the stale clone", async () => {
    const h = harness();
    writeAuth({
      ...twoAccountAuth(),
      "anthropic-3": { type: "api_key", key: "dummy3" },
    });
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-3");
    // Converge fully: the first sync created the cache file, so one more
    // no-write sync lets the cache-stat key component catch up — otherwise
    // the removal round below syncs for the wrong reason and the test cannot
    // tell a missing auth-keys component from a correct fingerprint.
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-3");
    h.pi.registered.length = 0;
    h.pi.unregistered.length = 0;
    // Guard the guard: converged now, an unchanged session must skip.
    await sessionStart(h);
    expect(h.pi.registered).toEqual([]);

    writeAuth(twoAccountAuth());
    await sessionStart(h);

    expect(h.pi.registered.length).toBeGreaterThan(0);
    expect(h.pi.unregistered).toContain("anthropic-3");
    expect(h.runtime.providers.has("anthropic-3")).toBe(false);
  });

  // 4. A credential-type change re-syncs (the clone's auth narrowing depends on it).
  it("re-syncs when a credential type changes", async () => {
    const h = harness();
    await converge(h);
    writeAuth({
      anthropic: { type: "api_key", key: "dummy" },
      "anthropic-2": { type: "oauth", key: "dummy2" },
    });

    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
  });

  // 5. models.json byte changes re-sync (legacy inheritance + pi's composition).
  it("re-syncs when models.json bytes change", async () => {
    const h = harness();
    await converge(h);
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { anthropic: {} } }));

    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
  });

  // 6. A base catalog gaining a model re-syncs, and the cache picks the model up.
  it("re-syncs when the base catalog gains a model id, caching the new model", async () => {
    const h = harness();
    await converge(h);
    h.models.push(fakeModel("anthropic", "claude-opus-4"));

    await sessionStart(h);

    expect(h.pi.registered).toContain("anthropic-2");
    const cache = readAliasCache(agentDir);
    expect(cache["anthropic-2"].models.map((m) => m.id)).toContain("claude-opus-4");
  });

  // 7. An externally unregistered clone re-syncs (the file inputs never change).
  it("re-syncs when a clone is unregistered externally", async () => {
    const h = harness();
    await converge(h);
    // pi.unregisterProvider by another extension / pi itself: the provider is
    // gone but this extension's native marker is not cleared by someone
    // else's unregister — the gate must catch it through getProvider alone.
    h.runtime.providers.delete("anthropic-2");

    await sessionStart(h);

    expect(h.pi.registered).toContain("anthropic-2");
    expect(h.runtime.providers.has("anthropic-2")).toBe(true);
  });

  // 7b. A legacy overwrite of the clone — pi's registerProvider(id, config)
  // deletes the native entry while the composed catalog keeps resolving —
  // forces the full sync even though the extension's native marker survives.
  // (Review finding F1: marker + getProvider alone cannot tell the overwrite.)
  it("re-syncs when a clone is overwritten by a legacy registration", async () => {
    const h = harness();
    await converge(h);
    // An external/Phase-1 legacy registration over the native clone: pi
    // deletes the native entry but the extension's marker is not pi's to
    // clear — exactly the state the gate must not skip past.
    (h.pi.api as { registerProvider: (id: string, config: unknown) => void }).registerProvider("anthropic-2", { models: [] });
    expect(h.runtime.nativeExtensionProviders.has("anthropic-2")).toBe(false);
    expect(h.runtime.providers.has("anthropic-2")).toBe(true);
    h.pi.registered.length = 0;

    await sessionStart(h);

    expect(h.pi.registered).toContain("anthropic-2");
    expect(h.runtime.nativeExtensionProviders.has("anthropic-2")).toBe(true);
  });

  // 7c. The probe fallback: a registry without getRegisteredNativeProvider
  // reaches into the runtime's nativeExtensionProviders map (pi's real
  // property name) — the overwrite is still caught.
  it("falls back to the runtime native-provider map when the registry lacks the accessor", async () => {
    const h = harness();
    // Strip the typed accessor: the probe must use the runtime map instead.
    const registry = h.ctx.modelRegistry as unknown as Record<string, unknown>;
    delete registry.getRegisteredNativeProvider;
    await converge(h);

    await sessionStart(h);
    expect(h.pi.registered).toEqual([]);

    // Legacy overwrite: still detected through the map fallback alone.
    (h.pi.api as { registerProvider: (id: string, config: unknown) => void }).registerProvider("anthropic-2", { models: [] });
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    expect(h.runtime.nativeExtensionProviders.has("anthropic-2")).toBe(true);
  });

  // 8. A fresh runtime has no key and always syncs once, identical files or not.
  it("syncs on a fresh runtime even with identical files", async () => {
    const h = harness();
    await converge(h);
    // A second runtime in the same process (/new, /resume, /fork): same
    // agentDir, same files, but no key stored on it — and no clones either.
    const models = catalog();
    const runtime2 = fakeRuntime({ anthropic: models });
    const pi2 = fakePi(runtime2);
    piFallbackProvider(pi2.api as never);
    const ctx2 = fakeCtx(runtime2);
    // The factory's Phase 1 registers the cached legacy config (the cache the
    // first runtime wrote exists now) — that is load-time behavior, not the
    // session sync. The session's full sync is what replaces it natively.
    pi2.registered.length = 0;

    await fire(pi2, "session_start", ctx2, { type: "session_start", reason: "startup" });

    expect(pi2.registered).toContain("anthropic-2");
    expect((runtime2 as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeTypeOf("string");
  });

  // 9. A sync that skipped an alias stores no key — the next session retries.
  it("stores no key when the sync skipped an alias, and retries next session", async () => {
    const h = harness();
    writeAuth({
      ...twoAccountAuth(),
      // A slot whose base pi does not know: skipped every sync.
      "unknownbase-2": { type: "api_key", key: "dummy3" },
    });

    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    expect((h.runtime as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeUndefined();

    h.pi.registered.length = 0;
    await sessionStart(h);
    // No key was stored, so the second session syncs again instead of skipping.
    expect(h.pi.registered).toContain("anthropic-2");
  });

  // 9b. A failed cache write is not a successful sync: no key is stored, so
  // the write is retried instead of freezing into a permanent skip. (Review
  // finding: writeCache failure is non-fatal inside syncAliases but must
  // block key storage.)
  it("stores no key when the cache write fails, and retries next session", async () => {
    const h = harness();
    writeAuth(twoAccountAuth());
    // Make the agent dir unwritable: the atomic tmp+rename cannot create its
    // tmp file, so writeAliasCache throws inside the otherwise successful sync.
    chmodSync(agentDir, 0o555);
    try {
      await sessionStart(h);
      expect(h.pi.registered).toContain("anthropic-2");
      expect((h.runtime as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeUndefined();
    } finally {
      chmodSync(agentDir, 0o755);
    }

    // Writable again: the very next session re-syncs (no skip) and now the
    // key lands — proving the failed write did not freeze into a skip.
    h.pi.registered.length = 0;
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    expect((h.runtime as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeTypeOf("string");
  });

  // 10. /fallback-refresh and the post-login refresh always run the full sync.
  it("always syncs on /fallback-refresh and after a login, key or no key", async () => {
    const h = harness();
    await converge(h);

    const refresh = h.pi.commands.get("fallback-refresh");
    expect(refresh).toBeDefined();
    await refresh!.handler("", h.ctx);
    expect(h.pi.registered).toContain("anthropic-2");

    // Post-login: the refresh inside refreshAliasesAfterLogin runs synchronously
    // before the (deferred) hint, through the same full-sync path. A base
    // re-login ("Replace 1") never registers anything itself, so any
    // registration afterwards is the post-login sync ignoring the key.
    h.pi.registered.length = 0;
    const runtimeWithLogin = h.runtime as FakeRuntime & {
      login: (providerId: string, type: string, interaction: unknown) => Promise<unknown>;
    };
    const interaction = {
      prompt: async () => "anthropic",
      notify: () => {},
    };
    // The picker was installed on the runtime at session_start: logging the
    // base in again answers "Replace 1" (the bare slot id) and stores nothing
    // new, but refreshAliasesAfterLogin still re-syncs every alias.
    await runtimeWithLogin.login("anthropic", "api_key", interaction);
    expect(h.pi.registered).toContain("anthropic-2");
  });

  // 13. The key is computed BEFORE the sync: inputs mutated mid-sync re-sync.
  it("re-syncs the next session when auth.json mutates during the sync itself", async () => {
    const h = harness();
    writeAuth(twoAccountAuth());
    let mutated = false;
    h.pi.onRegister = () => {
      if (mutated) return;
      mutated = true;
      writeAuth({
        ...twoAccountAuth(),
        "anthropic-3": { type: "api_key", key: "dummy3" },
      });
    };

    // Session 1: key fingerprints auth WITHOUT anthropic-3; the sync groups
    // the same pre-mutation keys, so anthropic-3 is not registered yet — but
    // the stored key is the pre-mutation one.
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    expect(h.pi.registered).not.toContain("anthropic-3");
    expect((h.runtime as unknown as Record<symbol, unknown>)[PHASE2_RUNTIME_KEY]).toBeTypeOf("string");
    h.pi.registered.length = 0;

    // Session 2: the fingerprint now includes anthropic-3, mismatches the
    // pre-mutation key, and the full sync runs — registering it this time.
    // (Session 1 was this runtime's first sync, so session 2 is also its
    // cache-stat convergence round either way.)
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-3");

    // Session 2 rewrote the cache (anthropic-3 joined): one more convergence
    // sync, then the unchanged world skips.
    h.pi.registered.length = 0;
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-3");
    h.pi.registered.length = 0;
    await sessionStart(h);
    expect(h.pi.registered).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 12. MANDATORY: two runtimes sharing one agentDir never ping-pong the cache
  // -------------------------------------------------------------------------
  it("converges two runtimes sharing one agentDir with at most one cache write", async () => {
    const modelsA = catalog();
    const runtime1 = fakeRuntime({ anthropic: modelsA });
    const pi1 = fakePi(runtime1);
    piFallbackProvider(pi1.api as never);
    const ctx1 = fakeCtx(runtime1);
    const runtime2 = fakeRuntime({ anthropic: catalog() });
    const pi2 = fakePi(runtime2);
    piFallbackProvider(pi2.api as never);
    const ctx2 = fakeCtx(runtime2);
    writeAuth(twoAccountAuth());

    const writes: number[] = [];
    let lastStat = cacheStatKey();
    const skipLike: boolean[] = [];
    for (let i = 0; i < 10; i += 1) {
      const first = i % 2 === 0;
      const pi = first ? pi1 : pi2;
      const ctx = first ? ctx1 : ctx2;
      pi.registered.length = 0;
      await fire(pi, "session_start", ctx, { type: "session_start", reason: "startup" });
      skipLike.push(pi.registered.length === 0);
      const stat = cacheStatKey();
      if (stat !== lastStat) writes.push(i);
      lastStat = stat;
    }

    // The only write in the whole exchange is the very first sync creating
    // the file; after both runtimes hold their key nothing is ever rewritten.
    expect(writes.length).toBeLessThanOrEqual(1);
    expect(writes.every((sessionIndex) => sessionIndex <= 2)).toBe(true);
    // Sessions 3..10 all skip (index 2 is runtime1's convergence sync).
    expect(skipLike.slice(3)).toEqual([true, true, true, true, true, true, true]);
  });
});

// ---------------------------------------------------------------------------
// Legacy pi (no getProvider): the legacy fingerprint/presence paths
// ---------------------------------------------------------------------------

describe("phase-2 fingerprint skip on a legacy pi", () => {
  function legacyHarness(): Harness {
    const models = catalog();
    const runtime = fakeRuntime({ anthropic: models });
    // A legacy pi exposes no getProvider anywhere.
    delete (runtime as Partial<FakeRuntime>).getProvider;
    const pi = fakePi(runtime);
    piFallbackProvider(pi.api as never);
    const ctx = fakeCtx(runtime, { legacy: true });
    return { runtime, pi, ctx, models };
  }

  it("skips unchanged sessions and re-syncs on a new alias", async () => {
    const h = legacyHarness();
    writeAuth(twoAccountAuth());
    // First sync registers the legacy config; convergence round follows.
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
    h.pi.registered.length = 0;

    await sessionStart(h);
    expect(h.pi.registered).toEqual([]);

    writeAuth({
      ...twoAccountAuth(),
      "anthropic-3": { type: "api_key", key: "dummy3" },
    });
    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-3");
  });

  it("re-syncs when a legacy registration disappears from the catalog", async () => {
    const h = legacyHarness();
    writeAuth(twoAccountAuth());
    await sessionStart(h);
    await sessionStart(h);
    h.pi.registered.length = 0;
    // External unregister: the legacy config's models leave the catalog,
    // so the legacy presence probe fails even though no file input changed.
    h.runtime.providers.delete("anthropic-2");

    await sessionStart(h);
    expect(h.pi.registered).toContain("anthropic-2");
  });
});

// ---------------------------------------------------------------------------
// 11. writeAliasCache is content-addressed
// ---------------------------------------------------------------------------

describe("writeAliasCache content addressing", () => {
  function entry(modelId: string): AliasCacheEntry {
    return {
      base: "anthropic",
      account: "2",
      models: [fakeModel("anthropic", modelId)],
    };
  }

  it("does not touch the file when only updatedAt would change", () => {
    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") }, { now: () => "2026-12-03T00:00:00.000Z" });
    const before = statSync(join(agentDir, "pi-fallback-alias-models.json"), { bigint: true });

    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") }, { now: () => "2026-12-03T01:00:00.000Z" });
    const after = statSync(join(agentDir, "pi-fallback-alias-models.json"), { bigint: true });

    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    // And the original updatedAt survived — proof no rewrite happened.
    const parsed = JSON.parse(readFileSync(join(agentDir, "pi-fallback-alias-models.json"), "utf-8"));
    expect(parsed.updatedAt).toBe("2026-12-03T00:00:00.000Z");
  });

  it("writes when a model changed", () => {
    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") });
    const before = statSync(join(agentDir, "pi-fallback-alias-models.json"), { bigint: true });

    writeAliasCache(agentDir, { "anthropic-2": entry("claude-opus-4") });
    const after = statSync(join(agentDir, "pi-fallback-alias-models.json"), { bigint: true });

    expect(after.ino !== before.ino || after.mtimeNs !== before.mtimeNs).toBe(true);
    expect(readAliasCache(agentDir)["anthropic-2"].models[0].id).toBe("claude-opus-4");
  });

  it("writes when the existing file is corrupt", () => {
    writeFileSync(join(agentDir, "pi-fallback-alias-models.json"), "{not json");
    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") });
    expect(readAliasCache(agentDir)["anthropic-2"].models[0].id).toBe("claude-sonnet-4");
  });

  it("still skips when the on-disk key order differs but content is identical", () => {
    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") }, { now: () => "2026-12-03T00:00:00.000Z" });
    // Rewrite the file by hand with reversed top-level alias/model key order —
    // same content, different bytes. A byte comparison would rewrite; the
    // canonical one must not.
    const path = join(agentDir, "pi-fallback-alias-models.json");
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    const reordered = {
      updatedAt: parsed.updatedAt,
      version: parsed.version,
      aliases: Object.fromEntries(
        Object.entries(parsed.aliases).map(([id, e]) => {
          const entry = e as { base: string; account: string; models: Array<Record<string, unknown>> };
          return [
            id,
            {
              models: entry.models.map((m) => Object.fromEntries(Object.entries(m).reverse())),
              account: entry.account,
              base: entry.base,
            },
          ];
        }),
      ),
    };
    writeFileSync(path, JSON.stringify(reordered, null, 2));
    const before = statSync(path, { bigint: true });

    writeAliasCache(agentDir, { "anthropic-2": entry("claude-sonnet-4") }, { now: () => "2026-12-03T01:00:00.000Z" });
    const after = statSync(path, { bigint: true });

    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });
});
