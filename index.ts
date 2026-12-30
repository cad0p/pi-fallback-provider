/**
 * pi-fallback-provider — Automatic model cycling when the agent gets stuck.
 *
 * When pi exhausts its own retries, auto-compaction, and queued continuations
 * after a terminal error, it emits `agent_before_settle`. This extension then
 * omits the failed assistant attempt from future model context with a
 * `context_edit` draft, switches to the next authenticated scoped model, and
 * asks pi to continue. No user message is appended; each fallback switch after
 * the first waits an exponential inter-attempt delay, so a quota window is
 * paced instead of hammered at provider speed.
 *
 * How it works:
 *   1. `turn_end` with outcome "error" → pre-announce the likely next model,
 *      with the episode count and elapsed time from the second error on
 *   2. `agent_before_settle` → omit the failed attempt, wait the inter-attempt
 *      delay, switch model, continue
 *   3. completed/aborted turns, fresh prompts, successful switches, and
 *      session shutdown clear the pre-announce banner
 *
 * Design inspired by:
 *   - georgebashi/pi-retry (progress detection)
 *   - nicobailon/pi-model-switch (pi.setModel, modelRegistry.getAvailable)
 *   - xilnick/pi-fallback-provider (caching, cooldown)
 */

import type { Provider } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { planPayload } from "./billing";
import { tooOldPi } from "./pi-version";

import {
  buildNativeAliasProvider,
  cachePath,
  computePhase2Key,
  forgetNativeAlias,
  groupSiblings,
  isNativeAlias,
  markNativeAlias,
  PHASE2_RUNTIME_KEY,
  phase2ClonesPresent,
  readAliasCache,
  readAuthEntryTypes,
  readAuthKeys,
  readModelsJsonSection,
  registerCachedAliases,
  registerColdAliases,
  runKeyedPhase2,
  shouldSkipNativePhase1,
  syncAliases,
  trackSessionRuntime,
  untrackSessionRuntime,
  writeAliasCache,
} from "./aliases";
import type { CloneSourceModel, Phase2KeyDeps, Phase2PresenceDeps, SyncAliasesResult } from "./aliases";
import {
  buildDelayPolicy,
  createAnswerStartHandler,
  createBareRests,
  createBoundaryHandler,
  createTransportMemory,
  createEpisodeState,
  createPreAnnounceHandler,
  createSpentHandler,
  resetEpisodeStatus,
} from "./boundary";
import type { BoundaryDeps } from "./boundary";
import { createRestStore, restsDir } from "./rests";
import { readUsedUp } from "./used-up";
import {
  enabledModelsHint,
  enabledModelsModelRef,
  installLoginPicker,
  isLoginPickerInstalled,
  shouldTakeOverPicker,
} from "./login-picker";
import type { LoginPickerDeps, LoginSuccessInfo } from "./login-picker";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Debug logging. */
const DEBUG =
  process.env.PI_FALLBACK_DEBUG === "true" ||
  process.env.PI_FALLBACK_DEBUG === "1";

const log = {
  debug: (...args: unknown[]) => DEBUG && console.log("[pi-fallback-provider]", ...args),
  warn: (...args: unknown[]) => console.warn("[pi-fallback-provider]", ...args),
  error: (...args: unknown[]) => console.error("[pi-fallback-provider]", ...args),
};

/**
 * One-time notice for a pi build with no `runtime.login` to wrap. Module
 * scope, not factory scope: the factory runs again for every /new, /resume
 * and /fork, and the warning must not repeat on each of them.
 */
let pickerUnsupportedNotified = false;

/** Whether the line about a pi that is too old was said: once per process, not on each /new, /resume or /fork. */
let tooOldSaid = false;

// ---------------------------------------------------------------------------
// Public event contract: alias provider id -> base provider id
// ---------------------------------------------------------------------------

/**
 * Cross-extension contract (README § "Per-model settings on alias models"):
 * the map of every alias provider this extension has registered to the base
 * provider it was cloned from. Always the full current map — `{}` when no
 * alias is registered — never a delta.
 */
const ALIASES_EVENT = "pi-fallback-provider:aliases";

/**
 * Ask for the map now. `pi.events` keeps no history, so a consumer that
 * loaded after Phase 1 asks instead of waiting for the next re-emission.
 */
const ALIASES_REQUEST_EVENT = "pi-fallback-provider:aliases:request";

const ALIAS_EVENT_STATE = Symbol.for("pi-fallback-provider.alias-event-state");

interface AliasEventState {
  /**
   * Alias provider id -> base provider id for every alias provider this
   * PROCESS registered and has not dropped since. Process-wide because the
   * registrations are: `/reload` re-evaluates this module while the
   * providers stay registered, and a child session's factory must publish
   * the whole map, not only the handles it registered itself. Filled where a
   * registration is made, with the base that config or clone was built
   * from — never by re-parsing an alias id.
   */
  bases: Map<string, string>;
}

function aliasEventState(): AliasEventState {
  const store = globalThis as unknown as Record<symbol, AliasEventState | undefined>;
  const existing = store[ALIAS_EVENT_STATE];
  if (existing !== undefined) return existing;
  const created: AliasEventState = { bases: new Map() };
  store[ALIAS_EVENT_STATE] = created;
  return created;
}

