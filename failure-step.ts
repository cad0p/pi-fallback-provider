/**
 * What a failed turn changes before the walk over a flat model list goes on: ONE step, called by the pi CLI
 * (boundary.ts) and by a durable host for a conversation that has a list of its own (durable/index.ts), so an agent
 * whose model keeps failing goes on in Pi Roam and in bb as it does in the CLI.
 *
 * Framework-free: no pi and no Node imports.
 */

import { BARE_RATE_LIMIT_REST_MS, decideFailure, restFor, type FailureVerdict, type RestWhy } from "./classify.ts";
import { parseAliasId } from "./accounts.ts";
import {
  buildModelOrder,
  isResting,
  type EpisodeState,
  type RestingEntry,
  type RestingUntil,
  type ScopedModelLike,
} from "./policy.ts";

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
  mark(account: string, until: number, now: number, why?: RestWhy, reset?: number): void;
}

/** A fresh in-memory bare-rest memory (one per process, given to both handlers). */
export function createBareRests(): BareRests {
  // Each entry travels with its reason like a shared rest, so the all-resting
  // sentence says the same words for a bare 429 as for a stored rest.
  const held: Record<string, RestingEntry> = {};
  return {
    read(now: number): RestingUntil {
      const out: Record<string, RestingEntry> = {};
      for (const [account, entry] of Object.entries(held)) {
        if (entry.until > now) out[account] = entry;
      }
      return out;
    },
    mark(account: string, until: number, now: number, why?: RestWhy, reset?: number): void {
      if (!Number.isFinite(until) || until <= now) {
        delete held[account];
        return;
      }
      const existing = held[account];
      if (existing !== undefined && existing.until > until) return;
      held[account] = { until, ...(why === undefined ? {} : { why }), ...(reset === undefined ? {} : { reset }) };
    },
  };
}

/** How long a run waits before it asks the network again while offline. */
export const OFFLINE_WAIT_MS = 5_000;

/** The status while the network is out: it must not promise a switch. */
export const OFFLINE_STATUS = "⚠ offline — waiting for the network";

/** The one line a person gets while the network is out. */
export const OFFLINE_MESSAGE = "You're offline. Waiting for the network.";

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
  /** The run started waiting for the network: the network is out until an answer or a run's end. */
  markOffline(): void;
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
    markOffline(): void {
      failures = Math.max(failures, 2);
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

/** The line for a walk with nowhere to go because every candidate rests until `at` at the earliest. */
export function restingMessage(at: number, now: number): string {
  const when = new Date(Math.max(at, now)).toISOString().slice(0, 16).replace("T", " ");
  return `Every fallback account is resting after a provider limit. The first one is back at ${when} UTC.`;
}

/** What a failed turn meant: the verdict, and whether the run waits for the network on the model it has. */
export type FailureStep = { readonly verdict: FailureVerdict; readonly offline: boolean };

/**
 * Takes one failure in: reads what it means, learns from it about the network, lets the pacing start over when the
 * failure is explained, and rests an account a bare rate limit met. A rest that every session of the machine should
 * know (`verdict.rest.placement === "shared"`) is the caller's to store.
 */
export function noteFailure(input: {
  readonly text: string;
  /** The account that failed, where the host knows it. */
  readonly account: string | undefined;
  /** The provider to name when it doesn't. */
  readonly provider: string;
  /** The list being walked. */
  readonly scoped: readonly ScopedModelLike[];
  readonly episode: EpisodeState;
  readonly transport: TransportMemory;
  readonly bareRests: BareRests;
  readonly now: number;
  readonly debug: (message: string) => void;
}): FailureStep {
  const { text, account, episode, transport, bareRests, now, debug } = input;
  const host = transportHost(account ?? input.provider);
  // THE ROUTES, so the shared rule can tell a move that teaches something from one that does not: every account id
  // collapses to the provider host it reaches (a sibling account is the SAME endpoint).
  const verdict = decideFailure({
    text,
    account,
    now,
    endpoints: { failed: host, candidates: input.scoped.map((entry) => transportHost(entry.model.provider)) },
  });
  // PACING IS FOR FAILURES NOTHING EXPLAINS (owner report, 2026-12-22): a hop the account's own answer explains, or one
  // the network caused, waits for nothing. The 60s cap used to carry over a Wi-Fi outage, so every spent account that
  // answered 402 cost another minute after the network was back.
  if (verdict.category !== null || verdict.transport) episode.switches = 0;
  let offline = false;
  if (verdict.transport) {
    // The failure is the network's, not the account's: no rest. The first of a stretch moves to the next candidate
    // once; the second, with no provider answer in between, is the network and the run waits on its own account.
    // AND A MOVE IS ONLY WORTH MAKING IF IT TEACHES SOMETHING (owner ruling 2026-12-23): when every candidate reaches
    // the endpoint that did not answer there is nothing to learn, so this is the wait from the start.
    const evidence = transport.noteTransportFailure(host);
    offline = evidence.offline || !verdict.anotherEndpoint;
    debug(
      `no answer from ${host} (${evidence.hosts.join(", ")}): ${
        offline ? `waiting ${String(OFFLINE_WAIT_MS)}ms for the network` : "trying another endpoint once"
      }`,
    );
  } else if (text.trim() !== "") {
    // A provider answered, even with an error: the network is up, so the next transport failure is that endpoint's own
    // trouble again.
    transport.noteAnswer();
  }
  if (verdict.rest?.placement === "process") {
    // A bare rate limit writes no shared rest (owner rule 5), but the process remembers, so two accounts that both
    // answer 429 cannot switch back and forth. The reason travels too, like a shared rest's.
    const earned = restFor(text, verdict.category, now);
    bareRests.mark(verdict.rest.account, verdict.rest.until, now, earned.why, earned.reset);
    debug(`bare rate limit on ${verdict.rest.account}: resting it here for ${String(BARE_RATE_LIMIT_REST_MS)}ms`);
  }
  return { verdict, offline };
}

/** The list from the cursor on, wrapping, without the model that failed, those that can't be served and those that rest. */
export function flatCandidates(input: {
  readonly scoped: readonly ScopedModelLike[];
  readonly current: { readonly provider: string; readonly id: string } | null | undefined;
  readonly cursor: number;
  readonly available: (model: { readonly provider: string; readonly id: string }) => boolean;
  readonly resting: RestingUntil | undefined;
  readonly now: number;
}): Array<{ provider: string; id: string }> {
  return buildModelOrder(input.scoped, input.current?.provider ?? "", input.current?.id ?? "", input.cursor).filter(
    (model) => input.available(model) && !isResting(input.resting, model.provider, input.now),
  );
}
