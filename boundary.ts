/**
 * Settle-boundary fallback helpers (framework-free).
 *
 * When pi exhausts its own retries, compaction, and queued continuations it
 * emits `agent_before_settle` with the turn outcome. On a terminal error this
 * module omits the failed assistant attempt from future model context with a
 * `context_edit` draft, switches to the next authenticated scoped model, and
 * asks pi to continue — no user message is appended.
 *
 * Consecutive failures form an episode: the pre-announce banner carries the
 * attempt count and elapsed time, and each fallback switch after the first
 * waits an exponential inter-attempt delay so a quota window is paced instead
 * of hammered at provider speed.
 *
 * This module contains ZERO pi imports so it can be unit-tested with plain
 * vitest. `index.ts` wires it into the live extension API.
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";

import {
  buildModelOrder,
  earliestRestEnd,
  episodeElapsedMs,
  fallbackDelayMs,
  formatPreAnnounceBanner,
  indexOfScoped,
  isResting,
  noteError,
  resetEpisode,
  sleepAbortable,
} from "./policy";
import type { EpisodeState, FallbackDelayPolicy, RestingUntil } from "./policy";
import { BARE_RATE_LIMIT_REST_MS, decideFailure } from "./classify";
import type { RestStore } from "./rests";
import { isTerminalError, runSettleSwitch, waitCancellable } from "./settle";
import { parseAliasId } from "./accounts";

export {
  DEFAULT_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DelayAbortedError,
  MAX_TIMEOUT_MS,
  buildDelayPolicy,
  createEpisodeState,
  episodeElapsedMs,
  fallbackDelayMs,
  formatDuration,
  formatPreAnnounceBanner,
  noteError,
  parseDelayMs,
  parseModelEntry,
  resetEpisode,
  sleepAbortable,
} from "./policy";
export type { DelayEnv, EpisodeState, FallbackDelayPolicy } from "./policy";

/** Footer status key used for the pre-announce banner. */
export const STATUS_KEY = "pi-fallback";

/** Warning shown when every fallback candidate failed to switch. */
export const ALL_CANDIDATES_FAILED_MESSAGE = "All fallback models exhausted.";

/** Warning shown when the scoped-model list holds no fallback candidate. */
export const NO_CANDIDATES_MESSAGE = "No fallback models available.";


/**
 * What a person is told when a failed turn has no account to move to.
 *
 * "No fallback models available." was accurate only for someone who never set
 * a second account up. On a first start whose alias cache does not exist yet it
 * was said to a person who HAS a second account, and it said nothing about why
 * the account was missing or what to do — the switch simply never happened.
 *
 * Plain words, no jargon: what was found, when, and the one action that fixes
 * it (one more start — proved live: the same agent directory switches on the
 * very next start, because session_start writes the cache that start reads).
 */
export function noCandidateMessage(base: string, siblings: readonly string[]): string {
  if (siblings.length > 0) {
    const names = siblings.join(", ");
    const verb = siblings.length === 1 ? "was" : "were";
    const subject = siblings.length === 1 ? "it" : "they";
    return `No second account is ready yet: ${names} ${verb} found after pi had loaded its models. Start pi once more and ${subject} will take over when ${base} runs out.`;
  }
  return `No second account is set up for ${base}: add one to auth.json as "${base}-2" and start pi again; it takes over when this one runs out.`;
}

/** Structural view of a boundary draft; only `type` is interpreted here. */
export interface BoundaryDraftLike {
  type: string;
}

/** Omission draft: drops the target entry from future model context. */
export interface ContextEditDraft extends BoundaryDraftLike {
  type: "context_edit";
  targetId: string;
  replacement: null;
}

/** Structural view of one projected context entry (source + visible messages). */
export interface ProjectedEntryLike {
  sourceEntry: { id: string; type?: string };
  messages: Array<{ role?: string; stopReason?: string }>;
}

/** Structural view of the `agent_before_settle` event this module consumes. */
export interface AgentBeforeSettleEventLike {
  type: "agent_before_settle";
  outcome: "completed" | "aborted" | "error";
  entries: BoundaryDraftLike[];
  continue: boolean;
  context: {
    contextEntries: ProjectedEntryLike[];
    canContinue: boolean;
  };
}

