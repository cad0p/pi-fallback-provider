/**
 * /login account picker (multi-account, Phase 2).
 *
 * pi's /login stores a credential under the provider id you picked, so a
 * second Anthropic subscription would overwrite `anthropic`. This module
 * wraps the shared `ModelRuntime.login` and, when the base provider already
 * has a stored credential of the SAME type, asks which account the login is
 * for — then retargets the call at the sibling slot id
 * (`<base>-<n>[-<nick>]`), which the alias machinery in `aliases.ts` already
 * registers as a first-class provider.
 *
 * Two rules shape the whole file:
 *   1. **Never break /login.** Anything unexpected — unreadable auth.json,
 *      unknown provider, alias target, missing dialog — falls through to
 *      pi's original login untouched.
 *   2. **Never touch credential VALUES.** Only auth.json `type` fields and
 *      entry ids are read; nothing secret is logged, returned or persisted
 *      here.
 *
 * Framework-free: pi is imported for TYPES only, so the whole flow is
 * unit-testable with plain fakes (see login-picker.test.ts).
 */

import type { AuthInteraction, AuthPrompt, AuthType, LoginOptions } from "@earendil-works/pi-ai";

import { parseAliasId } from "./aliases";

// ---------------------------------------------------------------------------
// §1. Wording (kept in one place so tests and README agree)
// ---------------------------------------------------------------------------

/** Selector title, rendered inside pi's own login dialog. */
export const PICKER_MESSAGE = "Which account is this login for?";
/** Option id for "create a new slot" — never a provider id we list. */
export const ADD_NEW_OPTION_ID = "__pi_fallback_add_new_account__";
export const ADD_NEW_OPTION_LABEL = "Add new account…";
export const ACCOUNT_NUMBER_MESSAGE = "Account number";
export const NICKNAME_MESSAGE = "Nickname for this account (optional)";
export const NICKNAME_PLACEHOLDER = "lowercase letters, digits, dashes";
/** Re-ask budget before an invalid reply turns into a clear error. */
export const MAX_INPUT_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// §2. Slots (pure)
// ---------------------------------------------------------------------------

/** One stored credential the picker can offer for a base provider. */
export interface AccountSlot {
  /** auth.json entry id: the bare base id, or `<base>-<n>[-<nick>]`. */
  id: string;
  /** Account as the user sees it: "1" for the bare base id, else the suffix. */
  account: string;
  /** Leading integer of `account` (always >= 1). */
  number: number;
}

