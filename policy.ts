/**
 * Fallback policy shared by the pi CLI extension and durable continuation
 * hosts (framework-free, Node-free).
 *
 * Three things live here so every host follows the same rule:
 *  - which candidate/account is next: the scoped-model walk the CLI uses
 *    (parseModelEntry, buildModelOrder, indexOfScoped) and the ordered-account
 *    walk for several accounts of one provider (nextAccount);
 *  - pacing: the inter-attempt backoff over repeated fallback switches
 *    (fallbackDelayMs, parseDelayMs, buildDelayPolicy, sleepAbortable) and the
 *    consecutive-error episode that drives it (EpisodeState and helpers);
 *  - resting: an account that ran out rests until its reset time and is
 *    skipped while it rests (markResting, isResting, clearResting, pruneResting,
 *    earliestRestEnd).
 *
 * The banner text helpers stay here too so both hosts say the same words.
 *
 * ZERO pi imports and ZERO Node imports: pure functions (plus timer/AbortSignal
 * for sleepAbortable), so a durable host can import this module.
 */

import { SIGNED_OUT_REST_MS, type RestWhy } from "./classify.ts";

/** Default inter-attempt backoff base (ms); `0` disables the delay. */
export const DEFAULT_DELAY_MS = 2_000;

/** Default inter-attempt backoff cap (ms). */
export const DEFAULT_MAX_DELAY_MS = 60_000;

/** Node's maximum `setTimeout` delay; larger values fire immediately. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Structural view of one scoped model; pi's ScopedModel matches it. */
export interface ScopedModelLike {
  readonly model: { readonly provider: string; readonly id: string };
}

/** Consecutive errored turns since the last successful, aborted, or fresh turn. */
export interface EpisodeState {
  /** Number of consecutive errored turns (0 when no episode is open). */
  attempts: number;
  /** Clock time of the first error in the episode, or undefined when none. */
  firstErrorAt: number | undefined;
  /** Fallback switches completed in this episode (drives the inter-attempt delay). */
  switches: number;
}

/** Exponential inter-attempt backoff policy (disable/cap rules in {@link fallbackDelayMs}). */
export interface FallbackDelayPolicy {
  baseMs: number;
  maxMs: number;
}

/** Env shape for {@link buildDelayPolicy} (a `process.env` subset). */
export interface DelayEnv {
  /** Any other env var (e.g. the rest of `process.env`) is ignored. */
  readonly [name: string]: string | undefined;
  PI_FALLBACK_DELAY_MS?: string | undefined;
  PI_FALLBACK_MAX_DELAY_MS?: string | undefined;
}

/** Fresh episode state (no errors yet). */
export function createEpisodeState(): EpisodeState {
  return { attempts: 0, firstErrorAt: undefined, switches: 0 };
}

/** Record one more errored turn; the first error opens the episode clock. */
export function noteError(state: EpisodeState, now: number): void {
  if (state.firstErrorAt === undefined) state.firstErrorAt = now;
  state.attempts += 1;
}

/** Close the episode (success, abort, fresh prompt, shutdown). */
export function resetEpisode(state: EpisodeState): void {
  state.attempts = 0;
  state.firstErrorAt = undefined;
  state.switches = 0;
}

/** Milliseconds since the first error of the open episode, or 0 when none. */
export function episodeElapsedMs(state: EpisodeState, now: number): number {
  if (state.firstErrorAt === undefined) return 0;
  const elapsed = now - state.firstErrorAt;
  return Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
}

/**
 * Inter-attempt delay before the next fallback switch. The first full pass
 * over the scoped models is immediate (`completedSwitches < cycleLength`);
 * from the second pass the delay grows exponentially from the base: the first
 * switch of pass two waits `baseMs`, then `2×baseMs`, … capped at `maxMs`.
 * `baseMs <= 0`, `maxMs <= 0`, or `NaN` on either disables the delay;
 * `maxMs === Infinity` means no cap; a `cycleLength` below 1 (or non-finite)
 * is treated as 1.
 */
export function fallbackDelayMs(
  policy: FallbackDelayPolicy,
  completedSwitches: number,
  cycleLength: number,
): number {
  if (!Number.isFinite(policy.baseMs) || policy.baseMs <= 0) return 0;
  const switches = Math.floor(completedSwitches);
  if (!Number.isFinite(completedSwitches)) return 0;
  const cycle = Math.max(1, Math.floor(Number.isFinite(cycleLength) ? cycleLength : 1));
  if (switches < cycle) return 0;
  const exponent = Math.min(switches - cycle, 30);
  const delay = policy.baseMs * 2 ** exponent;
  const safe = Number.isSafeInteger(delay) ? delay : Number.MAX_SAFE_INTEGER;
  if (Number.isNaN(policy.maxMs) || policy.maxMs <= 0) return 0;
  if (!Number.isFinite(policy.maxMs)) return safe; // Infinity → no cap
  return Math.min(safe, policy.maxMs);
}

