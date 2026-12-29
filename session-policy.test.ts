/**
 * Wiring test for the two session-selection guards in index.ts, driven through
 * a fake ExtensionAPI and fake ctxs — the real factory, the real handlers, the
 * real login picker.
 *
 * Why a wiring test and not just the pure predicate: the guard exists to stop
 * a specific pi lifecycle (a pi-subagents child sharing the parent runtime,
 * dying first) from making a dead session the picker's owner. Asserting the
 * predicate alone would still pass if index.ts stopped calling it, so the
 * decision is exercised end to end here — reverting the guard (letting any
 * session take over) makes the first test fail.
 *
 * Nothing outside a temp agent dir is read or written.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Provider } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piFallbackProvider from "./index";
import { ADD_NEW_OPTION_ID, enabledModelsHint } from "./login-picker";
import { isNativeAlias, shouldSkipNativePhase1 } from "./aliases";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Minimal native base provider: only what the clone path touches. */
function baseProvider(id: string): Provider {
  return {
    id,
    name: id,
    getModels: () => [] as Array<never>,
    auth: {
      apiKey: { name: id + " API key", resolve: async () => undefined },
    },
    stream: () => {
      throw new Error("stream not implemented");
    },
    streamSimple: () => {
      throw new Error("streamSimple not implemented");
    },
  } as unknown as Provider;
}

interface FakeRuntime {
  login: (...args: unknown[]) => Promise<unknown>;
  getProvider: (id: string) => Provider | undefined;
  calls: Array<{ providerId: string; type: string }>;
}

function fakeRuntime(): FakeRuntime {
  const providers = new Map<string, Provider>([["anthropic", baseProvider("anthropic")]]);
  const calls: Array<{ providerId: string; type: string }> = [];
  return {
    calls,
    getProvider: (id: string) => providers.get(id),
    login: async (...args: unknown[]) => {
      calls.push({ providerId: args[0] as string, type: args[1] as string });
      return { type: args[1] };
    },
  };
}

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;

interface FakePi {
  handlers: Map<string, Handler[]>;
  /** Every provider id pi.registerProvider received, native or config. */
  registered: string[];
  unregistered: string[];
  /** Set to make pi.unregisterProvider reject, like a provider pi cannot drop. */
  failUnregister: { value: Error | undefined };
  api: unknown;
}

function fakePi(): FakePi {
  const handlers = new Map<string, Handler[]>();
  const registered: string[] = [];
  const unregistered: string[] = [];
  const failUnregister: { value: Error | undefined } = { value: undefined };
  const api = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: (providerOrId: { id?: string } | string) => {
      registered.push(typeof providerOrId === "string" ? providerOrId : String(providerOrId.id));
    },
    unregisterProvider: (id: string) => {
      if (failUnregister.value !== undefined) throw failUnregister.value;
      unregistered.push(id);
    },
    registerCommand: () => {},
    setModel: async () => true,
    setThinkingLevel: () => {},
    events: { emit: () => {}, on: () => () => {} },
  };
  return { handlers, registered, unregistered, failUnregister, api };
}

/** The slice of ctx these handlers touch, cast at the boundary. */
function fakeCtx(args: {
  hasUI: boolean;
  runtime: FakeRuntime;
  notify?: (message: string, type?: string) => void;
}): ExtensionContext {
  return {
    hasUI: args.hasUI,
    mode: args.hasUI ? "tui" : "print",
    cwd: "/tmp",
    model: undefined,
    scopedModels: [],
    modelRegistry: {
      runtime: args.runtime,
      getAll: () => [] as Array<never>,
      getProvider: (id: string) => args.runtime.getProvider(id),
      find: () => undefined,
    },
    ui: { notify: args.notify ?? (() => {}) },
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
// Setup
// ---------------------------------------------------------------------------

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-fallback-session-policy-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // A stored API-key slot for the base provider: enough for the picker to ask.
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "dummy" } }));
});

afterEach(() => {
  vi.useRealTimers();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
});