/** Structural view of one raw session branch entry. */
export interface BranchEntryLike {
  id: string;
  type?: string;
  message?: { role?: string; stopReason?: string; errorMessage?: string; provider?: string };
}

/** Structural view of the extension context used by the handlers. */
export interface BoundaryContextLike {
  sessionManager: { getBranch(): BranchEntryLike[] };
  scopedModels?: readonly ScopedModel[];
  model?: { provider: string; id: string } | null;
  modelRegistry: {
    find(provider: string, id: string): { provider: string; id: string } | undefined;
    getAvailable(): Array<{ provider: string; id: string }>;
  };
  /**
   * Run abort signal where the host provides one. pi clears the agent run
   * (`activeRun`) before `agent_before_settle`, so this is `undefined` there
   * (earendil-works/pi#10928) — the inter-attempt wait is cancelled by
   * {@link BoundaryDeps.watchCancel} instead. pi still drops the continuation
   * of an aborted run via its own boundary-abort check.
   */
  signal?: AbortSignal;
  hasUI: boolean;
  ui: {
    notify(message: string, level: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
}

/** Side effects the boundary handler needs from the extension host. */
export interface BoundaryDeps {
  setModel(model: { provider: string; id: string }): Promise<boolean>;
  /**
   * Apply the switched-to scoped entry's thinking level.
   *
   * pi's `setModel` resolves the level from the per-model pin / global default
   * and ignores the scoped entry (`_getThinkingLevelForModelSwitch(model)`);
   * only `cycleModel()` passes `next.thinkingLevel`. Without this hook a
   * fallback silently drops e.g. `max` back to `defaultThinkingLevel`.
   */
  setThinkingLevel?(level: ModelThinkingLevel): void;
  getCursor(): number;
  setCursor(next: number): void;
  debug(...args: unknown[]): void;
  /** Shared consecutive-error episode state (banner count/elapsed + delay input). */
  episode: EpisodeState;
  /** Inter-attempt backoff policy. */
  delay: FallbackDelayPolicy;
  /**
   * The person's other accounts of a provider (auth.json sibling slots), used to
   * tell a failed turn with no candidate WHAT is missing instead of the old
   * "No fallback models available." Absent, the message assumes no second
   * account exists and says how to add one.
   */
  siblingAccounts?(base: string): readonly string[];
  /** Injectable abortable sleep for tests; defaults to {@link sleepAbortable}. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * Watch for a user request to stop the pending switch — Escape in the TUI,
   * `/fallback-cancel` anywhere — so the inter-attempt wait stops at once
   * instead of running to completion.
   *
   * pi leaves `ctx.signal` undefined at this boundary (the agent run ended
   * before `agent_before_settle`; earendil-works/pi#10928), so without this
   * hook a 60 s backoff is 60 s of an unresponsive Escape. The watcher must
   * only *observe* the key: the host keeps handling it exactly as before.
   *
   * Returns a disposer, called on every exit path.
   */
  watchCancel?(ctx: BoundaryContextLike, onCancel: () => void): () => void;
  /**
   * The machine-wide rest store (rests.ts): an account another session found out
   * of quota is skipped here too, until the reset its own error named. Absent,
   * the walk tries every candidate every time — the behaviour before 2026-12-22.
   */
  rests?: RestStore;
  /** The in-memory rests a bare rate limit leaves (never written to disk). */
  bareRests?: BareRests;
  /**
   * What the run has learnt about the network (see {@link TransportMemory}). A
   * host that passes none gets one per handler; `index.ts` shares one with both
   * handlers so a completed turn clears the evidence.
   */
  transport?: TransportMemory;
  /** The clock, for tests; defaults to `Date.now`. */
  now?: () => number;
}

/**
 * The rests a bare rate limit leaves, kept in memory and only in this process.
 * Owner rule 5 (2026-12-22) says a bare 429 is no machine-wide fact; the owner's
 * re-check found what that costs: two accounts that both answer "429 Too Many
 * Requests" switched back and forth forever. Each rests a minute here, and the
 * walk's own "every candidate is resting" stop ends the turn with the usual
 * message instead of a loop.
 */
export interface BareRests {
  read(now: number): RestingUntil;
  mark(account: string, until: number, now: number): void;
}

/** A fresh in-memory bare-rest memory (one per process, given to both handlers). */
export function createBareRests(): BareRests {
  const held: Record<string, number> = {};
  return {
    read(now: number): RestingUntil {
      const out: Record<string, number> = {};
      for (const [account, until] of Object.entries(held)) {
        if (until > now) out[account] = until;
      }
      return out;
    },
    mark(account: string, until: number, now: number): void {
      if (!Number.isFinite(until) || until <= now) {
        delete held[account];
        return;
      }
      const existing = held[account];
      held[account] = existing !== undefined && existing > until ? existing : until;
    },
  };
}

/** How long a run waits before it asks the network again while offline. */
export const OFFLINE_WAIT_MS = 5_000;

/** The one line a person gets while the network is out. */
export const OFFLINE_MESSAGE = "You're offline. Waiting for the network.";

/** The footer status while the network is out (the banner must not promise a switch). */
export const OFFLINE_STATUS = "⚠ offline — waiting for the network";

/**
 * What the run has learnt about the network since a provider last answered.
 *
 * A transport failure (classify.ts's {@link isTransportFailure}) is not the
 * account's, but on its own it is not proof that the NETWORK is out either: one
 * provider may be down while every other host answers. The evidence that
 * separates the two is what this memory keeps:
 *
 *  - the FIRST transport failure of a stretch moves the run to the next
 *    candidate ONCE — that is the only way to learn whether another endpoint
 *    answers (a provider outage falls over, as it should);
 *  - the SECOND transport failure with no provider answer in between IS the
 *    network: every host that was tried failed the same way, so the run stays on
 *    its account and waits (boundary.ts's offline branch);
 *  - any answer (an error that is not transport) clears the evidence: the
 *    network works, and the next transport failure is that endpoint's again.
 *
 * Owner report, 2026-12-22: the laptop's Wi-Fi was off 16:36–16:52Z and every
 * running agent walked the whole candidate ring about seven times (~110 errors
 * per account) because nothing told a dead network from a dead account.
 */
export interface TransportMemory {
  /** Record one transport failure by `host`; says what the run now knows. */
  noteTransportFailure(host: string): { readonly offline: boolean; readonly hosts: readonly string[] };
  /** A provider answered (any failure that is not transport): forget the failures. */
  noteAnswer(): void;
  /** Forget everything (the run finished, a fresh prompt, a person's stop). */
  reset(): void;
  /** Whether the evidence says the network is out. */
  offline(): boolean;
  /** Whether the offline line was already said in this offline stretch. */
  noticeShown(): boolean;
  /** Remember that the offline line was said. */
  noteNoticeShown(): void;
}

/** A fresh transport memory (one per process, given to both handlers). */
export function createTransportMemory(): TransportMemory {
  let failures = 0;
  let hosts: string[] = [];
  let shown = false;
  return {
    noteTransportFailure(host: string) {
      failures += 1;
      if (!hosts.includes(host)) hosts = [...hosts, host];
      return { offline: failures >= 2, hosts: [...hosts] };
    },
    noteAnswer(): void {
      failures = 0;
      hosts = [];
      shown = false;
    },
    reset(): void {
      failures = 0;
      hosts = [];
      shown = false;
    },
    offline(): boolean {
      return failures >= 2;
    },
    noticeShown(): boolean {
      return shown;
    },
    noteNoticeShown(): void {
      shown = true;
    },
  };
}

/**
 * The host a provider name belongs to: its base, because the sibling accounts of
 * one provider share one endpoint (`mistral-6-api` and `mistral-6-api-2`).
 */
export function transportHost(account: string): string {
  return parseAliasId(account)?.base ?? account;
}

export function restingMessage(at: number, now: number): string {
  const when = new Date(at).toISOString().slice(0, 16).replace("T", " ");
  const when_ = at > now ? when : new Date(now).toISOString().slice(0, 16).replace("T", " ");
  return `Every fallback account is resting after a provider limit. The first one is back at ${when_} UTC.`;
}

/** Boundary handler return shape: drafts to commit and whether to continue. */
export type BoundaryResult = {
  entries?: BoundaryDraftLike[];
  continue?: boolean;
};

/**
 * Id of the last raw branch entry that is an assistant message with
 * `stopReason === "error"`, or `undefined` when there is none.
 */
export function findLastErroredAssistantEntryId(
  branch: readonly BranchEntryLike[],
): string | undefined {
  return lastErroredAssistantMessage(branch)?.id;
}

/**
 * The last errored assistant message with the words the provider answered in.
 *
 * A rest is decided from those words (classify.ts): an account that is out until
 * a date must be rested until that date, and only its own error text says so.
 */
export function lastErroredAssistantMessage(
  branch: readonly BranchEntryLike[],
): { id: string; text: string; provider?: string } | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    if (entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason !== "error") continue;
    return { id: entry.id, text: entry.message.errorMessage ?? "", ...(entry.message.provider === undefined ? {} : { provider: entry.message.provider }) };
  }
  return undefined;
}