function leadingNumber(account: string): number | undefined {
  const match = /^\d+/.exec(account);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Account number of one auth entry id for `base`: the bare base id counts as
 * account 1, an alias id ("opencode-2-work") as its leading integer.
 * Returns undefined when the id is not a slot of that base.
 */
export function accountNumberOf(entryId: string, base: string): number | undefined {
  if (entryId === base) return 1;
  const parsed = parseAliasId(entryId);
  if (!parsed || parsed.base !== base) return undefined;
  return leadingNumber(parsed.account);
}

function compareSlots(a: AccountSlot, b: AccountSlot): number {
  if (a.number !== b.number) return a.number - b.number;
  if (a.account !== b.account) return a.account < b.account ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Stored slots of `base` whose credential TYPE matches the login being
 * attempted: an OAuth login lists only oauth slots, an API-key login only
 * key slots. Reads auth.json KEYS plus the per-entry `type` map — never a
 * credential value. Sorted by account number, then suffix.
 */
export function collectSlots(args: {
  base: string;
  type: AuthType;
  authKeys: readonly string[];
  authTypes: Record<string, string>;
}): AccountSlot[] {
  const slots = new Map<string, AccountSlot>();
  for (const key of args.authKeys) {
    if (args.authTypes[key] !== args.type) continue;
    if (key === args.base) {
      slots.set(key, { id: key, account: "1", number: 1 });
      continue;
    }
    const parsed = parseAliasId(key);
    if (!parsed || parsed.base !== args.base) continue;
    const number = leadingNumber(parsed.account);
    if (number === undefined) continue;
    slots.set(key, { id: key, account: parsed.account, number });
  }
  return [...slots.values()].sort(compareSlots);
}

/**
 * The selector pi renders for a matching base: one Replace per slot + Add.
 * `signal` is forwarded when present: pi only cancels a prompt that carries
 * one, so a login aborted mid-dialog otherwise waits forever.
 */
export function buildAccountSelectPrompt(
  base: string,
  slots: readonly AccountSlot[],
  signal?: AbortSignal,
): AuthPrompt {
  const options = [
    ...slots.map((slot) => ({ id: slot.id, label: `Replace ${slot.account}` })),
    { id: ADD_NEW_OPTION_ID, label: ADD_NEW_OPTION_LABEL },
  ];
  return signal === undefined
    ? { type: "select", message: PICKER_MESSAGE, options }
    : { type: "select", message: PICKER_MESSAGE, options, signal };
}

/** Account numbers already used by ANY slot of `base`, credential type aside. */
export function usedAccountNumbers(base: string, authKeys: readonly string[]): number[] {
  const used = new Set<number>();
  for (const key of authKeys) {
    const number = accountNumberOf(key, base);
    if (number !== undefined) used.add(number);
  }
  return [...used].sort((a, b) => a - b);
}

/**
 * Smallest unused account number for `base`, where the bare base id counts
 * as 1. The picker offers it as the placeholder, so a blank reply lands on
 * the lowest free slot instead of clobbering an account.
 */
export function nextFreeNumber(base: string, authKeys: readonly string[]): number {
  const used = new Set(usedAccountNumbers(base, authKeys));
  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}

/**
 * Provider id for an account: number 1 without a nickname IS the base id
 * (pi's own entry); everything else becomes `<base>-<n>[-<nick>]`. No
 * automatic suffix — a slot only carries what the user typed.
 */
export function accountIdFor(base: string, number: number, nickname?: string): string {
  const nick = nickname !== undefined && nickname.trim() !== "" ? nickname.trim() : undefined;
  if (number === 1 && nick === undefined) return base;
  return `${base}-${number}${nick === undefined ? "" : `-${nick}`}`;
}

// ---------------------------------------------------------------------------
// §3. Input validation (pure)
// ---------------------------------------------------------------------------

export type ParsedInput<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Account-number reply: empty accepts the placeholder (undefined value),
 * otherwise a positive whole number.
 */
export function parseAccountInput(raw: string): ParsedInput<number | undefined> {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, reason: "the account number must be a whole number" };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    return { ok: false, reason: "the account number must be 1 or greater" };
  }
  return { ok: true, value };
}

/**
 * Optional nickname reply: empty means "no nickname" (undefined), otherwise
 * lowercased and limited to `[a-z0-9-]+`. Dashes are NOT auto-suffixed onto
 * the account number — the caller joins id and nickname.
 */
export function parseNicknameInput(raw: string): ParsedInput<string | undefined> {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  const lower = trimmed.toLowerCase();
  if (!/^[a-z0-9-]+$/.test(lower)) {
    return { ok: false, reason: "a nickname may only contain lowercase letters, digits and dashes" };
  }
  return { ok: true, value: lower };
}

// ---------------------------------------------------------------------------
// §4. Passthrough decision (pure)
// ---------------------------------------------------------------------------

export type LoginPlan =
  | { kind: "passthrough"; reason: "alias-target" | "unknown-provider" | "no-matching-slot" }
  | { kind: "refuse"; message: string }
  | { kind: "pick"; base: string; slots: AccountSlot[]; authTypes: Record<string, string> };

export interface PlanLoginArgs {
  providerId: string;
  type: AuthType;
  authKeys: readonly string[];
  authTypes: Record<string, string>;
  /**
   * Is `providerId` a provider pi knows (composed built-in or extension)?
   * `undefined` means the lookup itself is unavailable (no live session AND a
   * pi build without `runtime.getProvider`): the caller must NOT read that as
   * "unknown", or a login would pass through and overwrite an account.
   */
  baseProviderKnown: (providerId: string) => boolean | undefined;
}

