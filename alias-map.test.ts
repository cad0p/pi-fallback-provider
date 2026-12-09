/**
 * Public alias-map event (`pi-fallback-provider:aliases`) — wiring tests
 * driven through the real factory, a fake ExtensionAPI with a real pub/sub
 * bus, and a temp agent dir.
 *
 * The contract (README § "Per-model settings on alias models"): every
 * payload is the FULL current map, `{ aliases: { <aliasProviderId>:
 * <baseProviderId> } }`, never a delta, and it is published after Phase 1,
 * after every Phase-2 sync that changes the registered set, and whenever
 * `pi-fallback-provider:aliases:request` arrives (`pi.events` has no
 * replay, so a consumer loaded later asks). Entries come from the base each
 * registration was built from, never from re-parsing the alias id.
 *
 * Nothing outside a temp agent dir is read or written.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piFallbackProvider from "./index";
import { untrackSessionRuntime, writeAliasCache } from "./aliases";
import { ADD_NEW_OPTION_ID } from "./login-picker";
import type { AliasCacheEntry, AliasModelDef } from "./aliases";
import { fakeModel } from "./test-fakes";

const ALIASES_EVENT = "pi-fallback-provider:aliases";
const ALIASES_REQUEST_EVENT = "pi-fallback-provider:aliases:request";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** A pi.events stand-in: records every emission and dispatches handlers. */
interface FakeBus {
  handlers: Map<string, Array<(data: unknown) => void>>;
  emissions: Array<{ channel: string; data: unknown }>;
  emit: (channel: string, data: unknown) => void;
  on: (channel: string, handler: (data: unknown) => void) => () => void;
}

function fakeBus(): FakeBus {
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const emissions: Array<{ channel: string; data: unknown }> = [];
  return {
    handlers,
    emissions,
    emit: (channel, data) => {
      emissions.push({ channel, data });
      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
    on: (channel, handler) => {
      const list = handlers.get(channel) ?? [];
      list.push(handler);
      handlers.set(channel, list);
      return () => {
        handlers.set(channel, (handlers.get(channel) ?? []).filter((h) => h !== handler));
      };
    },
  };
}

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
  providers: Map<string, Provider>;
  /** pi's nativeExtensionProviders: what a legacy registration deletes. */
  nativeExtensionProviders: Map<string, Provider>;
  getProvider: (id: string) => Provider | undefined;
  login: (...args: unknown[]) => Promise<unknown>;
}

function fakeRuntime(
  bases: Record<string, Array<Model<Api>>>,
  login: (...args: unknown[]) => Promise<unknown> = async () => ({ type: "api_key" }),
): FakeRuntime {
  const providers = new Map<string, Provider>();
  for (const [id, catalog] of Object.entries(bases)) providers.set(id, baseProvider(id, catalog));
  return {
    providers,
    nativeExtensionProviders: new Map<string, Provider>(),
    getProvider: (id) => providers.get(id),
    login,
  };
}

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;

interface FakePi {
  handlers: Map<string, Handler[]>;
  bus: FakeBus;
  /** Every provider id pi.registerProvider received, native or config. */
  registered: string[];
  unregistered: string[];
  api: unknown;
}

function fakePi(runtime: FakeRuntime, bus: FakeBus): FakePi {
  const handlers = new Map<string, Handler[]>();
  const registered: string[] = [];
  const unregistered: string[] = [];
  const state: FakePi = {
    handlers,
    bus,
    registered,
    unregistered,
    api: {
      on: (event: string, handler: Handler) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
      registerProvider: (providerOrId: Provider | string, config?: { models?: Array<Model<Api>> }) => {
        if (typeof providerOrId === "string") {
          // Legacy ProviderConfig path: pi composes a provider from the
          // config's models and DELETES the native registration for the id.
          const id = providerOrId;
          const models = (config?.models ?? []).map((m) => ({ ...m, provider: id }));
          runtime.nativeExtensionProviders.delete(id);
          runtime.providers.set(id, baseProvider(id, models as Array<Model<Api>>));
          registered.push(id);
          return;
        }
        runtime.nativeExtensionProviders.set(providerOrId.id, providerOrId);
        runtime.providers.set(providerOrId.id, providerOrId);
        registered.push(providerOrId.id);
      },
      unregisterProvider: (id: string) => {
        unregistered.push(id);
        runtime.nativeExtensionProviders.delete(id);
        runtime.providers.delete(id);
      },
      registerCommand: () => {},
      setModel: async () => true,
      setThinkingLevel: () => {},
      events: bus,
    },
  };
  return state;
}