/**
 * Whether `targetId` owns the last model-visible projection message and that
 * message is an errored assistant reply. Omitted entries (`messages: []`) are
 * skipped, so an entry pi already omitted does not count as the tail.
 */
export function isLastModelVisibleErrorEntry(
  entries: readonly ProjectedEntryLike[],
  targetId: string,
): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.messages.length === 0) continue;
    const last = entry.messages[entry.messages.length - 1];
    return (
      entry.sourceEntry.id === targetId &&
      last?.role === "assistant" &&
      last.stopReason === "error"
    );
  }
  return false;
}

/** Candidate order computed from already-captured host reads. */
function candidateOrderFrom(
  scoped: readonly ScopedModel[],
  current: { provider: string; id: string } | null | undefined,
  registry: BoundaryContextLike["modelRegistry"],
  cursor: number,
  resting: RestingUntil | undefined = undefined,
  now: number = Date.now(),
): Array<{ provider: string; id: string }> {
  const order = buildModelOrder(scoped, current?.provider ?? "", current?.id ?? "", cursor);
  const available = new Set(
    registry.getAvailable().map((model) => `${model.provider}/${model.id}`),
  );
  return order.filter(
    (model) =>
      available.has(`${model.provider}/${model.id}`) && !isResting(resting, model.provider, now),
  );
}