/**
 * Parse an env delay value. Undefined, empty, negative, and non-numeric values
 * fall back; anything else is coerced with `Number()` (so `1e3` and `0x10` are
 * accepted) and floored. `"0"` is valid and disables the delay.
 */
export function parseDelayMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** Build the delay policy from the two env knobs (defaults 2000ms / 60000ms). */
export function buildDelayPolicy(env: DelayEnv): FallbackDelayPolicy {
  return {
    baseMs: parseDelayMs(env.PI_FALLBACK_DELAY_MS, DEFAULT_DELAY_MS),
    maxMs: parseDelayMs(env.PI_FALLBACK_MAX_DELAY_MS, DEFAULT_MAX_DELAY_MS),
  };
}

/** Compact episode duration: `15s`, `2m3s`, `12h35m15s`, `1d3h5m`. */
export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.floor(safe / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d${hours}h${minutes}m`;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

/**
 * Pre-announce banner text. The first failure keeps the original wording; from
 * the second consecutive failure the episode count and elapsed time lead.
 */
export function formatPreAnnounceBanner(next: string, attempts: number, elapsedMs: number): string {
  if (!Number.isFinite(attempts) || attempts <= 1) {
    return `⚠ error — next: ${next} if retries fail`;
  }
  return `⚠ error #${attempts} · retrying for ${formatDuration(elapsedMs)} — next: ${next}`;
}

/**
 * Where a chat went on, short enough to stand behind other words: the account, and its model where the model changed
 * too. The CLI's footer says it, and Pi Roam's one line for the failed tries.
 */
export function nowOn(account: string, model?: string): string {
  return `now on ${account}${model === undefined ? "" : ` (${model})`}`;
}

/** "2 attempts failed · now on anthropic-3": the footer from the switch to the first piece of the answer. */
export function formatSwitchedBanner(attempts: number, now: string): string {
  return `${attempts > 1 ? `${attempts} attempts` : "1 attempt"} failed · ${now}`;
}

/** Raised when the inter-attempt delay is cancelled by the run's abort signal. */
export class DelayAbortedError extends Error {
  constructor() {
    super("Fallback delay aborted");
    this.name = "DelayAbortedError";
  }
}

/** Resolve after `ms`, rejecting with {@link DelayAbortedError} when `signal` aborts. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DelayAbortedError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function cleanup(): void {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    function finish(err?: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    }
    function onAbort(): void {
      finish(new DelayAbortedError());
    }
    timer = setTimeout(() => finish(), Math.min(Math.max(ms, 0), MAX_TIMEOUT_MS));
    // Deliberately NOT unref'd: in a headless `pi -p` run this pending wait is
    // the only ref'd handle, so unref() would let Node exit mid-delay (exit 0,
    // no further switch). The wait always resolves (policy-capped, default 60s;
    // MAX_TIMEOUT_MS guard), so an abort that awaits it cannot hang.
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Scoped-model cycle ordering (pure)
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
export function buildModelOrder<T extends ScopedModelLike>(
  scoped: ReadonlyArray<T>,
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
  scoped: ReadonlyArray<ScopedModelLike>,
  provider: string,
  id: string,
): number {
  return scoped.findIndex((e) => e.model.provider === provider && e.model.id === id);
}

// ---------------------------------------------------------------------------
// Ordered accounts: next account and resting
// ---------------------------------------------------------------------------

/**
 * One account's rest as it is STORED (classify.ts's `Rest`, every field
 * optional but the time) or as an older store wrote it: a bare epoch ms.
 */
export type RestingEntry = { readonly until: number; readonly why?: RestWhy; readonly reset?: number };
export type RestingStored = number | RestingEntry;

/**
 * Resting accounts: account id → when it comes back, and why. An account is
 * resting while its time is still in the future. Kept as a plain record so a
 * host can store or copy it as JSON, and a bare number is still accepted
 * because every store written before 2026-12-23 holds one.
 */
export type RestingUntil = Readonly<Record<string, RestingStored>>;

/** One account's rest in one shape, or undefined when it does not rest. A bare
 * number is a rest whose reason nobody recorded (a store written before the
 * reason traveled with it). */
