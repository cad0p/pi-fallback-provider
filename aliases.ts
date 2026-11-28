/**
 * Multi-account alias helpers (framework-free).
 *
 * This module contains ZERO pi imports so it can be unit-tested with plain
 * vitest. `index.ts` wires these helpers into the live extension API
 * (`pi.registerProvider`, `ctx.modelRegistry`, `ctx.scopedModels`).
 *
 * Sibling-slot convention: any `auth.json` entry shaped `<provider>-<n>[...]`
 * (e.g. `opencode-2`, `opencode-2-work`) becomes a first-class alias provider
 * with the base provider's model catalog, so the automatic fallback can
 * fail over when quota/rate-limit failures are per-account. Non-numeric
 * suffixes (e.g. `opencode-personal`) are NOT recognized.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// §2. Sibling-slot parser + grouping (pure)
// ---------------------------------------------------------------------------

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/**
 * Split an auth entry id at the FIRST `-<digits>` boundary.
 *
 *   opencode-2-work → { base: "opencode", account: "2-work" }
 *   opencode-go-2   → { base: "opencode-go", account: "2" }
 *   opencode-personal → null (non-numeric suffix, not recognized)
 *   opencode          → null (no suffix)
 */
export function parseAliasId(entryId: string): { base: string; account: string } | null {
  for (let i = 0; i < entryId.length - 1; i++) {
    if (entryId[i] === "-" && isDigit(entryId[i + 1])) {
      const base = entryId.slice(0, i);
      if (!base) return null;
      return { base, account: entryId.slice(i + 1) };
    }
  }
  return null;
}

/**
 * Group alias entry ids by base provider. Dedups, sorts each group
 * deterministically, and skips self-mappings.
 */
export function groupSiblings(authKeys: string[]): Map<string, string[]> {
  const groups = new Map<string, Set<string>>();
  for (const key of authKeys) {
    const parsed = parseAliasId(key);
    if (!parsed) continue;
    if (parsed.base === key) continue;
    let set = groups.get(parsed.base);
    if (!set) {
      set = new Set<string>();
      groups.set(parsed.base, set);
    }
    set.add(key);
  }
  const out = new Map<string, string[]>();
  for (const [base, set] of groups) out.set(base, [...set].sort());
  return out;
}

// ---------------------------------------------------------------------------
// §3. Alias-config builder (pure)
// ---------------------------------------------------------------------------

/**
 * Clone source: pi's own `Model<Api>`, so a field pi adds later is typed
 * here automatically; the hand-written mirror of pi's schema is gone.
 * `provider`/`headers` stay on the source and are deleted by the clone.
 *
 * Exact for the source `index.ts` feeds it: `ctx.modelRegistry.getAll()`
 * is typed `Model<Api>[]` and, per pi's `Models` contract, unqualified
 * accessors return chat models only (non-chat types live behind
 * `*OfType`/`getAllModels`), so no cast is needed there.
 */
export type CloneSourceModel = Model<Api>;

/**
 * Per-model config for an alias provider registration / cache entry.
 *
 * Derived from pi's `Model<Api>` minus `provider` (pi's composer sets it to
 * the alias id) and `headers` (pi forces extension per-model headers to
 * `undefined`). The residual hand-written gap is closed: fields pi adds
 * later are typed here. The config is structurally assignable to pi's
 * public `ProviderConfig` input type, so `index.ts` registers it without
 * a cast (see the NOTE in `buildAliasConfig`).
 */
export type AliasModelDef = Omit<Model<Api>, "provider" | "headers">;

/**
 * Legacy `ProviderConfig.oauth` shape for the Phase-1 stub. Structurally
 * assignable to pi's own `oauth` config (parameter types are wide enough
 * for contravariance; the rejecting methods return `Promise<never>`), so
 * index.ts registers the config without a cast.
 */
export interface AliasOAuthStubConfig {
  name: string;
  login: (callbacks: unknown) => Promise<never>;
  refreshToken: (credentials: unknown, signal: AbortSignal) => Promise<never>;
  getApiKey: (credentials: { access: string }) => string;
}

/** Provider-level config built for `pi.registerProvider(aliasId, config)`. */
export interface AliasProviderConfig {
  name?: string;
  baseUrl?: string;
  api?: string;
  headers?: Record<string, string>;
  authHeader?: boolean;
  compat?: Record<string, unknown>;
  models?: AliasModelDef[];
  oauth?: AliasOAuthStubConfig;
}

/**
 * OAuth stub for the Phase-1 legacy registration of an OAuth-credentialed
 * sibling slot. WHY it exists: pi counts a provider as configured for an
 * oauth credential only when the provider carries SOME oauth auth
 * (`checkProviderAuth` short-circuits on credential type + presence, no
 * network). Without it the composed generic api-key auth reads
 * `credential.key` — which an oauth credential lacks — so pi treats the
 * alias as unconfigured at scope-resolution time (BEFORE session_start)
 * and drops `enabledModels`/`--models` entries for it.
 *
 * The stub never performs a flow: Phase 2 replaces the whole registration
 * with the native clone at session_start, before any request. `login` and
 * `refreshToken` therefore reject with a clear error; `getApiKey` still
 * extracts the access token, so even a request that somehow ran through
 * the pre-session registration would carry the stored token. Credential
 * values are never copied, logged or persisted here — the functions close
 * over nothing but the alias id.
 */