/**
 * Scoped models to try, in order: the live scope walked from the cursor with
 * the current model skipped, filtered to models the registry reports as
 * available. Both the banner and the switch loop use this ordering.
 */
export function candidateOrder(
  ctx: BoundaryContextLike,
  cursor: number,
  options: { resting?: RestingUntil; now?: number } = {},
): Array<{ provider: string; id: string }> {
  return candidateOrderFrom(
    ctx.scopedModels ?? [],
    ctx.model,
    ctx.modelRegistry,
    cursor,
    options.resting,
    options.now ?? Date.now(),
  );
}

/** First candidate as a `provider/id` label, or `undefined` when none exist. */
export function nextCandidateLabel(
  ctx: BoundaryContextLike,
  cursor: number,
  options: { resting?: RestingUntil; now?: number } = {},
): string | undefined {
  const first = candidateOrder(ctx, cursor, options)[0];
  return first ? `${first.provider}/${first.id}` : undefined;
}

export function clearStatus(
  ctx: BoundaryContextLike,
  debug: (...args: unknown[]) => void,
): void {
  try {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  } catch (err) {
    debug(`status update failed: ${err}`);
  }
}

function warn(ctx: BoundaryContextLike, debug: (...args: unknown[]) => void, message: string): void {
  try {
    if (!ctx.hasUI) return;
    ctx.ui.notify(message, "warning");
  } catch (err) {
    debug(`notify failed: ${err}`);
  }
}

/** Close the episode and clear the banner (fresh prompt, settle, shutdown). */
export function resetEpisodeStatus(
  ctx: BoundaryContextLike,
  state: EpisodeState,
  debug: (...args: unknown[]) => void,
): void {
  resetEpisode(state);
  clearStatus(ctx, debug);
}

/**
 * `turn_end` handler: pre-announce the likely next candidate while pi is still
 * retrying, track the consecutive-error episode (banner count + first-error
 * time) and the fallback-switch count that paces the boundary delay, and clear
 * the banner once the turn settles without an error.
 */