/**
 * Record a registration, against the base its config or clone was built from.
 * Returns whether the map actually changed, so a caller that registers outside
 * a sync can publish just then.
 */
function recordAliasProvider(aliasId: string, base: string): boolean {
  const bases = aliasEventState().bases;
  if (bases.get(aliasId) === base) return false;
  bases.set(aliasId, base);
  return true;
}

/**
 * Record a provider this extension dropped: the map never names a dead alias.
 * Returns whether the map actually changed, symmetric with
 * `recordAliasProvider`, so a caller that drops outside a sync can publish.
 */
function forgetAliasProvider(aliasId: string): boolean {
  return aliasEventState().bases.delete(aliasId);
}

/** Publish the map as it stands. Consumers read every payload as the whole state. */
function emitAliasMap(events: ExtensionAPI["events"]): void {
  events.emit(ALIASES_EVENT, { aliases: Object.fromEntries(aliasEventState().bases) });
}

/** Order-independent signature: a changed set OR a changed base differs. */
function aliasMapSignature(): string {
  const bases = aliasEventState().bases;
  return [...bases.keys()]
    .sort()
    .map((aliasId) => `${aliasId}=${bases.get(aliasId)}`)
    .join("\n");
}

/**
 * Extension package version, a component of the Phase-2 fingerprint: the sync
 * semantics can change across releases while the runtime survives (/reload
 * reloads the extension modules into the same runtime), so a key written by
 * another release must never compare equal. Read once from the package's own
 * manifest; "unknown" still versions the key, just coarsely.
 */
const EXTENSION_VERSION = ((): string => {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf-8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version !== "") return pkg.version;
  } catch {
    // fall through to the coarse constant
  }
  return "unknown";
})();

/**
 * Call `onCancel` when the user presses Escape in the TUI, WITHOUT changing
 * what Escape does: the listener returns `undefined` (never `{ consume: true }`,
 * never rewritten data), so pi's own handler still runs afterwards — abort
 * while streaming, double-escape tree/fork while the editor is empty, or
 * dismiss whatever dialog has focus.
 *
 * Keys are matched with pi's own matcher, so a byte stream pi would not read as
 * Escape is ignored here too: arrow keys and other CSI/SS3 sequences,
 * alt+<key>, plain text, and (positively) the Kitty/modifyOtherKeys encodings
 * a modern terminal sends for Escape. Key *release* events are skipped, the
 * same way pi drops them before the focused editor.
 *
 * Only the TUI exposes raw terminal input; RPC sessions use
 * `/fallback-cancel`. Print mode runs its prompts serially with no concurrent
 * input channel, so a wait there runs to completion. Returns an unsubscribe
 * function.
 */