/** Scripted AuthInteraction: each reply is an answer; running out throws. */
function interactionWith(replies: string[]): {
  prompts: unknown[];
  interaction: { signal?: AbortSignal; prompt: (p: unknown) => Promise<string>; notify: () => void };
} {
  const queue = [...replies];
  const prompts: unknown[] = [];
  return {
    prompts,
    interaction: {
      prompt: async (prompt: unknown) => {
        prompts.push(prompt);
        const next = queue.shift();
        if (next === undefined) throw new Error("unexpected prompt");
        return next;
      },
      notify: () => {},
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("session selection policy (index.ts wiring)", () => {
  it("keeps reporting through the UI session when a headless child starts and ends", async () => {
    vi.useFakeTimers();
    const runtime = fakeRuntime();
    const original = runtime.login;
    const pi = fakePi();
    piFallbackProvider(pi.api as never);

    // 1. A headless session installs the picker (all the CLI ever has).
    const headlessNotify = vi.fn();
    const headless = fakeCtx({ hasUI: false, runtime, notify: headlessNotify });
    await fire(pi, "session_start", headless, { type: "session_start", reason: "startup" });
    expect(runtime.login).not.toBe(original);

    // 2. A UI session takes over as the reporting session.
    const uiNotify = vi.fn();
    const ui = fakeCtx({ hasUI: true, runtime, notify: uiNotify });
    await fire(pi, "session_start", ui, { type: "session_start", reason: "new" });

    // 3. A second headless session (a pi-subagents child) must NOT take over,
    //    not while it runs and not through its shutdown either.
    const childNotify = vi.fn();
    const child = fakeCtx({ hasUI: false, runtime, notify: childNotify });
    await fire(pi, "session_start", child, { type: "session_start", reason: "startup" });
    await fire(pi, "session_shutdown", child, { type: "session_shutdown", reason: "quit" });

    // 4. A login through the patched runtime must route its post-login hint to
    //    the UI session only — the observable of "the picker still reports
    //    through the session that installed its deps".
    const { interaction } = interactionWith([ADD_NEW_OPTION_ID, "2", "api"]);
    await runtime.login("anthropic", "api_key", interaction);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(runtime.calls.map((call) => call.providerId)).toEqual(["anthropic-2-api"]);
    expect(pi.registered).toContain("anthropic-2-api");
    expect(uiNotify).toHaveBeenCalledTimes(1);
    expect(uiNotify.mock.calls[0][0]).toContain(enabledModelsHint("anthropic-2-api"));
    expect(headlessNotify).not.toHaveBeenCalled();
    expect(childNotify).not.toHaveBeenCalled();
  });

  it("still installs the picker from a headless-only process (the first install is never gated)", async () => {
    const runtime = fakeRuntime();
    const original = runtime.login;
    const pi = fakePi();
    piFallbackProvider(pi.api as never);

    const headless = fakeCtx({ hasUI: false, runtime });
    await fire(pi, "session_start", headless, { type: "session_start", reason: "startup" });
    expect(runtime.login).not.toBe(original);
  });

  // A native clone is dropped through syncAliases when its auth.json slot
  // disappears. Re-syncing on the SAME runtime is the /reload case, and the
  // marker's whole job is that Phase 1 then skips the id — so the marker must
  // match whether the native clone is really gone.
  describe("unregister bookkeeping", () => {
    const models = [
      {
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        api: "anthropic-messages",
        baseUrl: "http://localhost:1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000,
        maxTokens: 100,
      },
    ];

    /** Two syncs on one runtime: the first marks anthropic-2 natively. */
    async function twoSyncs() {
      writeFileSync(
        join(agentDir, "auth.json"),
        JSON.stringify({
          anthropic: { type: "api_key", key: "dummy" },
          "anthropic-2": { type: "api_key", key: "dummy" },
        }),
      );
      const runtime = fakeRuntime();
      const base = runtime.getProvider("anthropic") as unknown as {
        getModels: () => unknown;
      };
      base.getModels = () => models;
      const pi = fakePi();
      piFallbackProvider(pi.api as never);
      const ctx = fakeCtx({ hasUI: true, runtime });
      await fire(pi, "session_start", ctx, { type: "session_start", reason: "startup" });
      expect(isNativeAlias(runtime, "anthropic-2")).toBe(true);
      pi.unregistered.length = 0;
      // The slot disappears: syncAliases releases the alias it can no longer
      // back with a credential.
      writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "dummy" } }));
      return { runtime, pi, ctx };
    }

    it("forgets the marker once pi accepted the unregister", async () => {
      const { runtime, pi, ctx } = await twoSyncs();
      await fire(pi, "session_start", ctx, { type: "session_start", reason: "reload" });
      expect(pi.unregistered).toContain("anthropic-2");
      expect(isNativeAlias(runtime, "anthropic-2")).toBe(false);
    });

    it("keeps the marker when pi refuses to unregister the clone", async () => {
      // A dropped marker would let the next Phase 1 register the cached legacy
      // config over a native clone pi could not remove — the downgrade (and
      // OAuth stub) the marker exists to prevent.
      const { runtime, pi, ctx } = await twoSyncs();
      pi.failUnregister.value = new Error("provider is busy");
      await fire(pi, "session_start", ctx, { type: "session_start", reason: "reload" });
      expect(isNativeAlias(runtime, "anthropic-2")).toBe(true);
    });
  });

  it("clears the Phase-1 skip candidate when a session ends for a fresh-runtime transition", async () => {
    const runtime = fakeRuntime();
    const pi = fakePi();
    piFallbackProvider(pi.api as never);
    const ctx = fakeCtx({ hasUI: true, runtime });

    await fire(pi, "session_start", ctx, { type: "session_start", reason: "startup" });
    await fire(pi, "session_shutdown", ctx, { type: "session_shutdown", reason: "new" });
    // No sibling slot in auth.json, so nothing was marked native; the point is
    // the tracker itself (a stale candidate would be a wrong runtime).
    expect(shouldSkipNativePhase1("anthropic-2")).toBe(false);
  });
});