export function restEntry(resting: RestingUntil | Record<string, RestingStored> | undefined, account: string): RestingEntry | undefined {
  const stored = resting?.[account];
  if (stored === undefined) return undefined;
  if (typeof stored === "number") return Number.isFinite(stored) ? { until: stored } : undefined;
  if (stored === null || typeof stored !== "object") return undefined;
  return Number.isFinite(stored.until) ? stored : undefined;
}

/** The rests to choose by: `resting`, with the accounts that are used up (used-up.ts). Where both know one, the later time stands. */
export function withUsedUp(resting: RestingUntil, usedUp: Readonly<Record<string, RestingEntry>>): RestingUntil {
  const later = Object.entries(usedUp).filter(([account, entry]) => (restEntry(resting, account)?.until ?? 0) < entry.until);
  return Object.fromEntries([...Object.entries(resting), ...later]);
}

/** Whether `account` is resting at `now`. */
export function isResting(resting: RestingUntil | undefined, account: string, now: number): boolean {
  const entry = restEntry(resting, account);
  return entry !== undefined && entry.until > now;
}

/**
 * Mark `account` resting until `until`, KEEPING THE LATER of the two times
 * (owner review, 2026-12-22): a monthly quota that ends on a date must not be
 * shortened by the next dateless rate limit the same account meets. A time not
 * in the future tells nothing new, so it neither shortens nor clears a rest;
 * clearing is `clearResting`'s own job. Returns whether it now rests.
 */
export function markResting(
  resting: Record<string, RestingStored>,
  account: string,
  until: number,
  now: number,
  why?: RestWhy,
  reset?: number,
): boolean {
  if (!Number.isFinite(until) || until <= now) return isResting(resting, account, now);
  const existing = restEntry(resting, account);
  // The LATER time survives, and with it ITS OWN reason: the words must describe
  // the rest that is really in force, never the one that lost.
  if (existing !== undefined && existing.until > until) return true;
  const entry: RestingEntry = { until, ...(why === undefined ? {} : { why }), ...(reset === undefined ? {} : { reset }) };
  resting[account] = why === undefined && reset === undefined ? until : entry;
  return true;
}

/** Clear one account's rest (a person's pick, a replaced credential, a reset). */
export function clearResting(resting: Record<string, RestingStored>, account: string): void {
  delete resting[account];
}

/** Two processes read the clock a moment apart: a rest just written may end this much later than its length from `now`. */
const CLOCK_SLACK_MS = 60_000;

/**
 * Whether a rest is a signed-out one of the length it had until 2026-12-30, a day. Without a time from the provider
 * none is written that long any more, so it is over: the account is asked again, and rests anew if it is still signed out.
 */
export function isOldSignedOutRest(entry: RestingEntry, now: number): boolean {
  return entry.why === "signed-out" && entry.reset === undefined && entry.until > now + SIGNED_OUT_REST_MS + CLOCK_SLACK_MS;
}

/** Drop every rest that is over at `now`. */
export function pruneResting(resting: Record<string, RestingStored>, now: number): void {
  for (const account of Object.keys(resting)) {
    const entry = restEntry(resting, account);
    if (entry === undefined || entry.until <= now || isOldSignedOutRest(entry, now)) delete resting[account];
  }
}

/**
 * The next account in the person's order after `current`, wrapping around,
 * skipping `current` itself and every account still resting at `now`.
 * `undefined` when no other account is eligible (the caller can wait for
 * {@link earliestRestEnd}). When `current` is not in `order`, the walk starts
 * at the first account.
 */
export function nextAccount(
  order: readonly string[],
  current: string,
  options: { resting?: RestingUntil; now?: number } = {},
): string | undefined {
  if (order.length === 0) return undefined;
  const now = options.now ?? 0;
  const at = order.indexOf(current);
  // When current is not in order, start just before index 0 so the first
  // candidate is order[0]. When current is in order, start at its slot and
  // the first step lands on the following account.
  const start = at;
  for (let step = 1; step <= order.length; step++) {
    const candidate = order[(start + step) % order.length];
    if (candidate === current) continue;
    if (isResting(options.resting, candidate, now)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * The earliest time at which one of `order` comes back from resting, at or
 * after `now`; `undefined` when none of them is resting.
 */
export function earliestRestEnd(
  order: readonly string[],
  resting: RestingUntil | undefined,
  now: number,
): number | undefined {
  let earliest: number | undefined;
  for (const account of order) {
    const entry = restEntry(resting, account);
    if (entry === undefined || entry.until <= now) continue;
    if (earliest === undefined || entry.until < earliest) earliest = entry.until;
  }
  return earliest;
}