export function watchEscapeKey(
  ctx: ExtensionContext,
  onCancel: () => void,
  debug: (...args: unknown[]) => void,
): () => void {
  const noop = (): void => {};
  if (ctx.mode !== "tui") return noop;
  const subscribe = ctx.ui?.onTerminalInput;
  if (typeof subscribe !== "function") return noop;
  try {
    return subscribe.call(ctx.ui, (data) => {
      try {
        // pi drops key releases before the focused editor; never act on a
        // release pi would not have handled as Escape.
        if (matchesKey(data, "escape") && !isKeyRelease(data)) onCancel();
      } catch (err) {
        // A throwing terminal listener would break input for the whole TUI.
        debug(`Escape watcher failed: ${err}`);
      }
      return undefined;
    });
  } catch (err) {
    debug(`Could not watch Escape: ${err}`);
    return noop;
  }
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function piFallbackProvider(pi: ExtensionAPI) {
  log.debug("Loading extension");

  // Answer `:request` for the alias map: `pi.events` keeps no history, so a
  // consumer loaded later asks on its own `session_start`. The API object and
  // its bus subscription are per factory call (pi unsubscribes it on session
  // replacement and /reload), so this subscribes every time — like any other
  // extension hook.
  pi.events.on(ALIASES_REQUEST_EVENT, () => emitAliasMap(pi.events));

  // Per-session state. pi caches this module but calls the factory once per session: at
  // startup, on /new, /resume, /fork and /reload, and for every in-process child session
  // (pi-subagents). A module-level cursor was shared by all of them, so concurrent
  // sessions advanced each other's round-robin.
  /** Position cursor in this session's scoped-models array for round-robin. */
  let fallbackCursor = 0;

  /**
   * Cancel the fallback switch that is currently waiting between attempts, if
   * any. Set only while a boundary handler sits in its inter-attempt delay, so
   * `/fallback-cancel` and the TUI Escape watcher share one entry point.
   */
  let cancelPendingSwitch: (() => void) | undefined;

  // /login account picker state. The ModelRuntime (and the patch installed on
  // it) outlives a session and /reload, so the patch cannot be rebuilt per
  // session: session_start installs the deps of the session that owns it (see
  // shouldTakeOverPicker), and those deps carry that session's ctx.
  /** Delay before the post-login enabledModels hint (see refreshAliasesAfterLogin). */
  const LOGIN_HINT_DELAY_MS = 750;

  // Phase 1 (multi-account): register alias providers from the MODELS-ONLY
  // cache file. Graceful when absent (first run heals on session_start).
  // Inheritance is re-applied with a fresh models.json read per alias.
  // Never throws — a factory failure must not break extension load.
  try {
    const agentDir = getAgentDir();
    const phase1 = registerCachedAliases({
      readCache: () => readAliasCache(agentDir, (m) => log.warn(m)),
      readAuthKeys: () => readAuthKeys(agentDir),
      readAuthTypes: () => readAuthEntryTypes(agentDir),
      readSection: (id) => readModelsJsonSection(agentDir, id, (m) => log.warn(m)),
      register: (aliasId, config) => pi.registerProvider(aliasId, config),
      // A reused runtime (/reload, in-process child session) keeps the native
      // clones Phase 2 registered: never overwrite one with the cached legacy
      // config (that is what the OAuth stub is). A fresh runtime (/new,
      // /resume, /fork) has none, and Phase 1 must register there — the skip
      // decision is per-runtime in aliases.ts §3c.
      isNative: (aliasId) => shouldSkipNativePhase1(aliasId),
      onRegistered: recordAliasProvider,
      warn: (m) => log.warn(m),
      debug: (m) => log.debug(m),
    });
    // COLD START (no alias cache yet): the cached configs do not exist, so
    // nothing above registered, and pi is about to drop every alias id from
    // the scoped list. models.json is the one catalog the factory can read;
    // where it names the base's models the alias providers exist before the
    // list is read, so the FIRST failed turn already has another account.
    if (phase1.length === 0) {
      registerColdAliases({
        readAuthKeys: () => readAuthKeys(agentDir),
        readAuthTypes: () => readAuthEntryTypes(agentDir),
        readSection: (id) => readModelsJsonSection(agentDir, id, (m) => log.warn(m)),
        register: (aliasId, config) => pi.registerProvider(aliasId, config),
        isNative: (aliasId) => shouldSkipNativePhase1(aliasId),
        onRegistered: recordAliasProvider,
        warn: (m) => log.warn(m),
        debug: (m) => log.debug(m),
      });
    }
  } catch (err) {
    log.warn(`Alias Phase-1 registration failed: ${err}`);
  }

  // Publish what Phase 1 registered: a consumer only ever learns the map from
  // an emission or from asking, and this is the emission its load misses.
  emitAliasMap(pi.events);

  const debug = (...args: unknown[]) => log.debug(...args);

  const episode = createEpisodeState();

  // THE REST EVERY SESSION READS: one small file per account under the agent
  // directory, so an account one session found out of quota is skipped by the
  // next one too, until the reset its own error named. A file that cannot be
  // read is no rests and one warning — never a failed start. The one-map file
  // this replaced is imported once (createRestStore does it) and the rest files
  // that are already over are deleted at session start.
  const restStore = createRestStore(restsDir(getAgentDir()), (m) => log.warn(m));
  restStore.prune(Date.now());
  // A bare 429 leaves no shared rest, but this process remembers it for a minute
  // so two such accounts cannot switch back and forth forever.
  const bareRests = createBareRests();
  // What this run has learnt about the network (boundary.ts's TransportMemory):
  // a transport failure says nothing about the account, and a second one with no
  // provider answer in between says the network is out — so the run keeps its
  // account and waits instead of walking the whole ring (owner report,
  // 2026-12-22). One memory, given to both handlers: a completed turn clears it.
  const transport = createTransportMemory();

  const boundaryDeps: BoundaryDeps = {
    // The handler passes the live registry object it obtained from
    // `ctx.modelRegistry.find`, so this cast keeps pi's full Model instance.
    setModel: (model) => pi.setModel(model as Parameters<ExtensionAPI["setModel"]>[0]),
    // pi applies the pin / global default on setModel and only honours a scoped
    // entry's level in cycleModel(), so re-apply it after a fallback switch.
    setThinkingLevel: (level) => pi.setThinkingLevel(level),
    getCursor: () => fallbackCursor,
    setCursor: (next) => {
      fallbackCursor = next;
    },
    debug,
    episode,
    // A failed turn with no candidate should say what is missing: these are
    // the person's other accounts of the same provider (auth.json slots).
    siblingAccounts: (base) => {
      try {
        return groupSiblings(readAuthKeys(getAgentDir())).get(base) ?? [];
      } catch {
        return [];
      }
    },
    delay: buildDelayPolicy(process.env),
    rests: restStore,
    usedUp: (now) => readUsedUp(getAgentDir(), now),
    bareRests,
    transport,
    // pi gives this boundary no abort signal (earendil-works/pi#10928), so the
    // wait is cancelled by observing the user's own interrupt instead.
    watchCancel: (boundaryCtx, onCancel) => {
      const ctx = boundaryCtx as unknown as ExtensionContext;
      cancelPendingSwitch = onCancel;
      const stopWatchingEscape = watchEscapeKey(ctx, onCancel, debug);
      return () => {
        stopWatchingEscape();
        if (cancelPendingSwitch === onCancel) cancelPendingSwitch = undefined;
      };
    },
  };

  const onBoundary = createBoundaryHandler(boundaryDeps);
  const onTurnEnd = createPreAnnounceHandler({
    getCursor: () => fallbackCursor,
    debug,
    episode,
    rests: boundaryDeps.rests,
    usedUp: boundaryDeps.usedUp,
    bareRests: boundaryDeps.bareRests,
    transport: boundaryDeps.transport,
  });

  // Main hook: pi's retries, compaction, and queued continuations are done.
  pi.on("agent_before_settle", async (event, ctx) => {
    // Bridge back to pi's result type from the framework-free boundary types.
    return (await onBoundary(event, ctx)) as AgentBeforeSettleEventResult | undefined;
  });

  // An account that is known to be used up is asked once, not once more for each of pi's retries.
  const onMessageEnd = createSpentHandler(boundaryDeps);
  pi.on("message_end", (event, ctx) => onMessageEnd(event, ctx));

  // A row that names a budget says so in the body (billing.ts): `mistral-plan`.
  pi.on("before_provider_request", (event, ctx) => planPayload(ctx.model?.provider, ctx.model?.api, event.payload));

  // Pre-announce the likely next model while pi retries; clear the banner
  // once a turn settles without an error.
  pi.on("turn_end", async (event, ctx) => {
    await onTurnEnd(event, ctx);
  });

  // The status goes at the first piece of the resumed answer, not when the
  // answer ends; a broken answer sets it again from its failed turn.
  const onAnswerStart = createAnswerStartHandler({ debug });
  pi.on("message_start", (event, ctx) => {
    onAnswerStart.messageStart(event, ctx);
  });
  pi.on("message_update", (event, ctx) => {
    onAnswerStart.messageUpdate(event, ctx);
  });

  // Backstop: a run aborted during retry backoff emits no further turn_end,
  // so close the episode and clear the banner when the run settles.
  pi.on("agent_settled", async (_event, ctx) => {
    resetEpisodeStatus(ctx, episode, debug);
  });

  // A fresh user prompt means the episode is over — reset and drop the banner.
  pi.on("before_agent_start", async (_event, ctx) => {
    resetEpisodeStatus(ctx, episode, debug);
  });

  // Phase 2 (multi-account): live-clone base catalogs into alias
  // providers and rewrite the MODELS-ONLY cache (prunes dead aliases).
  // Fingerprint-gated: a session_start whose inputs are unchanged since the
  // last successful sync on this runtime skips the sync entirely — every
  // in-process child session shares the parent's runtime, and re-registering
  // the same clones into it costs a quadratic model-snapshot rebuild per
  // child. /fallback-refresh and the post-login refresh below always run the
  // full sync.
  pi.on("session_start", async (_event, ctx) => {
    // Track this session's runtime for the per-runtime Phase-1 skip decision
    // (aliases.ts §3c): the factory cannot see the runtime its registrations
    // will land in, so the answer is reconstructed from session lifecycles.
    const runtime = runtimeOf(ctx);
    if (runtime !== undefined) trackSessionRuntime(runtime);
    runAliasSyncKeyed(ctx, runtime);
    installLoginPickerIfSupported(ctx);
    const tooOld = tooOldSaid ? undefined : tooOldPi(VERSION);
    if (tooOld !== undefined) {
      tooOldSaid = true;
      if (ctx.hasUI) ctx.ui.notify(tooOld, "warning");
      else log.warn(tooOld);
    }
  });

  // Reset the pre-announce banner on session switch.
  pi.on("session_shutdown", async (event, ctx) => {
    untrackSessionRuntime(event.reason);
    resetEpisodeStatus(ctx, episode, debug);
  });

  // Manual alias re-sync (same code path as session_start Phase 2).
  pi.registerCommand("fallback-refresh", {
    description: "Re-sync multi-account alias providers from auth.json and live models",
    handler: async (_args, ctx) => {
      const result = runAliasSync(ctx);
      if (!result) {
        ctx.ui.notify("Alias refresh failed (see logs).", "error");
      } else if (result.aborted) {
        ctx.ui.notify("Alias refresh aborted: could not read auth.json.", "warning");
      } else {
        ctx.ui.notify(`Refreshed ${result.registered.length} alias provider(s).`, "info");
      }
    },
  });

  // Escape hatch for sessions with no terminal key to watch (RPC hosts, or
  // any host that can submit a prompt; print mode runs its prompts serially and
  // has no concurrent input channel, so it cannot reach a running wait): stop
  // the wait so the run settles now and no model switch happens after it.
  pi.registerCommand("fallback-cancel", {
    description: "Stop the fallback switch waiting between attempts (same as Escape)",
    handler: async (_args, ctx) => {
      const cancel = cancelPendingSwitch;
      if (!cancel) {
        if (ctx.hasUI) ctx.ui.notify("No fallback switch is waiting.", "info");
        return;
      }
      cancel();
      if (ctx.hasUI) ctx.ui.notify("Fallback switch cancelled.", "info");
    },
  });

  /**
   * The ModelRuntime behind a session's registry (TS-private field, same
   * reach the login picker relies on). undefined when this pi build does not
   * expose it — callers degrade toward REGISTERING aliases, the safe
   * direction (a wrong skip breaks scope resolution; a wrong register only
   * costs a re-clone).
   */
  function runtimeOf(ctx: ExtensionContext): object | undefined {
    const runtime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
    return typeof runtime === "object" && runtime !== null ? runtime : undefined;
  }

  /**
   * Provider lookup for the fingerprint/gate: the runtime's own
   * `getProvider` first (the object the clones live in), then the session
   * registry's. undefined on a legacy pi build — the legacy fallback paths
   * in computePhase2Key/phase2ClonesPresent take over there.
   */
  function providerLookup(ctx: ExtensionContext, runtime: object | undefined): ((id: string) => Provider | undefined) | undefined {
    const fromRuntime = (runtime as { getProvider?: unknown } | undefined)?.getProvider;
    if (typeof fromRuntime === "function") {
      return (id) => (fromRuntime as (id: string) => Provider | undefined).call(runtime, id);
    }
    const fromRegistry = ctx.modelRegistry.getProvider;
    if (typeof fromRegistry === "function") {
      return (id) => fromRegistry.call(ctx.modelRegistry, id);
    }
    return undefined;
  }

  /** Live registry models grouped by provider id — the legacy catalog source. */
  function modelsByProvider(ctx: ExtensionContext): Map<string, CloneSourceModel[]> {
    const byProvider = new Map<string, CloneSourceModel[]>();
    for (const m of ctx.modelRegistry.getAll()) {
      const provider = (m as { provider?: unknown }).provider;
      if (typeof provider !== "string") continue;
      const list = byProvider.get(provider) ?? [];
      list.push(m);
      byProvider.set(provider, list);
    }
    return byProvider;
  }

  /** Fingerprint deps over the live session: every input re-read per session_start. */
  function phase2KeyDeps(ctx: ExtensionContext, runtime: object, agentDir: string): Phase2KeyDeps {
    const getProvider = providerLookup(ctx, runtime);
    return {
      readAuthKeys: () => readAuthKeys(agentDir),
      readAuthTypes: () => readAuthEntryTypes(agentDir),
      getProviderType: typeof ctx.modelRegistry.getProvider,
      extensionVersion: EXTENSION_VERSION,
      readModelsJsonBytes: () => {
        try {
          return readFileSync(join(agentDir, "models.json"));
        } catch {
          return undefined;
        }
      },
      statCacheFile: () => {
        try {
          const st = statSync(cachePath(agentDir), { bigint: true });
          return { size: st.size, mtimeNs: st.mtimeNs, ino: st.ino };
        } catch {
          return undefined;
        }
      },
      ...(getProvider !== undefined ? { getProvider } : {}),
      getBaseModels: (base) => modelsByProvider(ctx).get(base) ?? [],
    };
  }

  /**
   * Is `aliasId` still pi's NATIVE registration? The registry's
   * `getRegisteredNativeProvider` first, then the runtime's native-provider
   * map directly (TS-private, same reach as the runtime field itself).
   * undefined when neither exists — the gate then fails closed into the
   * full sync. Needed because pi's legacy `registerProvider(id, config)`
   * deletes the native entry while `getProvider` keeps resolving the
   * legacy-composed provider, so a catalog lookup cannot detect the
   * overwrite of a native clone.
   */
  function nativeRegistrationProbe(ctx: ExtensionContext, runtime: object): ((id: string) => boolean) | undefined {
    const registry = ctx.modelRegistry as unknown as { getRegisteredNativeProvider?: unknown };
    if (typeof registry.getRegisteredNativeProvider === "function") {
      return (id) => {
        try {
          return (registry.getRegisteredNativeProvider as (id: string) => unknown).call(ctx.modelRegistry, id) !== undefined;
        } catch {
          return false;
        }
      };
    }
    const map = (runtime as { nativeExtensionProviders?: unknown }).nativeExtensionProviders;
    if (map !== null && typeof map === "object" && typeof (map as { has?: unknown }).has === "function") {
      return (id) => {
        try {
          return (map as { has: (id: string) => boolean }).has(id);
        } catch {
          return false;
        }
      };
    }
    return undefined;
  }

  /** Clone-presence gate deps: native markers + live registration on this runtime. */
  function phase2PresenceDeps(ctx: ExtensionContext, runtime: object): Phase2PresenceDeps {
    const getProvider = providerLookup(ctx, runtime);
    const isRegisteredNative = nativeRegistrationProbe(ctx, runtime);
    // Legacy probe state, built lazily and only on a legacy pi (no getProvider):
    // one scan of the registry catalog shared by every alias id.
    let legacyProviderIds: Set<string> | undefined;
    return {
      ...(getProvider !== undefined ? { getProvider } : {}),
      ...(isRegisteredNative !== undefined ? { isRegisteredNative } : {}),
      isNative: (aliasId) => isNativeAlias(runtime, aliasId),
      hasLegacyRegistration: (aliasId) => {
        if (legacyProviderIds === undefined) {
          legacyProviderIds = new Set<string>();
          try {
            for (const m of ctx.modelRegistry.getAll()) {
              const provider = (m as { provider?: unknown }).provider;
              if (typeof provider === "string") legacyProviderIds.add(provider);
            }
          } catch {
            // an unreadable registry simply finds nothing — presence fails,
            // which degrades to the full sync
          }
        }
        return legacyProviderIds.has(aliasId);
      },
    };
  }

  /**
   * session_start Phase-2 entry: fingerprint-gated sync. The key lives on
   * the runtime object; without a reachable runtime there is nowhere to
   * store it, so the full sync always runs (today's behavior). Never throws.
   */
  function runAliasSyncKeyed(ctx: ExtensionContext, runtime: object | undefined): void {
    try {
      if (runtime === undefined) {
        runAliasSync(ctx);
        return;
      }
      const agentDir = getAgentDir();
      const keyDeps = phase2KeyDeps(ctx, runtime, agentDir);
      const presence = phase2PresenceDeps(ctx, runtime);
      const store = runtime as unknown as Record<symbol, string | undefined>;
      runKeyedPhase2({
        computeKey: () => computePhase2Key(keyDeps),
        clonesPresent: () => {
          let keys: string[];
          try {
            keys = readAuthKeys(agentDir);
          } catch {
            return false;
          }
          return phase2ClonesPresent(presence, keys);
        },
        getStoredKey: () => store[PHASE2_RUNTIME_KEY],
        setStoredKey: (key) => {
          store[PHASE2_RUNTIME_KEY] = key;
        },
        sync: () => runAliasSync(ctx),
        debug: (m) => log.debug(m),
      });
    } catch (err) {
      // A throwing session_start handler must not break session boot; the
      // worst case of a failed gate is the full sync it replaces.
      log.warn(`Alias sync failed: ${err}`);
    }
  }

  /**
   * Phase-2 entry shared by session_start, /fallback-refresh and the
   * post-login refresh: run the sync, then publish the alias map when the
   * registered set (or a base) changed. A same-set re-registration is not a
   * change and emits nothing; the fingerprint skip skips both.
   */
  function runAliasSync(ctx: ExtensionContext): SyncAliasesResult | undefined {
    const before = aliasMapSignature();
    const result = syncAliasProviders(ctx);
    if (aliasMapSignature() !== before) emitAliasMap(pi.events);
    return result;
  }

  // Phase-2 body shared by session_start and /fallback-refresh.
  // Post-bind registration takes effect immediately. Never throws — a
  // throwing session_start handler must not break session boot.
  function syncAliasProviders(ctx: ExtensionContext): SyncAliasesResult | undefined {
    try {
      const agentDir = getAgentDir();
      const runtime = runtimeOf(ctx);
      const byProvider = modelsByProvider(ctx);
      // Native alias clones need pi to expose the composed base provider;
      // the native pi.registerProvider(provider) overload landed together
      // with it, so getProvider is the feature detect. Older pi / missing
      // base → syncAliases keeps the legacy ProviderConfig path unchanged.
      const canCloneNative = typeof ctx.modelRegistry.getProvider === "function";
      return syncAliases({
        readAuthKeys: () => readAuthKeys(agentDir),
        readAuthTypes: () => readAuthEntryTypes(agentDir),
        getBaseModels: (base) => byProvider.get(base) ?? [],
        readSection: (id) => readModelsJsonSection(agentDir, id, (msg) => log.warn(msg)),
        register: (aliasId, config) => pi.registerProvider(aliasId, config),
        ...(canCloneNative
          ? {
              getBaseProvider: (base: string) => ctx.modelRegistry.getProvider(base),
              registerNative: (provider: Provider) => registerAliasNative(provider, runtime),
            }
          : {}),
        unregister: (aliasId: string) => unregisterAliasNative(aliasId, runtime),
        readPreviousAliasIds: () => Object.keys(readAliasCache(agentDir, (m) => log.warn(m))),
        writeCache: (aliases) => writeAliasCache(agentDir, aliases),
        onRegistered: recordAliasProvider,
        warn: (m) => log.warn(m),
        debug: (m) => log.debug(m),
      });
    } catch (err) {
      log.warn(`Alias sync failed: ${err}`);
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // /login account picker
  // -------------------------------------------------------------------------

  /**
   * Wrap pi's /login so a login for a provider that already has a stored
   * credential of the same type asks WHICH account it is for, then retargets
   * the runtime call at the sibling slot id (`anthropic-2-api`) instead of
   * overwriting the base entry.
   *
   * Feature-detected: ModelRegistry keeps the shared ModelRuntime in its
   * TS-private `runtime` field, and interactive /login calls
   * `session.modelRuntime.login` — the same instance (ModelRegistry is
   * constructed with it). When either half is missing, /login stays exactly
   * as pi ships it and the user is told once.
   */
  function installLoginPickerIfSupported(ctx: ExtensionContext): void {
    const runtime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
    const hasLogin = typeof (runtime as { login?: unknown } | undefined)?.login === "function";
    if (!hasLogin) {
      if (pickerUnsupportedNotified) return;
      pickerUnsupportedNotified = true;
      log.debug("This pi build exposes no ModelRuntime.login to wrap; /login stays plain pi");
      if (ctx.hasUI) {
        ctx.ui.notify(
          "pi-fallback-provider: this pi build does not expose /login for wrapping, so accounts are picked by pi alone.",
          "warning",
        );
      }
      return;
    }
    // A headless session must never TAKE OVER an installed picker: the deps
    // hold the owning session's ui/model closures, and a child session ends
    // long before the parent's /login. The first install is allowed from any
    // session (see shouldTakeOverPicker).
    if (!shouldTakeOverPicker(ctx, isLoginPickerInstalled(runtime))) {
      log.debug("Headless session: keeping the installed /login account picker");
      return;
    }
    try {
      const result = installLoginPicker({ runtime, deps: loginPickerDeps(runtime, ctx) });
      log.debug(`Login account picker: ${result}`);
    } catch (err) {
      // A throwing session_start handler must not break session boot; /login
      // is untouched when the patch cannot be installed.
      log.warn(`Could not install the /login account picker: ${err}`);
    }
  }

  /**
   * Live deps for one call of the patched login, bound to the session that
   * owns the picker. auth.json reads are KEYS + credential TYPES only (never
   * values), and a missing/unreadable file degrades to "no slots", i.e. plain
   * pi login.
   */
  function loginPickerDeps(runtime: unknown, owner: ExtensionContext): LoginPickerDeps {
    // Providers are resolved through the ModelRuntime captured in the patch
    // FIRST, then the owning session's registry. The runtime outlives every
    // session, so the overwrite guard keeps working after the session that
    // installed the picker is gone (a subagent child used to strand it here).
    // "unavailable" is distinct from "not found": a lookup that could not run
    // must never be reported as an unknown provider, or the login passes
    // through and overwrites the account the picker exists to protect.
    const lookup = (providerId: string): Provider | undefined | "unavailable" => {
      const fromRuntime = (runtime as { getProvider?: unknown } | undefined)?.getProvider;
      if (typeof fromRuntime === "function") {
        try {
          return (fromRuntime as (id: string) => Provider | undefined).call(runtime, providerId);
        } catch (err) {
          // Retry through the session, but only if a session can answer.
          log.debug(`runtime.getProvider("${providerId}") failed: ${err}`);
        }
      }
      const registry = owner.modelRegistry;
      if (!registry || typeof registry.getProvider !== "function") return "unavailable";
      try {
        return registry.getProvider(providerId);
      } catch (err) {
        log.debug(`modelRegistry.getProvider("${providerId}") failed: ${err}`);
        return "unavailable";
      }
    };
    return {
      readAuthKeys: () => {
        try {
          return readAuthKeys(getAgentDir());
        } catch (err) {
          log.debug(`No auth.json for the account picker: ${err}`);
          return [];
        }
      },
      readAuthTypes: () => {
        try {
          return readAuthEntryTypes(getAgentDir());
        } catch (err) {
          log.debug(`No credential types for the account picker: ${err}`);
          return {};
        }
      },
      baseProviderKnown: (providerId) => {
        const found = lookup(providerId);
        // "Cannot tell" must not read as "unknown".
        if (found === "unavailable") return undefined;
        return found !== undefined;
      },
      ensureAliasRegistered: (aliasId, base, type) =>
        ensureAliasProvider(
          lookup,
          aliasId,
          base,
          typeof runtime === "object" && runtime !== null ? runtime : undefined,
          type,
        ),
      unregisterAlias: (aliasId) => {
        try {
          // A rolled-back login (failed or cancelled): the slot this call
          // registered is gone, so publish the map without it — otherwise a
          // consumer keeps resolving the alias of a provider pi no longer has.
          if (unregisterAliasNative(aliasId, typeof runtime === "object" && runtime !== null ? runtime : undefined)) {
            emitAliasMap(pi.events);
          }
        } catch (err) {
          log.warn(`Could not unregister account provider "${aliasId}": ${err}`);
        }
      },
      afterLoginSuccess: (info) => refreshAliasesAfterLogin(info, owner),
      warn: (message) => log.warn(message),
      debug: (message) => log.debug(message),
    };
  }

  /**
   * Make pi recognize a brand-new account id BEFORE the retargeted login, by
   * registering the same native clone Phase 2 builds for stored slots. An id
   * pi already knows (Phase 1/2 registration) needs nothing. Throws when the
   * clone is impossible, so the caller can report it instead of letting pi
   * fail with "Unknown provider".
   */
  function ensureAliasProvider(
    lookup: (providerId: string) => Provider | undefined | "unavailable",
    aliasId: string,
    base: string,
    runtime: object | undefined,
    authType?: string,
  ): boolean {
    const existing = lookup(aliasId);
    if (existing === "unavailable") {
      throw new Error("the provider registry cannot be queried in this session");
    }
    // An existing copy that lacks the method of this login (its slot was
    // logged out and is now re-added with the other credential type) is
    // re-registered with that method; otherwise pi would reject the login as
    // unsupported. Not reported as "registered now": a failed login must not
    // unregister an account the user already had.
    const lacksMethod =
      existing !== undefined &&
      ((authType === "api_key" && existing.auth.apiKey === undefined) ||
        (authType === "oauth" && existing.auth.oauth === undefined));
    if (existing !== undefined && !lacksMethod) return false;
    const baseProvider = lookup(base);
    if (baseProvider === "unavailable") {
      throw new Error("the provider registry cannot be queried in this session");
    }
    if (baseProvider === undefined) {
      // Fail closed: without the base there is nothing to clone, and letting
      // pi run the login on an id it cannot resolve would either fail anyway
      // or (worse) be retargeted by hand onto an account that already exists.
      throw new Error(`cannot resolve base provider "${base}" for the native clone`);
    }
    // Only the method of the login in progress (#39); the post-login sync
    // re-registers the clone from the type pi actually stored.
    registerAliasNative(buildNativeAliasProvider(baseProvider, aliasId, { authType }), runtime);
    // pi can resolve the alias from here on, so publish it NOW: the post-login
    // sync runs with the alias already in the map, its set-change check finds
    // nothing new, and a consumer would only learn about the account when it
    // asks.
    if (recordAliasProvider(aliasId, base)) emitAliasMap(pi.events);
    if (lacksMethod) {
      log.debug(`Re-registered account provider "${aliasId}" for a ${authType} login`);
      return false;
    }
    log.debug(`Registered new account provider "${aliasId}" for the login`);
    return true;
  }

  /**
   * Register a native alias clone and remember it FOR THAT RUNTIME, so a
   * later /reload does not overwrite it with the cached legacy config
   * (aliases.ts §3c). Without the runtime object there is nothing to mark —
   * registration still happens; only the Phase-1 skip degrades off.
   */
  function registerAliasNative(provider: Provider, runtime: object | undefined): void {
    pi.registerProvider(provider);
    if (runtime !== undefined) markNativeAlias(runtime, provider.id);
  }

  /**
   * Unregister a provider this extension owns, then drop its marker.
   *
   * The marker is forgotten ONLY after pi accepted the unregister: when
   * `unregisterProvider` throws, the native clone may still be live, and a
   * cleared marker would let Phase 1 register the cached legacy config over
   * it — the downgrade (and OAuth stub) this marker exists to prevent. A
   * marker that outlives a provider is the benign direction: the next
   * session_start re-registers the slot and re-marks it. The published alias
   * map follows the same rule: a provider that may still be live keeps its
   * entry until pi actually dropped it.
   *
   * Returns whether the published map dropped the id, so a caller that
   * unregisters outside a sync (`/login` rollback) can emit; the sync itself
   * publishes once, through its set-change check in `runAliasSync`.
   */
  function unregisterAliasNative(aliasId: string, runtime: object | undefined): boolean {
    pi.unregisterProvider(aliasId);
    const dropped = forgetAliasProvider(aliasId);
    if (runtime !== undefined) forgetNativeAlias(runtime, aliasId);
    return dropped;
  }

  /**
   * After a successful login: rewrite the alias model cache through the same
   * path /fallback-refresh runs (so `--model <alias>/…` resolves on the next
   * launch) and tell the user which `enabledModels` pattern to add. pi's own
   * account (the bare base id) needs neither. settings.json is never edited.
   *
   * The hint is DEFERRED: this hook runs inside `runtime.login`, and pi's own
   * "Saved API key for …" status line is written the moment that call returns.
   * pi's showStatus replaces the previous status line, so an immediate notify
   * is swallowed within the same tick — verified in the login dialog.
   */
  function refreshAliasesAfterLogin(info: LoginSuccessInfo, ctx: ExtensionContext): void {
    // The owning session can already be gone (a login that outlived its
    // session): reading through a stale ctx throws inside pi's getters, so
    // both reads are guarded and the cache rewrite keeps its own try/catch.
    let synced: SyncAliasesResult | undefined;
    let currentModelId: string | undefined;
    try {
      currentModelId = ctx.model?.id;
      synced = runAliasSync(ctx);
    } catch (err) {
      log.debug(`Alias refresh after login could not run: ${err}`);
    }
    if (info.aliasId === undefined) return;
    const aliasId = info.aliasId;
    const hint = enabledModelsHint(aliasId);
    const example =
      currentModelId === undefined || currentModelId === ""
        ? ""
        : ` (current model: "${enabledModelsModelRef(aliasId, currentModelId)}")`;
    const timer = setTimeout(() => {
      // The session may have ended in the meantime; notify on a dead ctx is a
      // no-op, and the whole hint is UI-only.
      try {
        if (!ctx.hasUI) return;
        ctx.ui.notify(
          synced === undefined
            ? `Saved account ${aliasId}, but the alias cache could not be refreshed (see logs).`
            : `Saved account ${aliasId}. Add "${hint}" to enabledModels in settings.json to include it in the fallback scope${example}.`,
          synced === undefined ? "warning" : "info",
        );
      } catch (err) {
        log.debug(`Could not show the account hint: ${err}`);
      }
    }, LOGIN_HINT_DELAY_MS);
    timer.unref?.();
  }
}