export function buildPhase1OAuthStub(aliasId: string, name: string): AliasOAuthStubConfig {
  const unavailable = (what: string): string =>
    `OAuth ${what} for alias "${aliasId}" is not available in the pre-session registration; ` +
    `pi-fallback-provider replaces it with the full provider at session start.`;
  return {
    name,
    login: async () => {
      throw new Error(unavailable("login"));
    },
    refreshToken: async () => {
      throw new Error(unavailable("token refresh"));
    },
    getApiKey: (credentials) => credentials.access,
  };
}

function deepClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => deepClone(v)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = deepClone(v);
    return out as T;
  }
  return value;
}

/**
 * Fields that must never be cloned into an alias model — in the registration
 * config OR the cache file. `provider` is set by pi's composer to the alias
 * id; `headers` are forced to `undefined` for extension models. The rest
 * are credential-bearing or transport-only and are never on a registry model;
 * they are dropped as defence in depth against a caller passing a provider
 * config or a model with injected fields.
 *
 * ONE list, used by both `buildAliasConfig` and `sanitizeModel`: a second
 * list that drifted is how the allowlist dropped `promptCache` and
 * `inputLimits` in the first place.
 */
const CLONE_DENYLIST = ["provider", "headers", "apiKey", "oauth", "streamSimple"] as const;

/** Provider display name for an alias slot: `"<base> (<account>)"`. */
export function aliasDisplayName(base: string, account: string): string {
  return `${base} (${account})`;
}

/** Top-level `api` for a model list — set only when uniform, else undefined. */
function uniformApi(models: Array<{ api?: string }>): string | undefined {
  if (models.length === 0) return undefined;
  const first = models[0].api;
  if (first === undefined) return undefined;
  return models.every((m) => m.api === first) ? first : undefined;
}

/**
 * Build an alias provider config by per-model cloning the base catalog.
 *
 * Clones EVERY field the live model carries (spread-and-delete), so fields pi
 * adds later — inputLimits (pi#9631), samplingParamsByThinkingLevel (pi#9776),
 * and whatever follows — reach aliases with no edit here. A hand-written
 * allowlist silently dropped promptCache (pi#9668) and inputLimits (pi#9631)
 * for as long as they existed, because nothing linked it to pi's schema.
 * Deleted: `CLONE_DENYLIST` — `provider` (pi's composer sets it to the
 * alias id), `headers` (pi forces extension per-model headers to
 * `undefined`), and the credential-bearing `apiKey`/`oauth`/`streamSimple`
 * as defence in depth. Alias auth resolves from the alias's own auth.json
 * slot, so an `apiKey` on the clone would be both wrong and a leak.
 *
 * NOTE on registration: the config is structurally assignable to pi's
 * public `ProviderConfig` input type (the derived `Model<Api>` shape is
 * wider, but structural typing allows it), so `index.ts` registers it
 * directly. Runtime semantics are what the tests cover; a new pi field
 * needs no change here.
 */
export function buildAliasConfig(
  aliasId: string,
  base: string,
  baseModels: CloneSourceModel[],
  opts?: { label?: string },
): AliasProviderConfig {
  const account = opts?.label ?? parseAliasId(aliasId)?.account ?? aliasId;
  const models: AliasModelDef[] = baseModels.map((m) => {
    const def = deepClone(m) as unknown as AliasModelDef & Record<string, unknown>;
    for (const key of CLONE_DENYLIST) delete def[key];
    return def;
  });
  const config: AliasProviderConfig = {
    name: aliasDisplayName(base, account),
    models,
  };
  // Top-level `api` only when uniform across base models (per-model `api`
  // is always set); otherwise omit so per-model values govern.
  const api = uniformApi(baseModels);
  if (api !== undefined) config.api = api;
  return config;
}

// ---------------------------------------------------------------------------
// §3b. Native alias provider clone (pure)
// ---------------------------------------------------------------------------

/**
 * Clone a composed base provider into a NATIVE pi `Provider` for an alias
 * slot, auth included. Unlike the legacy `ProviderConfig` registration —
 * which pi composes with a generic stored-key auth that only reads
 * `credential.key` — the clone shares the base's `auth` object BY
 * IDENTITY, so an OAuth sibling (e.g. a second Claude subscription in
 * `anthropic-2`) authenticates and is refreshed by pi under the alias id.
 *
 * Shape (spike-proven on pi 1.7.0):
 *   - spread of the base: auth, stream/streamSimple, filterModels, baseUrl
 *     and any field pi adds later transfer with no per-field list to drift;
 *   - `id`/`name` re-applied with the existing alias naming, so pickers
 *     can tell accounts apart: the provider is `"<base> (<account>)"` and
 *     every model name gets the same `(<account>)` suffix — models are
 *     matched everywhere by `id`, so the rename is display-only;
 *   - `getModels`/`getAllModels` are closures over the BASE's getters
 *     with the models re-tagged to the alias id, so the alias follows the
 *     live base catalog (including models.json overrides baked into the
 *     composed base) instead of a frozen snapshot;
 *   - `refreshModels`/`refreshModelsAuth` are deleted: the alias must not
 *     fetch or persist a catalog of its own — it mirrors the base, which pi
 *     refreshes itself. (Deleting the copy, never the base's own.)
 *
 * pi then composes the alias's own models.json section over the clone
 * exactly as it does for built-in providers, so §4 inheritance is not
 * needed for the native registration (see syncAliases).
 *
 * Credential values are never read, copied or inspected here: the clone
 * shares the auth OBJECT, and pi resolves credentials through it at
 * request time under the alias id.
 */