/**
 * Decide whether a login needs the picker.
 *
 * Pass through when:
 *   - the provider id is itself an alias of a known base (`anthropic-2`):
 *     the caller already chose the slot (an alias id whose base cannot be
 *     resolved also passes: the user picked that exact id);
 *   - pi does not know the provider id (nothing to clone from) — only when the
 *     lookup can actually answer; "cannot tell" keeps asking (fail closed);
 *   - pi's own entry (the bare base id) is empty AND no sibling slot of this
 *     base carries the credential type being used — the first login of an
 *     account creates pi's own entry and must not be interrupted.
 *
 * When pi's own entry holds a credential of the OTHER type (a subscription
 * while an API key is being added), the picker still runs: pi stores one
 * credential per provider id, so passing through would silently overwrite
 * that account. Replace then lists only same-type slots (possibly none), and
 * Add new is always offered.
 */
export function planLogin(args: PlanLoginArgs): LoginPlan {
  const parsedSelf = parseAliasId(args.providerId);
  if (parsedSelf !== null && args.baseProviderKnown(parsedSelf.base) !== false) {
    // A login aimed straight at an account that stores the OTHER credential
    // type would replace it (pi keeps one credential per id). The clone only
    // offers its own method (#39), so this is defense in depth for any
    // caller that names the alias directly.
    const stored = args.authTypes[args.providerId];
    if (stored !== undefined && stored !== args.type) {
      return {
        kind: "refuse",
        message:
          `Account "${args.providerId}" holds a different kind of credential; this login would replace it. ` +
          `Use /login → ${parsedSelf.base} → "${ADD_NEW_OPTION_LABEL}" to add the account instead.`,
      };
    }
    return { kind: "passthrough", reason: "alias-target" };
  }
  // `undefined` (lookup unavailable) must not become a passthrough: pi stores
  // one credential per provider id, so a blind pass-through is how a
  // subscription gets overwritten. Ask, and let the Add path fail loudly if
  // the provider cannot be registered.
  if (args.baseProviderKnown(args.providerId) === false) {
    return { kind: "passthrough", reason: "unknown-provider" };
  }
  const slots = collectSlots({
    base: args.providerId,
    type: args.type,
    authKeys: args.authKeys,
    authTypes: args.authTypes,
  });
  // A present entry counts even when its stored type is missing or one we do
  // not know (an older auth.json, a hand edit, a credential kind pi grew
  // later): the id holds SOMETHING, and passing through would overwrite it.
  // Fail closed — the picker then offers Add new with only same-type slots
  // listed, which is the whole point.
  const baseOccupied = args.authKeys.includes(args.providerId);
  if (slots.length === 0 && !baseOccupied) return { kind: "passthrough", reason: "no-matching-slot" };
  return { kind: "pick", base: args.providerId, slots, authTypes: args.authTypes };
}

// ---------------------------------------------------------------------------
// §5. Interactive flow (injectable)
// ---------------------------------------------------------------------------

/** The slice of pi's `AuthInteraction` this module uses. */
export interface LoginInteractionLike {
  readonly signal?: AbortSignal;
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: unknown): void;
}

/** `ModelRuntime.login`, structurally. */
export type LoginFn = (
  providerId: string,
  type: AuthType,
  interaction: AuthInteraction,
  options?: LoginOptions,
) => Promise<unknown>;

/** What `afterLoginSuccess` gets: which account that login just stored. */
export interface LoginSuccessInfo {
  base: string;
  /** The sibling slot id, or undefined when pi's own (bare base) entry was replaced. */
  aliasId: string | undefined;
  type: AuthType;
}