export function createPreAnnounceHandler(
  deps: Pick<BoundaryDeps, "getCursor" | "debug" | "episode" | "rests" | "bareRests" | "transport"> & {
    now?: () => number;
  },
): (
  event: { outcome: "completed" | "aborted" | "error" },
  ctx: BoundaryContextLike,
) => Promise<void> {
  const now = deps.now ?? Date.now;
  return async (event, ctx) => {
    try {
      // Episode bookkeeping is behavior (it feeds the boundary delay), so it
      // runs even when there is no UI to render the banner.
      if (event.outcome === "error") {
        noteError(deps.episode, now());
      } else {
        resetEpisode(deps.episode);
        // A turn that ended any other way is the end of the network trouble too:
        // the next transport failure starts its evidence from scratch.
        deps.transport?.reset();
      }
      if (!ctx.hasUI) return;
      if (event.outcome === "error") {
        // While the network is out the banner must not promise a switch: the
        // boundary keeps the account and waits (see createBoundaryHandler).
        if (deps.transport?.offline()) {
          ctx.ui.setStatus(STATUS_KEY, OFFLINE_STATUS);
          return;
        }
        // The banner names what the switch will actually walk: a resting
        // account is not the next candidate, and naming it would promise a
        // model the boundary then skips.
        const bare = deps.bareRests?.read(now()) ?? {};
        const resting = { ...bare, ...(deps.rests?.read(now()) ?? {}) };
        const next = nextCandidateLabel(ctx, deps.getCursor(), { resting, now: now() });
        ctx.ui.setStatus(
          STATUS_KEY,
          next
            ? formatPreAnnounceBanner(
                next,
                deps.episode.attempts,
                episodeElapsedMs(deps.episode, now()),
              )
            : undefined,
        );
      } else {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      }
    } catch (err) {
      deps.debug(`status update failed: ${err}`);
    }
  };
}

/**
 * `agent_before_settle` handler. On a terminal error: omit the failed
 * assistant attempt from model context (unless pi's own recovery already did),
 * switch to the next authenticated candidate, and return `{ continue: true }`.
 * Every other path returns `undefined` with the status cleared.
 */