export function buildNativeAliasProvider(
  base: Provider,
  aliasId: string,
  opts?: {
    label?: string;
    /**
     * Credential type the slot stores (`auth.json` `type`), or the type of
     * the login about to create it. Narrows the clone's auth to that one
     * method — see aliasAuthFor.
     */
    authType?: string;
  },
): Provider {
  const account = opts?.label ?? parseAliasId(aliasId)?.account ?? aliasId;
  // The same "<name> (<account>)" naming aliasDisplayName gives providers,
  // applied per model so pickers can tell accounts apart.
  const rename = (name: string): string => aliasDisplayName(name, account);
  const displayBase = typeof base.name === "string" && base.name.trim() !== "" ? base.name : base.id;
  const clone: Provider = {
    ...base,
    id: aliasId,
    name: aliasDisplayName(displayBase, account),
    auth: aliasAuthFor(base.auth, opts?.authType),
    getModels: () => base.getModels().map((m) => ({ ...m, provider: aliasId, name: rename(m.name) })),
  };
  if (base.getAllModels) {
    clone.getAllModels = () =>
      base.getAllModels!().map((m) => ({ ...m, provider: aliasId, name: rename(m.name) }));
  }
  // `refreshModelsAuth` is not in the pi-ai version typed here (added in a
  // later pi), so both deletes go through a record view; the fields are
  // runtime-only for the clone either way.
  const mutable = clone as unknown as Record<string, unknown>;
  delete mutable.refreshModels;
  delete mutable.refreshModelsAuth;
  return clone;
}

/**
 * The auth an alias clone exposes: ONLY the method its slot stores.
 *
 * pi's /login lists a provider under "Sign in with an account" when it has
 * `auth.oauth` and under "Sign in with an API key" when it has
 * `auth.apiKey`. A clone sharing both would list an API-key account under
 * the subscription login too, and pi keeps ONE credential per provider id —
 * so a subscription login through that entry would replace the key (#39).
 * Narrowing also keeps the base's env-var key fallback off OAuth aliases.
 *
 * The method objects are still the base's own, by identity: credentials are
 * never read here. With no stored type, or a type the base does not offer,
 * the base auth is kept unchanged (never an empty auth pi cannot use).
 */
export function aliasAuthFor(auth: Provider["auth"], authType: string | undefined): Provider["auth"] {
  if (authType === "api_key" && auth.apiKey !== undefined) return { apiKey: auth.apiKey };
  if (authType === "oauth" && auth.oauth !== undefined) return { oauth: auth.oauth };
  return auth;
}

// ---------------------------------------------------------------------------
// §3c. Per-runtime native-alias marker (Phase 1 / Phase 2 coordination)
// ---------------------------------------------------------------------------

/**
 * Alias ids that are live NATIVE clones, keyed by the ModelRuntime they were
 * registered into.
 *
 * Why per-runtime: pi builds a FRESH ModelRuntime for every `/new`, `/resume`
 * and `/fork` (`createAgentSessionServices` creates one unless the caller
 * passes its own), so the fresh runtime holds no native clones and Phase 1
 * MUST register its cached configs there — skipping them leaves the alias
 * providers missing at scope-resolution time (`enabledModels` entries fail
 * with "No models match pattern"). Only a REUSED runtime — `/reload` keeps the
 * session's runtime, and an in-process child session (pi-subagents) shares the
 * parent's — already has the natives Phase 2 registered; overwriting one with
 * the cached legacy config (`pi.registerProvider(id, config)` deletes the
 * native entry) reopens the downgrade window and fires a catalog refresh each
 * time. So Phase 1 skips an id only when the runtime its registrations are
 * about to land in already holds that native clone.
 *
 * Two pieces of state, both under `Symbol.for` so a module re-evaluation
 * (/reload reloads extension modules) keeps them:
 *
 *   - the id Set lives ON the runtime object itself, so it dies with the
 *     runtime instead of leaking one Set per session generation;
 *   - a small reuse tracker on globalThis answers the question the factory
 *     cannot ask directly — "which runtime will my registrations land in?" —
 *     because the factory runs before the session exists. The tracker is the
 *     runtime of the most recent session_start, cleared when the last live
 *     session ends for any reason OTHER than "reload" (the only transition
 *     that reuses the runtime; a fresh runtime follows "new"/"resume"/"fork",
 *     and the tracker must not point at the dead one). A live session count
 *     keeps an ending child session from clearing the runtime its parent
 *     still uses.
 *
 * The factory cannot see the runtime it targets, so this stays a heuristic:
 * parallel SDK sessions on independent runtimes, or a `/new` while a child
 * session outlives its parent, can point the tracker at the wrong runtime.
 * Both are rare, and the failure directions are asymmetric by design — a
 * wrong skip loses the alias until session_start, a wrong register only
 * costs a re-clone — so when in doubt the tracker is cleared (register).
 */