export interface LoginPickerDeps {
  /** auth.json entry ids. Never values. */
  readAuthKeys(): readonly string[];
  /** auth.json entry id → credential `type` ("oauth" / "api_key"). Never values. */
  readAuthTypes(): Record<string, string>;
  /**
   * Is `providerId` a provider pi knows? Answered from the ModelRuntime
   * captured in the patch, so it stays correct when the owning session (and
   * its ctx) is gone; `undefined` = the lookup is unavailable (see
   * `PlanLoginArgs.baseProviderKnown`).
   */
  baseProviderKnown(providerId: string): boolean | undefined;
  /**
   * Make pi recognize `aliasId`: register the native clone of `base` before
   * the retargeted login runs. Returns true when THIS call registered it (so a
   * failed login can unregister it again). Throws when that is impossible.
   */
  ensureAliasRegistered(aliasId: string, base: string, type: AuthType): boolean;
  /**
   * Drop a provider this extension registered — a clone whose first login was
   * cancelled or rejected, so a phantom account never reaches /login or /model.
   */
  unregisterAlias?(aliasId: string): void;
  /**
   * Post-success hook: rewrite the alias model cache and tell the user which
   * `enabledModels` pattern to add. Never edits settings.json.
   */
  afterLoginSuccess(info: LoginSuccessInfo): void;
  warn(message: string): void;
  debug?(message: string): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the picker and return the provider id the login should target.
 * Cancellation is NOT caught: pi's dialog rejects with `Login cancelled`
 * and that rejection reaches the caller unchanged, which is exactly how
 * pi's own cancel is handled downstream.
 */
/**
 * The part of pi's interaction the prompts need. `signal` is REQUIRED to be
 * forwarded onto every prompt: pi only races a prompt against an abort when
 * the prompt itself carries a signal (`showAuthPrompt`), so without it a
 * cancelled login leaves the prompt pending and `runtime.login` never settles.
 */
type PromptSession = Pick<LoginInteractionLike, "prompt"> & { readonly signal?: AbortSignal };

export async function chooseAccount(
  args: {
    base: string;
    slots: readonly AccountSlot[];
    /** Credential type of the login being attempted (enables the clobber guard). */
    type?: AuthType;
    /** auth.json entry id → stored credential type. Never values. */
    authTypes?: Record<string, string>;
  },
  interaction: PromptSession,
  deps: Pick<LoginPickerDeps, "readAuthKeys"> & { debug?: (message: string) => void },
): Promise<string> {
  const selected = await interaction.prompt(
    buildAccountSelectPrompt(args.base, args.slots, interaction.signal),
  );
  const existing = args.slots.find((slot) => slot.id === selected);
  if (existing) return existing.id;
  if (selected !== ADD_NEW_OPTION_ID) {
    throw new Error(`Unexpected account selection "${selected}"`);
  }
  const suggested = suggestNextNumber(args.base, args.slots, deps);
  // Clobber guard: an Add that names an id already holding a credential of
  // the OTHER type (typing "1" for pi's subscription entry during an API-key
  // login) would overwrite that account — pi keeps one credential per id.
  // Same-type ids are a legitimate Replace and pass.
  let conflict = "";
  for (let attempt = 0; attempt < MAX_INPUT_ATTEMPTS; attempt += 1) {
    const number = await askAccountNumber(interaction, suggested, conflict);
    const nickname = await askNickname(interaction);
    const id = accountIdFor(args.base, number, nickname);
    const storedType = args.authTypes?.[id];
    if (args.type === undefined || storedType === undefined || storedType === args.type) return id;
    conflict = `${id} already holds a different kind of credential; pick another number or nickname`;
  }
  throw new Error(`Could not pick a free account: ${conflict}.`);
}

function suggestNextNumber(
  base: string,
  slots: readonly AccountSlot[],
  deps: Pick<LoginPickerDeps, "readAuthKeys"> & { debug?: (message: string) => void },
): number {
  try {
    return nextFreeNumber(base, deps.readAuthKeys());
  } catch (error) {
    // auth.json unreadable but the picker already has slots in hand: keep
    // going with a number above every account we know about.
    deps.debug?.(`Could not read auth.json for the next account number: ${errorMessage(error)}`);
    return Math.max(0, ...slots.map((slot) => slot.number)) + 1;
  }
}

function promptSignal(interaction: PromptSession): { signal?: AbortSignal } {
  // Spread rather than `signal: undefined`: an AuthPrompt with no signal must
  // stay exactly as before for callers that never abort anything.
  return interaction.signal === undefined ? {} : { signal: interaction.signal };
}

async function askAccountNumber(
  interaction: PromptSession,
  suggested: number,
  initialReason = "",
): Promise<number> {
  let reason = initialReason;
  for (let attempt = 0; attempt < MAX_INPUT_ATTEMPTS; attempt += 1) {
    const raw = await interaction.prompt({
      type: "text",
      message: reason === "" ? ACCOUNT_NUMBER_MESSAGE : `${ACCOUNT_NUMBER_MESSAGE} (${reason})`,
      placeholder: String(suggested),
      ...promptSignal(interaction),
    });
    const parsed = parseAccountInput(raw);
    if (parsed.ok) return parsed.value ?? suggested;
    reason = parsed.reason;
  }
  throw new Error(`Could not read the account number: ${reason}.`);
}

async function askNickname(interaction: PromptSession): Promise<string | undefined> {
  let reason = "";
  for (let attempt = 0; attempt < MAX_INPUT_ATTEMPTS; attempt += 1) {
    const raw = await interaction.prompt({
      type: "text",
      message: reason === "" ? NICKNAME_MESSAGE : `${NICKNAME_MESSAGE} (${reason})`,
      placeholder: NICKNAME_PLACEHOLDER,
      ...promptSignal(interaction),
    });
    const parsed = parseNicknameInput(raw);
    if (parsed.ok) return parsed.value;
    reason = parsed.reason;
  }
  throw new Error(`Could not read the account nickname: ${reason}.`);
}

// ---------------------------------------------------------------------------
// §5b. Which session owns the picker (pure)
// ---------------------------------------------------------------------------

/**
 * Which session OWNS the picker — one question, asked on every session_start.
 *
 * The deps a patched login runs with belong to exactly one session: they
 * report through its `ui`/`model` and resolve providers through its registry
 * as a last resort. That makes "who owns the picker" and "whose deps are
 * installed" the same decision, which is why this is one predicate and not
 * two — an earlier split (a separate "which ctx do I report through" flag)
 * left the deps half untestable, since both policies happened to agree.
 *
 * The rules, both about a session that dies before the login it enabled:
 *
 *   - the FIRST session always takes the picker, whatever its kind: a
 *     prompt-capable caller may have no UI session at all, and the overwrite
 *     guard must be alive there too;
 *   - after that, only a UI session may take it over. A headless session
 *     (pi-subagents child, `pi -p`, SDK) shares the parent's ModelRuntime but
 *     ends long before the parent's /login, so letting it own the deps would
 *     hand the picker a dead ctx.
 */
export interface PickerSession {
  /** pi's `ctx.hasUI`: the session can show dialogs and notifications. */
  hasUI: boolean;
}

/** May `candidate` take the picker over (install, or refresh its deps)? */
export function shouldTakeOverPicker(
  candidate: PickerSession,
  alreadyInstalled: boolean,
): boolean {
  if (!alreadyInstalled) return true;
  return candidate.hasUI;
}

// ---------------------------------------------------------------------------
// §6. Runtime patch (idempotent)
// ---------------------------------------------------------------------------

/**
 * `Symbol.for`, so a /reload that re-evaluates this module (or a second copy
 * of it) still finds the state of the patch already installed on the runtime.
 */
const PATCH_KEY = Symbol.for("pi-fallback-provider.login-picker");

interface PatchState {
  original: LoginFn;
  /** Replaced on every session_start so the live session is what we notify. */
  deps: LoginPickerDeps;
}

export type InstallLoginPickerResult = "installed" | "refreshed" | "unsupported";

/**
 * Is the patch already installed on this runtime? `index.ts` uses it to refuse
 * a DEPS REFRESH from a headless session (a subagent child shares the parent
 * runtime but its ctx dies with the child), while still allowing the first
 * install — `pi login` has no UI session and needs the guard too.
 */
export function isLoginPickerInstalled(runtime: unknown): boolean {
  const target = runtime as Record<PropertyKey, unknown> | null | undefined;
  if (target === null || target === undefined || typeof target !== "object") return false;
  return (target[PATCH_KEY] as PatchState | undefined) !== undefined;
}

/**
 * Wrap `runtime.login` exactly once.
 *
 * The ModelRuntime outlives a session (and /reload), so a second call does
 * NOT nest another wrapper: it only swaps the deps of the live extension
 * instance (new `ui`/`model`/registry closures). Returns "unsupported" when
 * this pi build has no `login` to wrap, which `index.ts` turns into a
 * one-time, UI-gated notice and a plain /login.
 */
export function installLoginPicker(args: {
  runtime: unknown;
  deps: LoginPickerDeps;
}): InstallLoginPickerResult {
  const runtime = args.runtime as (Record<PropertyKey, unknown> & { login?: unknown }) | null | undefined;
  if (runtime === null || runtime === undefined || typeof runtime !== "object") return "unsupported";
  const existing = runtime[PATCH_KEY] as PatchState | undefined;
  if (existing !== undefined) {
    existing.deps = args.deps;
    return "refreshed";
  }
  if (typeof runtime.login !== "function") return "unsupported";
  const state: PatchState = {
    original: (runtime.login as LoginFn).bind(runtime),
    deps: args.deps,
  };
  const patched: LoginFn = (providerId, type, interaction, options) =>
    runLogin(state, providerId, type, interaction, options);
  // defineProperty, not assignment: the wrapper stays non-enumerable like
  // the prototype method it replaces, so a spread / for-in over the runtime
  // never sees it.
  Object.defineProperty(runtime, "login", {
    value: patched,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(runtime, PATCH_KEY, {
    value: state,
    writable: false,
    configurable: true,
    enumerable: false,
  });
  return "installed";
}

async function runLogin(
  state: PatchState,
  providerId: string,
  type: AuthType,
  interaction: AuthInteraction,
  options?: LoginOptions,
): Promise<unknown> {
  const deps = state.deps;
  const passThrough = () => state.original(providerId, type, interaction, options);
  // A caller with no dialog (headless / SDK) cannot be asked, but it can
  // still be REFUSED: the cross-type alias check below runs for every caller
  // (#39). Only the interactive pick is skipped without a dialog.
  const promptFn = (interaction as Partial<AuthInteraction> | null | undefined)?.prompt;
  const canPrompt = typeof promptFn === "function";
  let plan: LoginPlan;
  try {
    plan = planLogin({
      providerId,
      type,
      authKeys: deps.readAuthKeys(),
      authTypes: deps.readAuthTypes(),
      baseProviderKnown: deps.baseProviderKnown,
    });
  } catch (error) {
    // Reading auth.json failed: pi's own login reports the real problem.
    deps.debug?.(`Account picker skipped (${errorMessage(error)})`);
    return passThrough();
  }
  if (plan.kind === "passthrough") {
    deps.debug?.(`Account picker passthrough for "${providerId}" (${plan.reason})`);
    return passThrough();
  }
  if (plan.kind === "refuse") throw new Error(plan.message);
  if (!canPrompt) {
    deps.debug?.(`Account picker skipped for "${providerId}" (no dialog to ask in)`);
    return passThrough();
  }
  // Cancellation propagates unchanged: pi's caller maps its "Login cancelled"
  // rejection back to the provider picker, exactly like its own dialogs.
  const target = await chooseAccount(
    { base: plan.base, slots: plan.slots, type, authTypes: plan.authTypes },
    interaction,
    deps,
  );
  // True only when THIS call registered the id: a login that is cancelled or
  // rejected after this point must not leave a phantom provider behind.
  let registeredNow = false;
  if (target !== plan.base) {
    try {
      registeredNow = deps.ensureAliasRegistered(target, plan.base, type);
    } catch (error) {
      throw new Error(`Could not prepare account "${target}" for login: ${errorMessage(error)}`);
    }
  }
  let credential: unknown;
  try {
    credential = await state.original(target, type, interaction, options);
  } catch (error) {
    if (registeredNow) {
      try {
        deps.unregisterAlias?.(target);
      } catch (cleanupError) {
        deps.debug?.(`Could not unregister "${target}": ${errorMessage(cleanupError)}`);
      }
    }
    throw error;
  }
  try {
    deps.afterLoginSuccess({
      base: plan.base,
      aliasId: target === plan.base ? undefined : target,
      type,
    });
  } catch (error) {
    // The credential IS saved at this point; a cache hiccup must not turn a
    // successful login into a failure notice.
    deps.warn(`Login to "${target}" succeeded, but the alias refresh failed: ${errorMessage(error)}`);
  }
  return credential;
}

// ---------------------------------------------------------------------------
// §7. enabledModels hint (pure)
// ---------------------------------------------------------------------------

/**
 * The `enabledModels` pattern that scopes a whole account. Aliases are
 * providers, so one pattern covers every model of the slot.
 */
export function enabledModelsHint(aliasId: string): string {
  return `${aliasId}/*`;
}

/**
 * One concrete `enabledModels` entry for the session's current model, so a
 * user who scopes by model can paste it as-is instead of deriving it.
 */
export function enabledModelsModelRef(aliasId: string, modelId: string): string {
  return `${aliasId}/${modelId}`;
}
