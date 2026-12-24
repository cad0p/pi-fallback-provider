/**
 * The settle-switch loop: ONE behaviour for every host that moves a run to the
 * next candidate (framework-free, Node-free; pure policy + `AbortSignal`).
 *
 * The pi CLI extension established this behaviour against real providers, and
 * it is the behaviour the durable halves must follow — not a second opinion
 * (owner ruling 2026-12-22, "The cli approach is tried and tested don't
 * reinvent the wheel reuse it. It has worked well."). What that means, and
 * what this module holds:
 *
 *  - a switch happens after ANY terminal error the host's own retries did not
 *    fix; a person's stop never switches (the caller decides that, and passes
 *    the abort signal here so a wait in progress ends at once);
 *  - consecutive switches are PACED: the first full pass over the candidates is
 *    immediate, then the wait grows exponentially from the policy's base up to
 *    its cap, so a quota window is paced instead of hammered at provider speed;
 *  - the episode (consecutive errors, first-error clock, switches) is the one
 *    `EpisodeState` from policy.ts, so a banner, a chat line and the delay all
 *    count the same thing;
 *  - candidates are tried in order and a candidate the host cannot switch to
 *    (no auth, a refused configure) is skipped rather than ending the pass —
 *    one unusable account must not cost the whole fallback;
 *  - the failed attempt is never replayed here: the caller omits it from model
 *    context (the CLI's `context_edit` draft) or does not add one (a slice
 *    submits a `continue`, which injects no message).
 *
 * The caller keeps everything host-specific: what a candidate is (a scoped
 * model, an account), how a switch is performed, what is said afterwards.
 */

import {
  fallbackDelayMs,
  sleepAbortable,
  type EpisodeState,
  type FallbackDelayPolicy,
} from "./policy.ts";

/** What one call to {@link runSettleSwitch} needs. */
export interface SettleSwitchOptions<T> {
  /** The candidates, in the order they are tried. */
  readonly candidates: readonly T[];
  /** A candidate's name for logs and diagnostics (`provider/id`, an account id). */
  readonly label: (candidate: T) => string;
  /** The open episode: its `switches` count is read, and incremented on a switch. */
  readonly episode: EpisodeState;
  /** The inter-attempt backoff policy. */
  readonly delay: FallbackDelayPolicy;
  /** The cycle length the delay is measured against (scope size, account count). */
  readonly cycleLength: number;
  /**
   * Perform the switch. `false` (or a thrown error) means this candidate cannot
   * be used and the pass moves on to the next one.
   */
  readonly switchTo: (candidate: T) => Promise<boolean>;
  /** Told before the inter-attempt delay, with how long it takes. */
  readonly onDelay?: (ms: number) => Promise<void>;
  readonly debug: (...args: unknown[]) => void;
  /**
   * The host's own abort signal. pi clears the agent run before
   * `agent_before_settle` (earendil-works/pi#10928), so a CLI run normally has
   * none; a durable host may pass its stop here.
   */
  readonly signal?: AbortSignal;
  /**
   * Watch for a person's cancel request (Escape, `/fallback-cancel`) during the
   * wait, and answer a disposer called on every exit path. The watcher must only
   * observe the request: the host keeps handling it exactly as before.
   */
  readonly watchCancel?: (onCancel: () => void) => () => void;
  /** Injectable abortable sleep for tests; defaults to policy's sleepAbortable. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * The candidates already tried in this turn, keyed by {@link SettleSwitchOptions.idOf}
   * (default: the label). A candidate in it is skipped without being tried again,
   * and each attempt is recorded here — so ONE TURN tries each account at most
   * once, and an error every account repeats (a bad request) ends after one
   * round instead of cycling providers forever.
   */
  readonly tried?: Set<string>;
  /** A candidate's key in {@link SettleSwitchOptions.tried}; default: its label. */
  readonly idOf?: (candidate: T) => string;
}

/**
 * A run's end, as either host spells it: the CLI's `agent_before_settle`
 * outcome ("completed" | "aborted" | "error") and a durable host's run end
 * ("answered" | "unanswered" with the harness's own reason).
 */
export type RunEndLike =
  | { readonly kind: "completed" | "aborted" | "error" }
  | { readonly kind: "answered" | "unanswered"; readonly reason?: string };

/**
 * Whether a run end is a TERMINAL ERROR another candidate may fix.
 *
 * This is the CLI's rule, unchanged (owner ruling 2026-12-22: the CLI's
 * behaviour is THE behaviour, so slices do not get an opinion of their own):
 * every run that ended in an error, which is what pi settles on after its own
 * retries, compaction and continuations are spent — including errors another
 * account will repeat (a bad request, a context overflow). The two limits are
 * the ones below and in {@link runSettleSwitch}: a person's stop never counts,
 * and one account is tried once per turn, so a repeated error ends after one
 * round instead of cycling providers forever.
 */
export function isTerminalError(end: RunEndLike): boolean {
  if (end.kind === "error") return true;
  if (end.kind === "unanswered") return end.reason === "model_error";
  return false;
}

/** Whether a run end is the person stopping it (never a reason to switch). */
export function isPersonStop(end: RunEndLike): boolean {
  return end.kind === "aborted";
}