const NATIVE_ALIAS_IDS = Symbol.for("pi-fallback-provider.native-alias-ids");
const RUNTIME_REUSE = Symbol.for("pi-fallback-provider.runtime-reuse");

interface RuntimeReuseState {
  /** Runtime the next Phase-1 registrations would land in IF it is reused. */
  runtime: object | undefined;
  /** Sessions currently alive (session_start without a matching shutdown). */
  liveSessions: number;
}

function nativeIdsOf(runtime: object): Set<string> {
  const store = runtime as unknown as Record<symbol, Set<string> | undefined>;
  const existing = store[NATIVE_ALIAS_IDS];
  if (existing !== undefined) return existing;
  const created = new Set<string>();
  store[NATIVE_ALIAS_IDS] = created;
  return created;
}

function reuseState(): RuntimeReuseState {
  const store = globalThis as unknown as Record<symbol, RuntimeReuseState | undefined>;
  const existing = store[RUNTIME_REUSE];
  if (existing !== undefined) return existing;
  const created: RuntimeReuseState = { runtime: undefined, liveSessions: 0 };
  store[RUNTIME_REUSE] = created;
  return created;
}

/** Record that `aliasId` is a live native clone registered in `runtime`. */
export function markNativeAlias(runtime: object, aliasId: string): void {
  nativeIdsOf(runtime).add(aliasId);
}

/** Forget it again: the provider was unregistered, or its slot is gone. */
export function forgetNativeAlias(runtime: object, aliasId: string): void {
  nativeIdsOf(runtime).delete(aliasId);
}

/** Is `aliasId` a native clone registered in this exact `runtime`? */
export function isNativeAlias(runtime: object, aliasId: string): boolean {
  return nativeIdsOf(runtime).has(aliasId);
}

/**
 * Note a session_start: its runtime becomes the candidate any reused-runtime
 * registration would land in, and one more live session holds it.
 */
export function trackSessionRuntime(runtime: object): void {
  const state = reuseState();
  state.runtime = runtime;
  state.liveSessions += 1;
}

/**
 * Note a session_shutdown. The runtime is REUSED only when the last live
 * session ends with reason "reload" — every other reason ("new", "resume",
 * "fork", "quit") is followed by a fresh runtime, so the tracker is cleared
 * and the next Phase 1 registers instead of skipping. A child session ending
 * while its parent lives never clears anything.
 */
export function untrackSessionRuntime(reason: string | undefined): void {
  const state = reuseState();
  state.liveSessions = Math.max(0, state.liveSessions - 1);
  if (state.liveSessions > 0) return;
  if (reason !== "reload") state.runtime = undefined;
}

/**
 * The factory-time skip decision for Phase 1: skip `aliasId` only when the
 * runtime the registration is about to land in already holds its native
 * clone. No tracked runtime (startup, fresh runtime ahead, unreachable
 * internals) means REGISTER — the safe direction, since a wrong skip breaks
 * scope resolution for the whole session while a wrong register only costs
 * a re-clone at session_start.
 */
export function shouldSkipNativePhase1(aliasId: string): boolean {
  const state = reuseState();
  if (state.runtime === undefined) return false;
  return isNativeAlias(state.runtime, aliasId);
}

// ---------------------------------------------------------------------------
// §4. models.json inheritance merge (pure) + raw reader
// ---------------------------------------------------------------------------

/** A `models.json` provider section (base or alias). */
export interface ModelsJsonProviderSection {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  oauth?: unknown;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  authHeader?: boolean;
  models?: unknown;
  modelOverrides?: unknown;
  [key: string]: unknown;
}

export type WarnFn = (message: string) => void;

/** Fields inherited from models.json sections. NEVER apiKey/oauth. */
const INHERITED_FIELDS = ["headers", "authHeader", "compat", "baseUrl", "name"] as const;

/**
 * Conditional-fill inheritance from models.json sections.
 *
 * Per field (`headers`, `authHeader`, `compat`, `baseUrl`, `name`): the
 * extension-built alias config wins when set; else the models.json ALIAS
 * section wins; else the BASE section fills the gap; else the field stays
 * absent. `baseUrl` is top-level only — cloned per-model `baseUrl` values
 * are never touched. Header merge is replace-not-merge (no key union).
 * `apiKey`/`oauth` are never copied. Alias-section custom `models` are
 * dropped (pi's provider composition replaces the whole catalog when
 * extension `config.models` is present, so they cannot survive anyway).
 */