/** The slice of ctx the session_start path touches, cast at the boundary. */
function fakeCtx(runtime: FakeRuntime): ExtensionContext {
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
      getProvider: (id: string) => runtime.getProvider(id),
      getRegisteredNativeProvider: (id: string) => runtime.nativeExtensionProviders.get(id),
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
  agentDir = mkdtempSync(join(tmpdir(), "pi-fallback-alias-map-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Tests share the process globals the extension keeps under Symbol.for: the
  // runtime the Phase-1 skip consults, and the published map itself.
  for (let i = 0; i < 8; i += 1) untrackSessionRuntime("new");
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("pi-fallback-provider.alias-event-state")] = undefined;
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

function writeAuth(keys: string[]): void {
  const auth: Record<string, { type: string; key: string }> = {};
  for (const key of keys) auth[key] = { type: "api_key", key: `dummy-${key}` };
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(auth));
}

function cachedModel(id: string): AliasModelDef {
  const { provider, ...def } = fakeModel("unused", id);
  void provider;
  return def;
}

/** Write the Phase-1 cache: `{ <aliasId>: <base> }`. */
function writeCachedAliases(bases: Record<string, string>): void {
  const aliases: Record<string, AliasCacheEntry> = {};
  for (const [aliasId, base] of Object.entries(bases)) {
    aliases[aliasId] = {
      base,
      account: aliasId.replace(`${base}-`, ""),
      models: [cachedModel("deepseek-v4.1-flash")],
    };
  }
  writeAliasCache(agentDir, aliases);
}

interface Harness {
  bus: FakeBus;
  pi: FakePi;
  ctx: ExtensionContext;
  runtime: FakeRuntime;
}

/** Factory + one base provider (`opencode-go`) with a live catalog. */
function harness(opts?: { login?: (...args: unknown[]) => Promise<unknown> }): Harness {
  const runtime = fakeRuntime({ "opencode-go": [fakeModel("opencode-go", "deepseek-v4.1-flash")] }, opts?.login);
  const bus = fakeBus();
  const pi = fakePi(runtime, bus);
  piFallbackProvider(pi.api as never);
  return { bus, pi, ctx: fakeCtx(runtime), runtime };
}

async function sessionStart(h: Harness): Promise<void> {
  await fire(h.pi, "session_start", h.ctx, { type: "session_start", reason: "startup" });
}

/** Every `pi-fallback-provider:aliases` payload, in emission order. */
function publishedMaps(bus: FakeBus): Array<Record<string, string>> {
  return bus.emissions
    .filter((e) => e.channel === ALIASES_EVENT)
    .map((e) => (e.data as { aliases: Record<string, string> }).aliases);
}

// ---------------------------------------------------------------------------
// Phase 1
// ---------------------------------------------------------------------------

describe("emission after Phase-1 registration", () => {
  it("publishes every cached alias, account copies included", () => {
    writeAuth(["opencode-go"]);
    writeCachedAliases({
      "opencode-go-2": "opencode-go",
      "opencode-go-3": "opencode-go",
      "opencode-go-2-work": "opencode-go",
    });

    const h = harness();

    expect(publishedMaps(h.bus)).toEqual([
      { "opencode-go-2": "opencode-go", "opencode-go-3": "opencode-go", "opencode-go-2-work": "opencode-go" },
    ]);
    // Exactly one emission, and the payload is the documented shape.
    expect(h.bus.emissions).toHaveLength(1);
    expect(h.bus.emissions[0].channel).toBe(ALIASES_EVENT);
    expect(Object.keys(h.bus.emissions[0].data as Record<string, unknown>)).toEqual(["aliases"]);
  });

  it("keeps publishing an alias Phase 1 skipped because its native clone is live", async () => {
    writeAuth(["opencode-go", "opencode-go-2"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const h = harness();
    // session_start marks the native clone for this runtime and tracks it, so
    // the next factory run lands in a runtime that already holds the clone.
    await sessionStart(h);

    // /reload: Phase 1 must NOT re-register its cached config over the live
    // clone — and the map must still name the alias, which is registered.
    const second = fakePi(h.runtime, h.bus);
    piFallbackProvider(second.api as never);

    expect(second.registered).toEqual([]);
    expect(publishedMaps(h.bus).at(-1)).toEqual({ "opencode-go-2": "opencode-go" });
  });

  it("takes the base from the registration, not from re-parsing the alias id", () => {
    // The cache entry's `base` is what Phase 1 registers against, so it is
    // what the map must carry: `parseAliasId` would say `opencode`.
    writeCachedAliases({ "opencode-2": "opencode-go" });

    const h = harness();

    expect(publishedMaps(h.bus)).toEqual([{ "opencode-2": "opencode-go" }]);
  });

  it("publishes an empty map when nothing is cached, and answers a request with it", () => {
    const h = harness();

    expect(publishedMaps(h.bus)).toEqual([{}]);

    h.bus.emit(ALIASES_REQUEST_EVENT, undefined);

    expect(publishedMaps(h.bus)).toEqual([{}, {}]);
  });
});

// ---------------------------------------------------------------------------
// Phase 2
// ---------------------------------------------------------------------------

describe("emission after a Phase-2 sync", () => {
  it("republishes when the registered set changes, and only then", async () => {
    writeAuth(["opencode-go", "opencode-go-2", "opencode-go-3"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const h = harness();
    expect(publishedMaps(h.bus)).toEqual([{ "opencode-go-2": "opencode-go" }]);

    // The sync registers the new slot: the set changed, so it is published.
    await sessionStart(h);
    expect(publishedMaps(h.bus)).toEqual([
      { "opencode-go-2": "opencode-go" },
      { "opencode-go-2": "opencode-go", "opencode-go-3": "opencode-go" },
    ]);

    // A second session over the same set re-registers the same clones (or
    // skips them) but changes nothing, so nothing is published.
    await sessionStart(h);
    expect(publishedMaps(h.bus)).toHaveLength(2);
    await sessionStart(h);
    expect(publishedMaps(h.bus)).toHaveLength(2);
  });

  it("drops an alias whose auth.json slot disappeared", async () => {
    writeAuth(["opencode-go", "opencode-go-2", "opencode-go-3"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go", "opencode-go-3": "opencode-go" });
    const h = harness();
    await sessionStart(h);
    expect(publishedMaps(h.bus).at(-1)).toEqual({
      "opencode-go-2": "opencode-go",
      "opencode-go-3": "opencode-go",
    });

    writeAuth(["opencode-go", "opencode-go-2"]);
    await sessionStart(h);

    expect(h.pi.unregistered).toContain("opencode-go-3");
    expect(publishedMaps(h.bus).at(-1)).toEqual({ "opencode-go-2": "opencode-go" });
  });
});

// ---------------------------------------------------------------------------
// /login: an account created by the picker is a registration outside a sync
// ---------------------------------------------------------------------------

describe("login-created account", () => {
  it("publishes the new alias right away, exactly once", async () => {
    writeAuth(["opencode-go", "opencode-go-2"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const h = harness();
    // session_start installs the /login account picker on the runtime.
    await sessionStart(h);
    const before = publishedMaps(h.bus).length;

    const replies = [ADD_NEW_OPTION_ID, "3", ""];
    const interaction = {
      prompt: async (): Promise<string> => {
        const next = replies.shift();
        if (next === undefined) throw new Error("scripted interaction ran out of replies");
        return next;
      },
      notify: () => {},
    };
    await h.runtime.login("opencode-go", "api_key", interaction);

    // The post-login sync re-registers what auth.json holds and would see no
    // change; the emission must come from the registration itself.
    expect(publishedMaps(h.bus)).toHaveLength(before + 1);
    expect(publishedMaps(h.bus).at(-1)).toEqual({
      "opencode-go-2": "opencode-go",
      "opencode-go-3": "opencode-go",
    });
  });

  it("publishes the rollback of a failed login, exactly once without the alias", async () => {
    writeAuth(["opencode-go", "opencode-go-2"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const h = harness({
      login: async () => {
        throw new Error("Login cancelled");
      },
    });
    await sessionStart(h);
    const before = publishedMaps(h.bus).length;

    const replies = [ADD_NEW_OPTION_ID, "3", ""];
    const interaction = {
      prompt: async (): Promise<string> => {
        const next = replies.shift();
        if (next === undefined) throw new Error("scripted interaction ran out of replies");
        return next;
      },
      notify: () => {},
    };
    await expect(h.runtime.login("opencode-go", "api_key", interaction)).rejects.toThrow("Login cancelled");

    // The rollback drops the slot this login registered: consumers must stop
    // resolving a provider pi no longer has.
    expect(h.pi.unregistered).toContain("opencode-go-3");
    const after = publishedMaps(h.bus).slice(before);
    expect(after.filter((map) => !("opencode-go-3" in map))).toHaveLength(1);
    expect(after.at(-1)).toEqual({ "opencode-go-2": "opencode-go" });
  });
});

// ---------------------------------------------------------------------------
// Catch-up request
// ---------------------------------------------------------------------------

describe("catch-up request", () => {
  it("answers with the full current map", async () => {
    writeAuth(["opencode-go", "opencode-go-2", "opencode-go-3"]);
    writeCachedAliases({ "opencode-go-2": "opencode-go", "opencode-go-3": "opencode-go" });
    const h = harness();
    await sessionStart(h);
    const before = publishedMaps(h.bus).length;

    h.bus.emit(ALIASES_REQUEST_EVENT, undefined);

    expect(publishedMaps(h.bus)).toHaveLength(before + 1);
    expect(publishedMaps(h.bus).at(-1)).toEqual({
      "opencode-go-2": "opencode-go",
      "opencode-go-3": "opencode-go",
    });
  });

  it("subscribes on every factory call, so a session replacement is still answered", () => {
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const h = harness();
    // pi's extension loader unsubscribes the session's bus subscriptions on
    // session replacement and /reload, so the first factory's listener is
    // gone: the next factory call has to subscribe again.
    h.bus.handlers.clear();
    const second = fakePi(h.runtime, h.bus);
    piFallbackProvider(second.api as never);
    const before = publishedMaps(h.bus).length;

    h.bus.emit(ALIASES_REQUEST_EVENT, undefined);

    expect(publishedMaps(h.bus)).toHaveLength(before + 1);
    expect(publishedMaps(h.bus).at(-1)).toEqual({ "opencode-go-2": "opencode-go" });
  });

  it("publishes the process-wide map, not just this session's registrations", () => {
    writeCachedAliases({ "opencode-go-2": "opencode-go" });
    const first = harness();
    expect(publishedMaps(first.bus).at(-1)).toEqual({ "opencode-go-2": "opencode-go" });

    // The next session loads with no cache (and, on a reused runtime, Phase 1
    // skips the live clone) — the alias is still registered, so the map must
    // still name it.
    rmSync(join(agentDir, "pi-fallback-alias-models.json"));
    const second = fakePi(first.runtime, first.bus);
    piFallbackProvider(second.api as never);

    expect(publishedMaps(first.bus).at(-1)).toEqual({ "opencode-go-2": "opencode-go" });
  });
});