export function createBoundaryHandler(deps: BoundaryDeps): (
  event: AgentBeforeSettleEventLike,
  ctx: BoundaryContextLike,
) => Promise<BoundaryResult | undefined> {
  // The process's own memory of bare rate limits, made here when the caller
  // supplies none: a host that wires no store at all is exactly where the owner
  // found the ping-pong (two accounts both answering 429, no warning), so the
  // memory cannot depend on the caller remembering to pass it.
  const bareRests = deps.bareRests ?? createBareRests();
  // The same for the network evidence: a host that wires no memory still gets the
  // offline wait, and index.ts hands one to BOTH handlers so a completed turn
  // clears it.
  const transportMemory = deps.transport ?? createTransportMemory();
  return async (event, ctx) => {
    // The shared rule, not a local one: a terminal error is what settle.ts says
    // it is (any error pi settled on), and a person's stop never reaches here —
    // it is an outcome of its own and switches nothing.
    if (!isTerminalError({ kind: event.outcome })) return undefined;
    deps.debug("agent_before_settle error");

    let draft: ContextEditDraft | undefined;
    let order: Array<{ provider: string; id: string }>;
    let registry: BoundaryContextLike["modelRegistry"];
    let scoped: readonly ScopedModel[];
    let previous: string;
    let restingNow: RestingUntil = {};
    let offline = false;

    try {
      const targetId = findLastErroredAssistantEntryId(ctx.sessionManager.getBranch());

      if (targetId && isLastModelVisibleErrorEntry(event.context.contextEntries, targetId)) {
        draft = { type: "context_edit", targetId, replacement: null };
        deps.debug(`omitting failed attempt ${targetId} from model context`);
      } else if (event.context.canContinue) {
        deps.debug(
          targetId
            ? "pi already omitted the failed attempt — no draft needed"
            : "no errored attempt to omit — no draft needed",
        );
      } else {
        deps.debug("no model-visible errored tail to omit — bailing out");
        clearStatus(ctx, deps.debug);
        return undefined;
      }

      scoped = ctx.scopedModels ?? [];
      const current = ctx.model;
      registry = ctx.modelRegistry;
      previous = current ? `${current.provider}/${current.id}` : "unknown";
      const now = deps.now?.() ?? Date.now();
      const failed = lastErroredAssistantMessage(ctx.sessionManager.getBranch());
      const text = failed?.text ?? "";
      // The account that failed is the one the ERRORING message names, not
      // whatever model the host reports now (owner review, 2026-12-22): after a
      // switch the two differ, and resting the wrong one spares the account
      // that is really spent.
      const account = failed?.provider ?? current?.provider;
      // WHAT THE FAILURE MEANS — why, whether the network is to blame, and the
      // rest the account earns — is one decision (classify.ts's decideFailure),
      // the same one the durable half makes, so a failure cannot mean one thing
      // here and another on a slice. What stays in this host is WHERE a rest is
      // written: the machine-wide rest files (rests.ts) or this process's memory.
      // THE ROUTES, so the shared rule can tell a move that teaches something
      // from one that does not: every account id collapses to the provider host
      // it reaches (a sibling account is the SAME endpoint), which is the fact
      // `decideFailure` needs and only this host can supply.
      const verdict = decideFailure({
        text,
        account,
        now,
        endpoints: {
          failed: transportHost(account ?? previous.split("/")[0] ?? "unknown"),
          candidates: scoped.map((entry) => transportHost(entry.model.provider)),
        },
      });
      // A reason another account can fix: a monthly quota, a 402, a sign-in.
      const category = verdict.category;
      // A failure to reach the network at all says nothing about the account.
      const transport = verdict.transport;
      // PACING IS FOR FAILURES NOTHING EXPLAINS (owner report, 2026-12-22): a hop
      // the account's own answer explains, or one the network caused, waits for
      // nothing. The 60s cap used to carry over a Wi-Fi outage, so every spent
      // account that answered 402 cost another minute after the network was back.
      if (category !== null || transport) deps.episode.switches = 0;
      if (transport) {
        // The failure is the network's, not the account's: no rest, and the
        // evidence decides whether this is one endpoint or no network at all
        // (see TransportMemory). The first transport failure of a stretch moves
        // to the next candidate once; the second, with no provider answer in
        // between, is the network and the run waits on its own account.
        // AND A MOVE IS ONLY WORTH MAKING IF IT TEACHES SOMETHING (owner ruling
        // 2026-12-23): when every candidate reaches the endpoint that did not
        // answer — sibling accounts behind one host — there is nothing to learn,
        // so this is the wait from the start, not after a wasted hop.
        const host = account === undefined ? (previous.split("/")[0] ?? "unknown") : transportHost(account);
        const evidence = transportMemory.noteTransportFailure(host);
        offline = evidence.offline || !verdict.anotherEndpoint;
        deps.debug(
          `no answer from ${host} (${evidence.hosts.join(", ")}): ${
            offline
              ? `the network is out — waiting ${String(OFFLINE_WAIT_MS)}ms on ${previous}`
              : "every candidate reaches the same endpoint — waiting instead of moving"
          }`,
        );
      } else if (text.trim() !== "") {
        // A provider answered, even with an error: the network is up, so the
        // next transport failure is that endpoint's own trouble again.
        transportMemory.noteAnswer();
      }
      // The failed account's own words decide its rest, and the rest is written
      // for EVERY session on this machine (rests.ts): a monthly quota that ends
      // on a date must not be asked again in an hour. Only a reason another
      // account can fix rests it — a bad request would repeat everywhere, so it
      // is switched away from without being rested.
      if (verdict.rest !== null) {
        const rest = verdict.rest;
        if (rest.placement === "process") {
          // A bare rate limit writes no shared rest (owner rule 5) — but the
          // process remembers, so two accounts that both answer 429 cannot
          // switch back and forth.
          bareRests.mark(rest.account, rest.until, now);
          deps.debug(`bare rate limit on ${rest.account}: resting it here for ${String(BARE_RATE_LIMIT_REST_MS)}ms`);
        } else {
          deps.rests?.mark(rest.account, rest.until, now);
          deps.debug(`resting ${rest.account} until ${new Date(rest.until).toISOString()} (${category})`);
        }
      }
      restingNow = { ...bareRests.read(now), ...(deps.rests?.read(now) ?? {}) };
      order = candidateOrderFrom(scoped, current, registry, deps.getCursor(), restingNow, now);
    } catch (err) {
      deps.debug(`host read failed: ${err}`);
      clearStatus(ctx, deps.debug);
      return undefined;
    }

    if (offline) {
      // THE NETWORK IS OUT: keep the account, rest nothing, and wait for it. The
      // person is told once per stretch (a warning every 5s is noise), the failed
      // attempt leaves model context exactly as a switch's does, and `continue`
      // re-issues on the SAME model — so when the network comes back this account
      // is the one that answers, one interval after it returned.
      if (!transportMemory.noticeShown()) {
        transportMemory.noteNoticeShown();
        warn(ctx, deps.debug, OFFLINE_MESSAGE);
      }
      try {
        if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, OFFLINE_STATUS);
      } catch (err) {
        deps.debug(`status update failed: ${err}`);
      }
      const waited = await waitCancellable({
        ms: OFFLINE_WAIT_MS,
        what: "offline wait",
        cancelMessage: "offline wait cancelled by the user",
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(deps.watchCancel
          ? { watchCancel: (onCancel: () => void) => deps.watchCancel!(ctx, onCancel) }
          : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        debug: deps.debug,
      });
      if (waited === "cancelled") {
        // The person stopped it: settle without switching, like any other cancel.
        clearStatus(ctx, deps.debug);
        return undefined;
      }
      return {
        entries: draft ? [...event.entries, draft] : event.entries,
        continue: true,
      };
    }

    if (order.length === 0) {
      deps.debug("no authenticated fallback candidates");
      clearStatus(ctx, deps.debug);
      // Say what is actually missing (see noCandidateMessage): the old line
      // told a person with a second account that there was no fallback.
      const base = parseAliasId(previous.split("/")[0] ?? "")?.base ?? (ctx.model?.provider ?? "this provider");
      let siblings: readonly string[] = [];
      try {
        siblings = deps.siblingAccounts?.(base) ?? [];
      } catch {
        siblings = [];
      }
      // No candidate because every one is resting is not "no fallback models":
      // it is a wait, with the time the first one is back.
      const clockNow = deps.now?.() ?? Date.now();
      const back = earliestRestEnd(
        scoped.map((entry) => entry.model.provider),
        restingNow,
        clockNow,
      );
      warn(ctx, deps.debug, back !== undefined ? restingMessage(back, clockNow) : noCandidateMessage(base, siblings));
      return undefined;
    }

    // THE LOOP IS SHARED (settle.ts): the pacing, the abortable wait with the
    // user's cancel, and the walk over the candidates are the one behaviour every
    // host follows. What stays here is what a candidate IS in this host: a scoped
    // model the registry knows and that pi accepts a switch to.
    const result = await runSettleSwitch({
      candidates: order,
      label: (candidate) => `${candidate.provider}/${candidate.id}`,
      episode: deps.episode,
      delay: deps.delay,
      cycleLength: scoped.length,
      debug: deps.debug,
      signal: ctx.signal,
      ...(deps.watchCancel ? { watchCancel: (onCancel: () => void) => deps.watchCancel!(ctx, onCancel) } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      switchTo: async (candidate) => {
        const key = `${candidate.provider}/${candidate.id}`;
        const model = registry.find(candidate.provider, candidate.id);
        if (!model) {
          deps.debug(`candidate not in registry: ${key}`);
          return false;
        }

        let switched: boolean;
        try {
          switched = await deps.setModel(model);
        } catch (err) {
          deps.debug(`setModel threw for ${key}: ${err}`);
          switched = false;
        }
        if (!switched) {
          deps.debug(`no auth for ${key} — skipping`);
          return false;
        }

        const idx = indexOfScoped(scoped, candidate.provider, candidate.id);
        // The switch has pi resolve the level from the pin / global default; the
        // scoped entry's own level is applied afterwards so a fallback lands on
        // the level the scope asked for (see BoundaryDeps.setThinkingLevel).
        const level = idx >= 0 ? scoped[idx]?.thinkingLevel : undefined;
        if (level) deps.setThinkingLevel?.(level);
        if (idx >= 0) deps.setCursor((idx + 1) % scoped.length);
        deps.debug(`switched model ${previous} → ${key}`);
        return true;
      },
    });

    // The cancel/abort path settles without switching: the failed attempt stays
    // in context (no draft) exactly like an aborted run, and pi drops the
    // continuation of an aborted run through its own boundary-abort check.
    clearStatus(ctx, deps.debug);
    if (result.outcome === "switched") {
      return {
        entries: draft ? [...event.entries, draft] : event.entries,
        continue: true,
      };
    }
    if (result.outcome === "none") {
      deps.debug("all fallback candidates failed to switch");
      warn(ctx, deps.debug, ALL_CANDIDATES_FAILED_MESSAGE);
    }
    return undefined;
  };
}