export function applyInheritance(
  aliasConfig: AliasProviderConfig,
  baseSection: ModelsJsonProviderSection | undefined,
  aliasSection: ModelsJsonProviderSection | undefined,
): AliasProviderConfig {
  const out: AliasProviderConfig = { ...aliasConfig };
  for (const field of INHERITED_FIELDS) {
    if (out[field] !== undefined) continue;
    const fromAlias = aliasSection?.[field];
    if (fromAlias !== undefined) {
      (out as Record<string, unknown>)[field] = deepClone(fromAlias);
      continue;
    }
    const fromBase = baseSection?.[field];
    if (fromBase !== undefined) {
      (out as Record<string, unknown>)[field] = deepClone(fromBase);
    }
  }
  return out;
}

/**
 * Read one provider section from `<agentDir>/models.json`. Returns undefined
 * when the file is missing (normal — nothing to inherit) or holds no such
 * section. Malformed file → warn + undefined (never throws in the factory
 * path). Read fresh in BOTH phases; the alias cache stores MODELS ONLY.
 */
export function readModelsJsonSection(
  agentDir: string,
  providerId: string,
  warn: WarnFn = console.warn.bind(console),
): ModelsJsonProviderSection | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(agentDir, "models.json"), "utf-8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as { providers?: Record<string, ModelsJsonProviderSection> };
    return parsed?.providers?.[providerId];
  } catch (err) {
    warn(`Could not parse models.json: ${err}`);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// §5. Alias model-cache file helpers
// ---------------------------------------------------------------------------

/** Cache file shape: MODELS ONLY, never keys/credentials. */
export interface AliasCacheEntry {
  base: string;
  account: string;
  models: AliasModelDef[];
}

export interface AliasCacheFile {
  version: 1;
  updatedAt: string;
  aliases: Record<string, AliasCacheEntry>;
}

export const ALIAS_CACHE_VERSION = 1 as const;
export const ALIAS_CACHE_FILENAME = "pi-fallback-alias-models.json";

export function cachePath(agentDir: string): string {
  return join(agentDir, ALIAS_CACHE_FILENAME);
}

/**
 * Rebuild one cached model for the file: spread-and-delete, mirroring
 * `buildAliasConfig` through the same `CLONE_DENYLIST`. Keeping every model
 * field (not an allowlist) means a field pi adds later reaches the Phase-1
 * registration from the cache with no edit here; the denylist keeps
 * pi-managed and credential-bearing fields off disk.
 */
function sanitizeModel(model: AliasModelDef): AliasModelDef {
  const out = deepClone(model) as unknown as AliasModelDef & Record<string, unknown>;
  for (const key of CLONE_DENYLIST) delete out[key];
  return out;
}

function isCacheEntry(value: unknown): value is AliasCacheEntry {
  if (value === null || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return typeof e.base === "string" && typeof e.account === "string" && Array.isArray(e.models);
}

/**
 * Read the alias model cache. Missing file → empty (silent: first launch is
 * normal; Phase 1 escalates to warn only when auth.json holds sibling
 * slots). Corrupt file / version mismatch → warn + empty.
 */
export function readAliasCache(
  agentDir: string,
  warn: WarnFn = console.warn.bind(console),
): Record<string, AliasCacheEntry> {
  let raw: string;
  try {
    raw = readFileSync(cachePath(agentDir), "utf-8");
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AliasCacheFile>;
    if (parsed?.version !== ALIAS_CACHE_VERSION || parsed.aliases === null || typeof parsed.aliases !== "object") {
      warn(`Ignoring alias model cache (unsupported version or shape)`);
      return {};
    }
    const out: Record<string, AliasCacheEntry> = {};
    for (const [aliasId, entry] of Object.entries(parsed.aliases)) {
      if (!isCacheEntry(entry)) {
        warn(`Ignoring malformed cache entry for alias "${aliasId}"`);
        continue;
      }
      out[aliasId] = { base: entry.base, account: entry.account, models: entry.models.map(sanitizeModel) };
    }
    return out;
  } catch (err) {
    warn(`Could not parse alias model cache: ${err}`);
    return {};
  }
}

/**
 * Write the alias model cache atomically (unique tmp + rename). Models are
 * sanitized through `CLONE_DENYLIST`, so even a caller-passed `apiKey`
 * (or any other secret/extra) never reaches disk.
 */
export function writeAliasCache(
  agentDir: string,
  aliases: Record<string, AliasCacheEntry>,
  opts?: { now?: () => string },
): void {
  const sanitized: Record<string, AliasCacheEntry> = {};
  for (const [aliasId, entry] of Object.entries(aliases)) {
    sanitized[aliasId] = {
      base: entry.base,
      account: entry.account,
      models: entry.models.map(sanitizeModel),
    };
  }
  const file: AliasCacheFile = {
    version: ALIAS_CACHE_VERSION,
    updatedAt: opts?.now ? opts.now() : new Date().toISOString(),
    aliases: sanitized,
  };
  const dest = cachePath(agentDir);
  // Unique per writer: every session that loads the extension syncs aliases on
  // session_start (including subagent sessions), so a shared `${dest}.tmp`
  // would let one writer rename the file another is still writing — an ENOENT
  // at best, a partially-written cache at worst.
  const tmp = `${dest}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(file, null, 2), "utf-8");
    renameSync(tmp, dest);
  } catch (err) {
    // Best-effort cleanup so a failed write cannot accumulate unique tmp files;
    // an already-renamed (or never-created) tmp is ignored, and the original
    // error is rethrown so syncAliases can log its warning.
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean up
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// §6. Phase 1 — load-time registration from cache (injectable core)
// ---------------------------------------------------------------------------

/**
 * Read auth.json KEYS only (values are credentials — never read/log them).
 * Throws on missing/malformed file; callers translate that into warn + skip.
 */
export function readAuthKeys(agentDir: string): string[] {
  const raw = readFileSync(join(agentDir, "auth.json"), "utf-8");
  return Object.keys(JSON.parse(raw));
}

/**
 * Read auth.json as a key → credential-type map (`"oauth"` / `"api_key"`).
 * Only the `type` field of each entry is copied out — never any credential
 * value. Entries without a string `type` are omitted. Throws on
 * missing/malformed file, same as readAuthKeys.
 */
export function readAuthEntryTypes(agentDir: string): Record<string, string> {
  const raw = readFileSync(join(agentDir, "auth.json"), "utf-8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const type = (value as { type?: unknown } | null)?.type;
    if (typeof type === "string") out[key] = type;
  }
  return out;
}

export interface Phase1Deps {
  readCache: () => Record<string, AliasCacheEntry>;
  readAuthKeys: () => string[];
  /**
   * Optional key → credential-type map (auth.json `type` fields only).
   * When present, aliases whose stored credential is OAuth get an oauth
   * stub on their legacy registration so pi counts them as configured at
   * scope-resolution time (see buildPhase1OAuthStub). Absent or throwing →
   * no stubs, same behavior as before.
   */
  readAuthTypes?: () => Record<string, string>;
  readSection: (providerId: string) => ModelsJsonProviderSection | undefined;
  register: (aliasId: string, config: AliasProviderConfig) => void;
  /**
   * Is `aliasId` already a live native clone in this process? When it is, the
   * cached legacy config is NOT re-registered over it (see §3c).
   */
  isNative?: (aliasId: string) => boolean;
  warn?: WarnFn;
  debug?: WarnFn;
}

/**
 * Register cached alias providers at extension load (Phase 1).
 *
 * For each cached alias id the base is re-parsed (unparseable ids are
 * skipped with a warn) and §4 inheritance is re-applied with a FRESH
 * models.json read, so user settings changes apply without waiting for
 * `session_start`. Returns the registered alias ids. Never throws — the
 * factory has no `ctx` and must not break extension load.
 *
 * No cache file → registers nothing. Logs at debug, escalating to warn
 * only when auth.json actually contains sibling slots (real degradation
 * vs nothing configured).
 */
export function registerCachedAliases(deps: Phase1Deps): string[] {
  const warn = deps.warn ?? (() => {});
  const debug = deps.debug ?? (() => {});
  let cache: Record<string, AliasCacheEntry>;
  try {
    cache = deps.readCache();
  } catch (err) {
    warn(`Could not read alias model cache: ${err}`);
    return [];
  }
  const ids = Object.keys(cache);
  if (ids.length === 0) {
    let degraded = false;
    try {
      degraded = groupSiblings(deps.readAuthKeys()).size > 0;
    } catch {
      degraded = false;
    }
    (degraded ? warn : debug)(
      `No cached alias models; aliases will register on session_start`,
    );
    return [];
  }
  // Credential types are best-effort: a throwing read degrades to no
  // oauth stubs (the pre-fix behavior) rather than breaking Phase 1.
  let authTypes: Record<string, string> = {};
  try {
    authTypes = deps.readAuthTypes?.() ?? {};
  } catch (err) {
    debug(`Could not read auth entry types, oauth aliases register without the stub: ${err}`);
  }
  const registered: string[] = [];
  for (const [aliasId, entry] of Object.entries(cache)) {
    const parsed = parseAliasId(aliasId);
    if (!parsed) {
      warn(`Skipping cached alias with unparseable id "${aliasId}"`);
      continue;
    }
    // Phase 2 already registered this id as a native clone and it is still
    // live: the legacy config would replace it (and its OAuth auth) with the
    // stub until the next session_start.
    if (deps.isNative?.(aliasId) === true) {
      debug(`Keeping the live native clone of "${aliasId}"`);
      continue;
    }
    const base = entry?.base ?? parsed.base;
    const account = entry?.account ?? parsed.account;
    const models = Array.isArray(entry?.models) ? entry.models : [];
    const rebuilt: AliasProviderConfig = { name: aliasDisplayName(base, account), models };
    const api = uniformApi(models);
    if (api !== undefined) rebuilt.api = api;
    const config = applyInheritance(rebuilt, deps.readSection(base), deps.readSection(aliasId));
    if (authTypes[aliasId] === "oauth") {
      config.oauth = buildPhase1OAuthStub(aliasId, config.name ?? aliasId);
    }
    try {
      deps.register(aliasId, config);
      registered.push(aliasId);
    } catch (err) {
      warn(`Failed to register cached alias "${aliasId}": ${err}`);
    }
  }
  return registered;
}

// ---------------------------------------------------------------------------
// §7. Phase 2 — session_start live-clone + cache rewrite (injectable core)
// ---------------------------------------------------------------------------

export interface SyncAliasesDeps {
  readAuthKeys: () => string[];
  /**
   * auth.json entry id → stored credential `type` (never values). Narrows
   * each native clone to the login method its slot holds (#39). Optional:
   * absent or unreadable → clones keep the base auth unchanged.
   */
  readAuthTypes?: () => Record<string, string>;
  getBaseModels: (base: string) => CloneSourceModel[];
  readSection: (providerId: string) => ModelsJsonProviderSection | undefined;
  register: (aliasId: string, config: AliasProviderConfig) => void;
  /**
   * Optional native-path deps (pi >= the version exposing them — feature-
   * detected in index.ts). `getBaseProvider` returns the live COMPOSED
   * base provider (`ctx.modelRegistry.getProvider`), `registerNative`
   * registers a native `Provider` object (`pi.registerProvider(provider)`).
   * When both are present and the base provider exists, aliases register as
   * native clones (§3b) and inherit the base's auth — including OAuth.
   * Otherwise the legacy ProviderConfig path runs unchanged.
   */
  getBaseProvider?: (base: string) => Provider | undefined;
  registerNative?: (provider: Provider) => void;
  /**
   * Drop a provider registration this extension made (pi.unregisterProvider).
   * Optional: without it the sync still registers and caches, it just cannot
   * clean up a stranded Phase-1 stub.
   */
  unregister?: (aliasId: string) => void;
  /**
   * Alias ids in the cache the PREVIOUS sync wrote. Any of them that no longer
   * has an auth.json slot is unregistered, so a deleted account stops showing
   * up in /login and /model instead of lingering for the process lifetime.
   */
  readPreviousAliasIds?: () => readonly string[];
  writeCache: (aliases: Record<string, AliasCacheEntry>) => void;
  warn?: WarnFn;
  debug?: WarnFn;
}

export interface SyncAliasesResult {
  registered: string[];
  skipped: string[];
  aborted: boolean;
}

/**
 * Live-clone base catalogs into alias providers (Phase 2).
 *
 * Reads auth.json KEYS only (values are never logged); malformed file →
 * warn + abort sync, never throw. Each sibling group resolves the COMPOSED
 * base provider first: when the native deps are present and pi knows the
 * base, every alias registers as a native `Provider` clone (§3b,
 * OAuth-capable) even when the base catalog is still empty — a dynamic
 * provider (copilot, radius) has no models before its first fetch, and
 * skipping it would strand the Phase-1 stub, whose only behaviour is to
 * reject token refresh. Otherwise (no `getProvider`, missing base provider)
 * the legacy path applies fresh models.json inheritance per alias from
 * `getBaseModels` (live composed `ctx.modelRegistry.getAll()`, so base
 * upserts/overrides transfer automatically) and `register`s it (post-bind →
 * immediate effect); an unknown/empty base catalog there warns, skips, and
 * DROPS the Phase-1 registration of those ids so a broken alias is not left
 * behind. The cache is rewritten with the live models in both paths, pruning
 * dead aliases. Idempotent: same-id re-registration replaces.
 */
export function syncAliases(deps: SyncAliasesDeps): SyncAliasesResult {
  const warn = deps.warn ?? (() => {});
  const debug = deps.debug ?? (() => {});
  let keys: string[];
  try {
    keys = deps.readAuthKeys();
  } catch (err) {
    warn(`Could not read auth.json, aborting alias sync: ${err}`);
    return { registered: [], skipped: [], aborted: true };
  }
  let authTypes: Record<string, string> = {};
  try {
    authTypes = deps.readAuthTypes?.() ?? {};
  } catch (err) {
    debug(`Could not read auth.json credential types: ${err}`);
  }
  // Read the previous cache BEFORE the rewrite below overwrites it.
  let previousAliasIds: readonly string[] = [];
  try {
    previousAliasIds = deps.readPreviousAliasIds?.() ?? [];
  } catch (err) {
    debug(`Could not read the previous alias cache: ${err}`);
  }
  const registered: string[] = [];
  const skipped: string[] = [];
  const cache: Record<string, AliasCacheEntry> = {};
  for (const [base, aliasIds] of groupSiblings(keys)) {
    // Resolve the composed base provider FIRST: the native path clones its
    // live getters, so it needs no catalog of its own — requiring one here
    // used to skip dynamic providers and leave their Phase-1 stub live.
    // A throwing getProvider degrades to legacy with a warn rather than
    // aborting the sync — the legacy path is fully functional minus OAuth.
    let baseProvider: Provider | undefined;
    try {
      baseProvider = deps.getBaseProvider?.(base);
    } catch (err) {
      warn(`Could not resolve base provider "${base}" for native clone, falling back to legacy registration: ${err}`);
      baseProvider = undefined;
    }
    const nativePath = baseProvider !== undefined && deps.registerNative !== undefined;
    // The legacy path builds configs from the base catalog, so only it needs
    // one to be non-empty.
    let baseModels: CloneSourceModel[] = [];
    if (!nativePath) {
      try {
        baseModels = deps.getBaseModels(base);
      } catch (err) {
        warn(`Could not list models for base provider "${base}": ${err}`);
        skipped.push(...aliasIds);
        continue;
      }
      if (!baseModels || baseModels.length === 0) {
        warn(`Unknown base provider "${base}" — skipping alias(es) ${aliasIds.join(", ")}`);
        for (const aliasId of aliasIds) {
          // Drop the Phase-1 registration (an OAuth slot's stub can only
          // throw) instead of leaving a broken alias pi still lists.
          try {
            deps.unregister?.(aliasId);
          } catch (err) {
            warn(`Could not unregister alias "${aliasId}": ${err}`);
          }
        }
        skipped.push(...aliasIds);
        continue;
      }
    }
    for (const aliasId of aliasIds) {
      const account = parseAliasId(aliasId)?.account ?? aliasId;
      const nativeProvider = baseProvider;
      const registerNative = deps.registerNative;
      try {
        if (nativeProvider !== undefined && registerNative !== undefined) {
          const provider = buildNativeAliasProvider(nativeProvider, aliasId, { authType: authTypes[aliasId] });
          registerNative(provider);
          registered.push(aliasId);
          // The cache keeps the alias's own (re-tagged, account-suffixed)
          // models so the Phase-1 legacy registration next launch shows the
          // same names Phase 2 will. No §4 inheritance is applied to the
          // native REGISTRATION: pi composes models.json over native
          // providers itself — the base section is already baked into the
          // composed base provider being cloned, and pi applies the alias's
          // own models.json section on top — so inheritance has nothing
          // left to fill. (It never shaped cache models anyway: those are
          // model-level, inheritance is provider-level.)
          cache[aliasId] = { base, account, models: provider.getModels().map((m) => ({ ...m })) };
        } else {
          const config = applyInheritance(
            buildAliasConfig(aliasId, base, baseModels),
            deps.readSection(base),
            deps.readSection(aliasId),
          );
          deps.register(aliasId, config);
          registered.push(aliasId);
          cache[aliasId] = { base, account, models: config.models ?? [] };
        }
      } catch (err) {
        warn(`Failed to sync alias "${aliasId}": ${err}`);
        skipped.push(aliasId);
      }
    }
  }
  try {
    deps.writeCache(cache);
  } catch (err) {
    warn(`Could not write alias model cache: ${err}`);
  }
  // Release providers whose auth.json slot disappeared. Ids still present in
  // auth.json are never touched: those were attempted above and may have been
  // skipped for a transient reason (dynamic base, composition error).
  const currentIds = new Set(Object.keys(cache));
  const presentIds = new Set(keys);
  for (const aliasId of previousAliasIds) {
    if (currentIds.has(aliasId) || presentIds.has(aliasId)) continue;
    try {
      deps.unregister?.(aliasId);
      debug(`Unregistered stale alias "${aliasId}"`);
    } catch (err) {
      warn(`Could not unregister stale alias "${aliasId}": ${err}`);
    }
  }
  debug(`Alias sync: ${registered.length} registered, ${skipped.length} skipped`);
  return { registered, skipped, aborted: false };
}

// ---------------------------------------------------------------------------
// §8. Cycle ordering over live ctx.scopedModels (pure)
// ---------------------------------------------------------------------------

/** Split a "provider/id" string (id may contain slashes). */
export function parseModelEntry(s: string): { provider: string; id: string } {
  const slash = s.indexOf("/");
  if (slash === -1) return { provider: "", id: s };
  return { provider: s.slice(0, slash), id: s.slice(slash + 1) };
}

/**
 * Build the ordered list of models to try: walk the live scope from the
 * cursor, skipping the current model. Empty scope → no candidates.
 */
export function buildModelOrder(
  scoped: ReadonlyArray<ScopedModel>,
  currentProvider: string,
  currentId: string,
  cursor: number,
): Array<{ provider: string; id: string }> {
  if (scoped.length === 0) return [];
  const start = ((cursor % scoped.length) + scoped.length) % scoped.length;
  const order: Array<{ provider: string; id: string }> = [];
  for (let i = 0; i < scoped.length; i++) {
    const entry = scoped[(start + i) % scoped.length];
    if (entry.model.provider === currentProvider && entry.model.id === currentId) continue;
    order.push({ provider: entry.model.provider, id: entry.model.id });
  }
  return order;
}

/** Index of a provider/id in the live scope (-1 when absent). */
export function indexOfScoped(
  scoped: ReadonlyArray<ScopedModel>,
  provider: string,
  id: string,
): number {
  return scoped.findIndex((e) => e.model.provider === provider && e.model.id === id);
}

