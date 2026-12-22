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
  episodeElapsedMs,
  fallbackDelayMs,
  formatPreAnnounceBanner,
  indexOfScoped,
  noteError,
  resetEpisode,
  sleepAbortable,
} from "./policy";
import type { EpisodeState, FallbackDelayPolicy } from "./policy";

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
  message?: { role?: string; stopReason?: string };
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
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== "message") continue;
    if (entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason !== "error") continue;
    return entry.id;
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
): Array<{ provider: string; id: string }> {
  const order = buildModelOrder(scoped, current?.provider ?? "", current?.id ?? "", cursor);
  const available = new Set(
    registry.getAvailable().map((model) => `${model.provider}/${model.id}`),
  );
  return order.filter((model) => available.has(`${model.provider}/${model.id}`));
}

/**
 * Scoped models to try, in order: the live scope walked from the cursor with
 * the current model skipped, filtered to models the registry reports as
 * available. Both the banner and the switch loop use this ordering.
 */
export function candidateOrder(
  ctx: BoundaryContextLike,
  cursor: number,
): Array<{ provider: string; id: string }> {
  return candidateOrderFrom(ctx.scopedModels ?? [], ctx.model, ctx.modelRegistry, cursor);
}

/** First candidate as a `provider/id` label, or `undefined` when none exist. */
export function nextCandidateLabel(
  ctx: BoundaryContextLike,
  cursor: number,
): string | undefined {
  const first = candidateOrder(ctx, cursor)[0];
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
  deps: Pick<BoundaryDeps, "getCursor" | "debug" | "episode"> & { now?: () => number },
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
      }
      if (!ctx.hasUI) return;
      if (event.outcome === "error") {
        const next = nextCandidateLabel(ctx, deps.getCursor());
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
  return async (event, ctx) => {
    if (event.outcome !== "error") return undefined;
    deps.debug("agent_before_settle error");

    let draft: ContextEditDraft | undefined;
    let order: Array<{ provider: string; id: string }>;
    let registry: BoundaryContextLike["modelRegistry"];
    let scoped: readonly ScopedModel[];
    let previous: string;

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
      order = candidateOrderFrom(scoped, current, registry, deps.getCursor());
      previous = current ? `${current.provider}/${current.id}` : "unknown";
    } catch (err) {
      deps.debug(`host read failed: ${err}`);
      clearStatus(ctx, deps.debug);
      return undefined;
    }

    if (order.length === 0) {
      deps.debug("no authenticated fallback candidates");
      clearStatus(ctx, deps.debug);
      warn(ctx, deps.debug, NO_CANDIDATES_MESSAGE);
      return undefined;
    }

    // Pace repeated fallbacks: the first full pass over the scoped models is
    // immediate, then exponential backoff capped by the policy. One abort
    // point covers both ways out of the wait: the host signal when pi provides
    // one (it does not at this boundary today, earendil-works/pi#10928) and a
    // user cancel request, so Escape stops the wait instead of the whole
    // backoff running behind a frozen UI. pi still drops the continuation of an
    // aborted run via its own boundary-abort check.
    const delayMs = fallbackDelayMs(deps.delay, deps.episode.switches, scoped.length);
    if (delayMs > 0) {
      deps.debug(
        `inter-attempt delay ${delayMs}ms after ${deps.episode.switches} fallback switch(es) (cycle length ${scoped.length})`,
      );
      const wait = new AbortController();
      const bridgeHostSignal = (): void => wait.abort();
      if (ctx.signal?.aborted) wait.abort();
      else ctx.signal?.addEventListener("abort", bridgeHostSignal, { once: true });
      let cancelled = false;
      let stopWatching: () => void = () => {};
      try {
        stopWatching =
          deps.watchCancel?.(ctx, () => {
            cancelled = true;
            wait.abort();
          }) ?? (() => {});
      } catch (err) {
        // A host that cannot install its watcher must not lose the switch: a
        // throwing install is not an abort. The wait still runs, uncancellable.
        deps.debug(`could not watch for a cancel: ${err}`);
        stopWatching = () => {};
      }
      try {
        await (deps.sleep ?? sleepAbortable)(delayMs, wait.signal);
      } catch (err) {
        // Host abort or user cancel: settle without switching. The failed
        // attempt stays in context (no draft) exactly like an aborted run.
        deps.debug(
          cancelled ? "fallback switch cancelled by the user" : `inter-attempt delay aborted: ${err}`,
        );
        clearStatus(ctx, deps.debug);
        return undefined;
      } finally {
        try {
          stopWatching();
        } catch (err) {
          // A throwing disposer must not skip the switch or the bridge cleanup.
          deps.debug(`cancel watcher disposal failed: ${err}`);
        }
        ctx.signal?.removeEventListener("abort", bridgeHostSignal);
      }
      if (cancelled) {
        // Cancelled after the wait had already resolved.
        deps.debug("fallback switch cancelled by the user");
        clearStatus(ctx, deps.debug);
        return undefined;
      }
    }

    for (const candidate of order) {
      const key = `${candidate.provider}/${candidate.id}`;
      const model = registry.find(candidate.provider, candidate.id);
      if (!model) {
        deps.debug(`candidate not in registry: ${key}`);
        continue;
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
        continue;
      }

      const idx = indexOfScoped(scoped, candidate.provider, candidate.id);
      // The switch has pi resolve the level from the pin / global default; the
      // scoped entry's own level is applied afterwards so a fallback lands on
      // the level the scope asked for (see BoundaryDeps.setThinkingLevel).
      const level = idx >= 0 ? scoped[idx]?.thinkingLevel : undefined;
      if (level) deps.setThinkingLevel?.(level);
      if (idx >= 0) deps.setCursor((idx + 1) % scoped.length);
      deps.episode.switches += 1;
      deps.debug(`switched model ${previous} → ${key}`);
      clearStatus(ctx, deps.debug);
      return {
        entries: draft ? [...event.entries, draft] : event.entries,
        continue: true,
      };
    }

    deps.debug("all fallback candidates failed to switch");
    clearStatus(ctx, deps.debug);
    warn(ctx, deps.debug, ALL_CANDIDATES_FAILED_MESSAGE);
    return undefined;
  };
}