/** How a settle-switch pass ended. */
export type SettleSwitchResult<T> =
  /** The run was moved to `candidate`. */
  | { readonly outcome: "switched"; readonly candidate: T }
  /** A person stopped the wait, so nothing was switched. */
  | { readonly outcome: "cancelled" }
  /** Every candidate refused the switch (no auth, a failed configure). */
  | { readonly outcome: "none" };

/** How a wait ended: its time passed, or it was stopped (cancel, abort). */
export type WaitOutcome = "slept" | "cancelled";

/** What one call to {@link waitCancellable} needs. */
export interface CancellableWaitOptions {
  /** How long to wait. */
  readonly ms: number;
  /** What the debug lines call this wait ("inter-attempt delay", "offline wait"). */
  readonly what: string;
  /** The line logged when a person stopped it. */
  readonly cancelMessage: string;
  /** The host's own abort signal, when it has one (pi has none here). */
  readonly signal?: AbortSignal;
  /**
   * Watch for a person's cancel request (Escape, `/fallback-cancel`) for the
   * length of the wait, and answer a disposer called on every exit path. The
   * watcher must only OBSERVE the request: the host keeps handling it.
   */
  readonly watchCancel?: (onCancel: () => void) => () => void;
  /** Injectable abortable sleep for tests; defaults to policy's sleepAbortable. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly debug: (...args: unknown[]) => void;
}

/**
 * Wait `ms`, stoppable by the host's own abort signal and by a person's cancel
 * request — ONE implementation for every wait this extension sits in (the
 * inter-attempt delay and the offline wait), because pi leaves `ctx.signal`
 * undefined at this boundary (earendil-works/pi#10928) and the watcher is what
 * makes Escape work. A wait that ends early for any reason (an abort, a
 * throwing sleep, a host that cannot install its watcher) answers "cancelled":
 * nothing may be switched after a wait that did not run its time.
 */
export async function waitCancellable(options: CancellableWaitOptions): Promise<WaitOutcome> {
  const { ms, what, cancelMessage, debug } = options;
  const wait = new AbortController();
  const bridgeHostSignal = (): void => wait.abort();
  if (options.signal?.aborted) wait.abort();
  else options.signal?.addEventListener("abort", bridgeHostSignal, { once: true });
  let cancelled = false;
  let stopWatching: () => void = () => {};
  try {
    stopWatching =
      options.watchCancel?.(() => {
        cancelled = true;
        wait.abort();
      }) ?? (() => {});
  } catch (err) {
    // A host that cannot install its watcher must not lose the wait's purpose: a
    // throwing install is not an abort. The wait still runs, uncancellable.
    debug(`could not watch for a cancel: ${err}`);
    stopWatching = () => {};
  }
  let slept = false;
  try {
    await (options.sleep ?? sleepAbortable)(ms, wait.signal);
    slept = true;
  } catch (err) {
    debug(cancelled ? cancelMessage : `${what} aborted: ${err}`);
  } finally {
    try {
      stopWatching();
    } catch (err) {
      // A throwing disposer must not skip the switch or the bridge cleanup.
      debug(`cancel watcher disposal failed: ${err}`);
    }
    options.signal?.removeEventListener("abort", bridgeHostSignal);
  }
  if (cancelled) {
    if (slept) debug(cancelMessage);
    return "cancelled";
  }
  return slept ? "slept" : "cancelled";
}

/**
 * Wait out the inter-attempt delay, then try each candidate in order until one
 * switch succeeds. Returns what happened; never throws for a host-side refusal
 * (an auth refusal, a throwing `switchTo`, an unavailable watcher).
 */
export async function runSettleSwitch<T>(
  options: SettleSwitchOptions<T>,
): Promise<SettleSwitchResult<T>> {
  const { candidates, episode, delay, debug } = options;
  if (candidates.length === 0) return { outcome: "none" };

  const delayMs = fallbackDelayMs(delay, episode.switches, options.cycleLength);
  if (delayMs > 0) {
    debug(
      `inter-attempt delay ${delayMs}ms after ${episode.switches} fallback switch(es) (cycle length ${options.cycleLength})`,
    );
    await options.onDelay?.(delayMs);
    const waited = await waitCancellable({
      ms: delayMs,
      what: "inter-attempt delay",
      cancelMessage: "fallback switch cancelled by the user",
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.watchCancel ? { watchCancel: options.watchCancel } : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
      debug,
    });
    if (waited === "cancelled") return { outcome: "cancelled" };
  }

  for (const candidate of candidates) {
    const id = options.idOf ? options.idOf(candidate) : options.label(candidate);
    if (options.tried?.has(id)) {
      debug(`${id} was already tried in this turn — skipping`);
      continue;
    }
    // Recorded BEFORE the attempt: an account that refuses the switch has been
    // tried as much as one that takes it, and neither is tried twice this turn.
    options.tried?.add(id);
    let switched: boolean;
    try {
      switched = await options.switchTo(candidate);
    } catch (err) {
      debug(`switch to ${options.label(candidate)} threw: ${err}`);
      switched = false;
    }
    if (!switched) {
      debug(`${options.label(candidate)} cannot be switched to — skipping`);
      continue;
    }
    episode.switches += 1;
    return { outcome: "switched", candidate };
  }
  return { outcome: "none" };
}
