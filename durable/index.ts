/**
 * The durable half of automatic account switching (framework-free, Node-free).
 *
 * Loaded by a durable host (a server-side durable harness, or the Pi Roam
 * plugin wrapper) from an extension archive. Its default export is a factory `(host) => Extension`
 * whose first hook observes the end of every generation run:
 *
 *   pi.generation.onRunEnd(end, api, context)
 *
 * and whose second names the budget a request spends, for a row that has one
 * (billing.ts: `mistral-plan`, and what the host's `requestMarks` say):
 *
 *   pi.generation.beforeProviderRequest({ model, payload }, api, context)
 *
 * The rules:
 *  - pi's own retries come first: the hook only acts after a run has ENDED in
 *    `model_error` (never during a retry, never on a run that answered);
 *  - the conversation must be idle (no live run);
 *  - a person's stop (abort) or any other failure reason never switches;
 *  - WHETHER to switch is the CLI's rule, not ours (settle.ts's isTerminalError):
 *    any error pi settled on, so a bad request, a context overflow or a content
 *    filter moves the run too — one round per turn, then one line;
 *  - WHAT the failure means for the account is the CLI's decision too
 *    (classify.ts's decideFailure): the reason, whether the network is to blame,
 *    and the rest the account earns. Only a reason another account can fix rests
 *    an account, until the reset the provider named; a bare rate limit rests in
 *    this process only (shared by every conversation this process serves, as the
 *    CLI's is by every session it serves); an unreachable host and an error every
 *    account repeats rest nothing;
 *  - the next account in the person's order that is not resting (and is
 *    servable) is configured with the same model id;
 *  - one passive line is written to the chat saying from which account, to
 *    which, and why;
 *  - a continue is submitted with a deterministic request id, so a restart
 *    neither loses it (the host calls `recover()` on start) nor doubles it
 *    (the request id dedupes, and an in-flight switch is skipped);
 *  - the failed attempt is never replayed: pi-ai's transformMessages skips
 *    assistant messages whose stopReason is `error`/`aborted`, and this
 *    module injects no user message and edits no context;
 *  - when every account is resting — and every model of the person's list is
 *    spent or resting as well — one clear line says so and nothing is continued
 *    (no loop);
 *  - the relay never switches: the durable half only reads the account list
 *    (and, when the host supplies one, the person's model list) and configures
 *    the conversation's model + submits a continue. configure() is the host's
 *    only way to say "this conversation is on that model now", so a host that
 *    shows a model label must read what configure() wrote.
 *
 * The host contract (implemented by each harness adapter; nothing shared
 * depends on one host):
 *
 *   host.accounts.groups() -> AccountGroup[]        (read only)
 *   host.conversation(id)  -> ConversationHost      (committed reads + mutations)
 *   host.resting?.load()/save(map)                  (optional durable rest store)
 *   host.modelScope?.(id)  -> ModelScopeLike        (optional: one conversation's ordered
 *                                                    model list; off unless auto is true)
 *   host.on?.("run_end", handler)                   (hosts without pi-durable 1.10 onRunEnd)
 *   host.now?.()                                    (clock, default Date.now)
 *   host.log?.(message)
 */

import { parseAliasId } from "../accounts.ts";
import { markedPayload, planPayload, type RequestMark } from "../billing.ts";
import {
  accountReason,
  decideFailure,
  oneLine,
  restFor,
  type AccountErrorCategory,
} from "../classify.ts";
import {
  buildDelayPolicy,
  buildModelOrder,
  createEpisodeState,
  episodeElapsedMs,
  formatPreAnnounceBanner,
  indexOfScoped,
  restEntry,
  isResting,
  markResting,
  noteError,
  nowOn,
  parseModelEntry,
  pruneResting,
  resetEpisode,
  withUsedUp,
  type EpisodeState,
  type FallbackDelayPolicy,
  type RestingEntry,
  type RestingStored,
  type RestingUntil,
  type ScopedModelLike,
} from "../policy.ts";
import { isTerminalError, runSettleSwitch, waitCancellable } from "../settle.ts";
import { listStopped, reasonOf, restingCauses, restingSentence } from "../shared/resting.ts";
import {
  createBareRests,
  createTransportMemory,
  flatCandidates,
  noteFailure,
  OFFLINE_MESSAGE,
  OFFLINE_STATUS,
  OFFLINE_WAIT_MS,
  type BareRests,
  type TransportMemory,
} from "../failure-step.ts";

export const NAME = "fallback-accounts";
export const GENERATION_TASK = "pi.generation";
export const SWITCH_LINE_KIND = "fallback.account-switch";
/** The run moved to another MODEL of the person's ordered list. */
export const MODEL_SWITCH_LINE_KIND = "fallback.model-switch";
/** An agent with a list of its own waits before it goes on. Not for the page: whoever reads the chat from its journal
 * learns here that the failed run wasn't the end. */
export const MODEL_WAIT_LINE_KIND = "fallback.model-wait";
/** Someone stopped the agent while it could still go on: a restart must not start it again. Not for the page either. */
export const MODEL_STOP_LINE_KIND = "fallback.model-stop";
export const RESTING_LINE_KIND = "fallback.accounts-resting";
/** The endpoint that did not answer, and every candidate of it is behind it. */
export const UNREACHABLE_LINE_KIND = "fallback.provider-unreachable";
/** Every account of the row was tried this turn and each one failed. */
export const EXHAUSTED_LINE_KIND = "fallback.accounts-exhausted";
/**
 * The account is at its limit and the person turned automatic switching OFF for
 * its row: nothing is moved, and one line says why the run stopped. Without it
 * the chat showed only pi's own "The run ended without an answer", which is the
 * same page a network outage shows — a person reading it cannot tell that the
 * account ran out or that a switch exists.
 */
export const AUTO_OFF_LINE_KIND = "fallback.accounts-auto-off";
/** A new chat begins with a model outside the person's list, because nothing in the list can be used now. */
export const OUTSIDE_LIST_LINE_KIND = "fallback.outside-list";

/**
 * THE CHAT'S MODEL MOVED BECAUSE THE ACCOUNT IT WAS ON WAS TAKEN AWAY, and no model was asked anything: Pi Roam's own
 * pool move (its patch 0227) takes the next entry of the chat's list where the account the chat was on is no longer
 * composed on this piercloud, BEFORE the message goes out. There is no failed run to hang a line on, so the harness hands
 * the fact to the half through this symbol and the half says it, in its own words and with the kind its other model
 * switches have (a host that hears nothing moves nothing: the chat says 0217's sentence instead).
 *
 * The same shape as the half's other seams to a host (`pi.goes-on`, the pack's `pi.chat-models`): one
 * `Symbol.for` in the global object of the process the harness and the extension share.
 */
export const MODEL_MOVED = Symbol.for("pi.model-moved");

/** A chat's model moved with no run behind it: where it was, and where it is going out. Ids, as the chat's own settings
 * carry them; the half turns them into the words a person reads. */
export type ModelMoved = {
  readonly conversation: ConversationIdLike;
  /** The send the move belongs to: its own request id at the host, so the one entry per move is also one per send — a
   * send tried twice says it once, and two moves of one chat are two lines. */
  readonly id: string;
  /** The model the chat was on: the pick this piercloud no longer composes. */
  readonly from: { readonly provider: string; readonly model: string };
  /** The model it is on now, which the message goes out with. */
  readonly to: { readonly provider: string; readonly model: string };
};

/** What the half registers under {@link MODEL_MOVED} for the harness that moves a chat's model. */
export type SaysModelMoved = (move: ModelMoved) => Promise<void>;

export type ConversationIdLike = string | number;

export type AccountInfo = { readonly id: string; readonly servable?: boolean };

export type AccountGroup = {
  /** The provider row id the accounts belong to (e.g. "anthropic"). */
  readonly base: string;
  /** The person's account order, e.g. ["anthropic", "anthropic-2"]. */
  readonly order: readonly string[];
  /** Automatic switching; absent or true means on (on by default). */
  readonly auto?: boolean;
  /** Known accounts of the row; an account with servable === false is skipped. */
  readonly accounts?: readonly AccountInfo[];
};

/**
 * The person's ordered MODEL scope: what to go on with when every account of the
 * current model's provider has run out, in the person's own order.
 *
 * It is the CLI's enabledModels list in the shape a slice can carry: one entry
 * per model, spelled "<row>/<model-id>" the way pi spells a scoped model, where
 * <row> is the provider ROW (the account's base id), because on a slice a
 * provider is served by an account of its row and the model id is the same
 * across them. The list is a preference the person wrote, so it is read at each
 * run end (a change needs no restart) and it is OFF unless auto is exactly true:
 * absent, empty or auto:false is the behaviour this half had before models were
 * ever a thing here.
 */
export type ModelScopeLike = {
  readonly order: readonly string[];
  /** Model switching on? Absent or false means off (a cross-model move changes
   * who receives the conversation, so it is never on by itself). */
  readonly auto?: boolean;
  /** A list of scoped models as the CLI has them (an agent's scoped_models, or the person's enabledModels): it is walked
   * as the CLI walks it, from the conversation's cursor, account by account, and nothing outside it is tried
   * ({@link goOnWithOwnList}). */
  readonly own?: boolean;
  /** With `own`: each entry is tried once between two answers, without waits, and then the chat stops. A network that is
   * out is waited for inside the run. For a chat of a person: the CLI goes round until Escape, and between two runs there
   * is nothing here a person could press. */
  readonly once?: boolean;
  /** The list as the person wrote it, when nothing in it can be used now. `order` is empty then, and still the list. */
  readonly unusable?: readonly string[];
};

export type EntryLike = {
  readonly id: string;
  readonly kind: string;
  readonly model?: readonly unknown[];
  readonly data?: unknown;
};

export type LiveFailureLike = {
  readonly taskId?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly first?: string;
};

export type LiveLike = {
  readonly run?: unknown;
  readonly runFailure?: LiveFailureLike;
  /** Which request of the running answer this is (pi-durable's `generation.attempt`), where the host can say. */
  readonly attempt?: number;
};

export type ModelRefLike = { readonly provider: string; readonly modelId: string };

export type ChatLineData =
  | {
      readonly text: string;
      /** Where the chat went on, in the few words that stand behind others ("now on Anthropic 3"): a host that shows
       * the failed tries in one row puts them there and leaves this line out. */
      readonly short: string;
      readonly from: string;
      readonly to: string;
      /** Why the person is told, in the plugin's own words scheme: the three
       * classified reasons, or "error" for a terminal error none of them names
       * (the shared rule switches on those too — the CLI's behaviour). */
      readonly why: AccountErrorCategory | "error";
      readonly detail: string;
      readonly taskId: string;
    }
  | {
      readonly text: string;
      /** As in the line above, with the model where it changed: "now on Anthropic 3 (claude-opus-5-6)". */
      readonly short: string;
      /** "row/model-id": the model the run was on, and the one it went on with. */
      readonly from: string;
      readonly to: string;
      /** The account the run was on: what the turn's earlier messages ran on. */
      readonly fromProvider: string;
      /** The account of the new model's row the conversation was configured on. */
      readonly toProvider: string;
      readonly why: AccountErrorCategory | "error";
      readonly detail: string;
      readonly taskId: string;
      /** The list is the agent's own. */
      readonly own?: true;
    }
  | {
      /** An agent with a list of its own goes on, but not before this moment (epoch ms). */
      readonly until: number;
      readonly own: true;
      readonly taskId: string;
    }
  | { readonly stopped: true }
  | {
      readonly text: string;
      readonly base: string;
      readonly accounts: readonly { readonly account: string; readonly reason: string }[];
      readonly taskId: string;
    }
  | {
      readonly text: string;
      readonly base: string;
      readonly detail: string;
      readonly taskId: string;
    }
  | {
      readonly text: string;
      readonly base: string;
      readonly until?: number;
      readonly accounts: readonly { readonly account: string; readonly until: number }[];
      readonly taskId: string;
      readonly detail: string;
    }
  | {
      readonly text: string;
      readonly base: string;
      readonly account: string;
      readonly taskId: string;
      readonly detail: string;
      /** The list is the agent's own. */
      readonly own?: true;
      /** The turn waits for the network and goes on by itself: a page may say so for as long as it does. */
      readonly waiting?: true;
    }
  | {
      /** Automatic switching is off: the account that ran out, why, and that nothing moved. */
      readonly text: string;
      readonly from: string;
      readonly base: string;
      readonly why: AccountErrorCategory | "error";
      readonly detail: string;
      readonly taskId: string;
    }
  | {
      /** A new chat's start outside the list: the model it begins with, and its account where the host knows that. */
      readonly text: string;
      readonly account?: string;
      readonly model: string;
    }
  | {
      /** The chat went on with the next entry of its list before anything was sent, because the model it was on is no
       * longer composed here (Pi Roam's pool move, told through {@link MODEL_MOVED}). No failed run, so no task; the reason
       * is this half's own ({@link ModelMovedReason}), and the words name no account the person cannot see in Settings. */
      readonly text: string;
      readonly short: string;
      /** "<row>/<model-id>": the model the chat was on, and the one it is going out on. */
      readonly from: string;
      readonly to: string;
      readonly fromProvider: string;
      readonly toProvider: string;
      /** Why the chat is on another model, in the half's own words for it ({@link MOVED_REASONS}). */
      readonly why: ModelMovedReason;
    };

export type ChatLine = {
  readonly kind:
    | typeof SWITCH_LINE_KIND
    | typeof MODEL_SWITCH_LINE_KIND
    | typeof MODEL_WAIT_LINE_KIND
    | typeof MODEL_STOP_LINE_KIND
    | typeof RESTING_LINE_KIND
    | typeof EXHAUSTED_LINE_KIND
    | typeof UNREACHABLE_LINE_KIND
    | typeof AUTO_OFF_LINE_KIND
    | typeof OUTSIDE_LIST_LINE_KIND;
  readonly requestId: string;
  readonly text: string;
  readonly data: ChatLineData;
};

export type ConversationHost = {
  /** Raw committed entries, newest first when order is "descending". */
  entries(
    query?: { readonly order?: "ascending" | "descending" },
    limit?: number,
    cursor?: unknown,
  ): Promise<{ readonly items: readonly EntryLike[]; readonly next?: unknown }>;
  /** Committed live document subset (pi.live): run while busy, runFailure after an unanswered end. */
  live(): Promise<LiveLike | undefined>;
  /** The conversation's current agent model. */
  model(): Promise<ModelRefLike | undefined>;
  /** Resolves once the conversation's NEXT request runs on this model: a
   * continue follows at once, and on the account that ran out it would fail
   * again and be blamed on this one. Rejects when that does not happen. */
  configure(change: { readonly model: ModelRefLike; readonly thinking?: string }): Promise<void>;
  /** Submit a continue; a known requestId answers "duplicate" without writing. */
  continue(requestId: string): Promise<"placed" | "duplicate" | "busy">;
  /** Write one passive chat line; a known requestId is a no-op (no duplicate line). */
  line(line: ChatLine): Promise<void>;
};

/** The model a host configures for one of the document's accounts (see
 * {@link AccountsHost}). */
export type AccountModel = { readonly provider: string; readonly modelId: string };

export type AccountsHost = {
  readonly accounts?: {
    groups(): readonly AccountGroup[] | Promise<readonly AccountGroup[]>;
    /**
     * The document's account a conversation's configured model belongs to.
     *
     * WHY THIS SEAM (measured in a throwaway Pi Roam, 2026-12-23): a host whose
     * model providers are things does not put the account in the failure. Roam
     * composes each kept models.json entry into a pi-ai model whose `provider` is
     * the provider TYPE ("compatible"), so EVERY account of every compatible
     * provider writes "compatible" into its failed message, while the
     * conversation's configured model names the provider's own thing id. Neither
     * is the account the document lists, so the host — the only side that knows
     * its own naming — says which account the conversation is on. Absent (the CLI
     * and pc-agentd, whose providers ARE the document's rows): the failed
     * message's own `provider` is the account, as it always was.
     */
    accountOf?(model: ModelRefLike): string | undefined | Promise<string | undefined>;
    /**
     * The model to configure for account `account` on `modelId`. Absent: the
     * account id IS the provider, which is what the CLI and pc-agentd need.
     * A host that answers undefined says "this account is no provider here", and
     * the walk never configures it.
     */
    modelFor?(account: string, modelId: string): AccountModel | undefined | Promise<AccountModel | undefined>;
    /**
     * What this host calls an account to a person, where that isn't its id: Pi
     * Roam's picker says "Anthropic 4", and a chat line has to say the same. Only
     * the sentences use it; `data` keeps the ids. Absent or undefined: the id.
     */
    labelOf?(account: string): string | undefined;
    /** What this host calls a provider to a person ("DeepSeek"), for the sentences only. Absent or undefined: its id. */
    providerLabelOf?(base: string): string | undefined;
    /**
     * What the status under a failing chat calls this account's model, where the account's id says nothing to a person
     * (a Pi Roam from npm, whose ids are its sign-ins'). Absent: "<account>/<model>".
     */
    statusOf?(account: string, modelId: string): string;
  };
  readonly conversation?: (
    conversationId: ConversationIdLike,
  ) => ConversationHost | undefined | Promise<ConversationHost | undefined>;
  readonly resting?: {
    load(): RestingUntil | Promise<RestingUntil>;
    save(resting: RestingUntil): Promise<void> | void;
    /**
     * One account's change, for a store that other processes write too (Pi Roam
     * runs each session in its own): a whole map saved there would undo a rest
     * another chat wrote after this one read. With these, `save` isn't called.
     */
    mark?(account: string, rest: RestingEntry, now: number): Promise<void> | void;
    clear?(account: string): Promise<void> | void;
  };
  /** The accounts known to be used up at `now` (used-up.ts), read at each call. They are no candidates, and a chat that is
   * on one asks it once. Never stored as rests. Absent: nobody knows. */
  readonly usedUp?: (now: number) => Readonly<Record<string, RestingEntry>>;
  /** The ordered model scope of one conversation (see {@link ModelScopeLike}): a
   * helper's own when its agent file has one, else the person's. Read at each
   * call, so a change needs no restart. Absent is no model fallback; one that
   * throws can't say which models are allowed, and the chat goes on with none.
   *
   * Named modelScope, not models: a durable host already has a `models` of its
   * own (pc-agentd's classifier catalog), and one object cannot be two things. */
  readonly modelScope?: (conversationId: ConversationIdLike) => ModelScopeLike | undefined | Promise<ModelScopeLike | undefined>;
  /** The person's rules on what a provider's requests carry (billing.ts,
   * {@link RequestMark}). Read at each request, so a change needs no restart.
   * Absent is no rule. */
  readonly requestMarks?: () => readonly RequestMark[] | Promise<readonly RequestMark[]>;
  /** Shows a chat's status while its model keeps failing, in the CLI's words (which model is next), and takes it away
   * when `text` is undefined. Absent: the host shows none. */
  readonly retrying?: (conversationId: ConversationIdLike, text: string | undefined) => void;
  readonly on?: (event: string, handler: (event: RunEndSignal) => unknown) => unknown;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** The inter-attempt delay between switches (`{ baseMs, maxMs }`); absent is
   * the shared default, so a slice paces a quota window as the CLI does. */
  readonly delay?: FallbackDelayPolicy;
};

export type RunEndSignal = {
  readonly conversationId: ConversationIdLike;
  readonly kind: "answered" | "unanswered";
  readonly reason: string;
  readonly detail?: string;
  readonly taskId?: string;
  readonly first?: string;
  readonly last?: string;
  /** Whether the host runs this model. Absent: it can't say. */
  readonly serves?: (model: AccountModel) => boolean;
};

type RetryLike = { readonly enabled?: boolean; readonly maxRetries?: number; readonly baseDelayMs?: number; readonly maxAgentDelayMs?: number };

export type RunEndApiLike = {
  readonly conversationId?: ConversationIdLike;
  /** pi-durable reads `settings.retry` from this very object right after `afterResponse` (see {@link holdForNetwork}). */
  readonly settings?: { readonly retry?: RetryLike };
  readonly taskId?: unknown;
  readonly models?: { getModel?(provider: string, id: string): unknown };
};

/** The provider request a host is about to send: the model it goes to, and its body. */
export type ProviderRequestLike = {
  readonly model?: { readonly provider?: unknown; readonly id?: unknown; readonly api?: unknown };
  readonly payload?: unknown;
};

export type GenerationHookHandler = {
  /** The body to send instead, or undefined to send it as it is. */
  beforeProviderRequest(
    request: ProviderRequestLike,
    api: RunEndApiLike,
    context?: unknown,
  ): Promise<{ readonly payload: unknown } | undefined>;
  /** Every message a provider ended, a failed try too, before the host's own retries. */
  afterResponse(message: unknown, api: RunEndApiLike, context?: unknown): Promise<void>;
  onRunEnd(end: unknown, api: RunEndApiLike, context?: unknown): Promise<void>;
};

export type ExtensionLike = {
  readonly name: string;
  readonly hooks: readonly {
    readonly task: string;
    readonly handlers: GenerationHookHandler;
  }[];
};

type CoreState = {
  handled: Set<string>;
  resting: Record<string, RestingStored>;
  /** Rests that live in THIS PROCESS only - a bare rate limit (decideFailure's
   * placement: "process"). Never written to the host's store, and gone when the
   * process is: the CLI keeps the same memory for the same reason. Carries its
   * reason like any other rest - a bare 429's cause is known, a limit - so a
   * line never says "did not record why" about a cause we have. */
  bare: Record<string, RestingStored>;
  /** The consecutive-error episode — the SAME shape the CLI runs: it counts the
   * errors that fed the fallback and the switches this episode made, which is
   * what the inter-attempt delay reads. */
  episode: EpisodeState;
  /** How long to wait between switches: the policy default (the CLI's own 2 s
   * growing to 60 s) unless the host states one (host.delay). */
  delay: FallbackDelayPolicy;
  /** Where the next walk of a list starts: after the entry the chat last went on
   * with, as the CLI's cursor (index.ts `fallbackCursor`), and like that one only
   * in this process. Per chat, one for its model list and one for each row. */
  cursors: Map<string, number>;
  /** Per chat, a switch that was made but whose continue could not be placed (a
   * harness that closes): `recover()` places that continue, and nothing else. */
  unplaced: Map<string, { readonly taskId: string; readonly model: AccountModel }>;
  /** What each conversation with a list of its own has learnt, as one CLI session keeps it. */
  own: Map<string, OwnWalk>;
  /** The conversations whose last run failed and that may still go on (being decided, or waiting for the next try), with
   * how many calls are at it: `recover()` may look at one that is under way. One entry per failed run: the next run's
   * failure starts anew, with a stop of the one before forgotten. */
  going: Map<string, Going>;
  /** Until when a conversation nothing is known of may still go on: a process that just started hasn't looked at its
   * failed runs yet (`recover()`). Zero once it has. */
  startingUntil: number;
  /** The conversations stopped in that time, and those whose run ended in this process. */
  stoppedEarly: Set<string>;
  ended: Set<string>;
  /** The conversations whose first request this process has seen ({@link sayOutsideList}). */
  begun: Set<string>;
  /** Per chat, the failed answers in a row its status counts: every try, where `episode` counts runs. */
  failing: Map<string, EpisodeState>;
  /** Per chat, the last answer this process saw fail: the time the message carries, and when it failed ({@link failedAtOf}). */
  failedNow: Map<string, { readonly began: unknown; readonly at: number }>;
};

/** One answer of a turn: which account and model, and the error it ended with. */
type Attempt = { readonly account: string; readonly model: string; readonly reason: string };

type Going = { readonly run: string; calls: number; stopped: boolean; wentOn: boolean; serves?: RunEndSignal["serves"] };

/** How long a process that never looks at its failed runs may say that they go on. */
const STARTING_MS = 30_000;

/** `last`: the entry ("account/model") the chat went on with last. A name and no place: the list is read again after each
 * failure and may have changed. */
type OwnWalk = { last?: string; readonly episode: EpisodeState; readonly bare: BareRests; readonly transport: TransportMemory };

function ownWalkOf(state: CoreState, conversationId: ConversationIdLike): OwnWalk {
  const chat = String(conversationId);
  let walk = state.own.get(chat);
  if (walk === undefined) {
    walk = { episode: createEpisodeState(), bare: createBareRests(), transport: createTransportMemory() };
    state.own.set(chat, walk);
  }
  return walk;
}

/** Where whoever waits for a conversation's answer (the subagents' engine) asks whether a run that failed is the end of
 * it: `asks` is true while this half may still go on with another model, and `stop` has it not go on. */
export const GOES_ON = Symbol.for("pi.goes-on");
export type GoesOn = { asks(conversation: string): boolean; stop(conversation: string): void };

/** What the extension of a host remembers, for `recover()` in the same process. */
const states = new WeakMap<AccountsHost, CoreState>();

/** Where the walk goes on in the list as it is now: after the entry it took last, else from the top. */
function cursorOf(walk: OwnWalk, scope: readonly ScopeEntry[]): number {
  return (scope.findIndex(({ model }) => entryOf(model.provider, model.id) === walk.last) + 1) % Math.max(1, scope.length);
}

const entryOf = (account: string, modelId: string): string => `${account}/${modelId}`;


/** Remembers that a chat went on with entry `index` of a list of `length`. */
function wentOnWith(state: CoreState, list: string, index: number, length: number): void {
  if (index >= 0) state.cursors.set(list, (index + 1) % length);
}

const modelList = (conversationId: ConversationIdLike): string => `${String(conversationId)}:models`;
const accountList = (conversationId: ConversationIdLike, base: string): string => `${String(conversationId)}:${base}`;

/** What a press on Try again leaves in a chat of a piercloud's Pi Roam (cad0p/pc-tenant patch 0193), beside the run it starts. */
const TRIED_AGAIN_KIND = "pi.sessions.tried-again";

/** Whether a turn begins at this entry: a message to the agent. pi-durable stores
 * one as `pi.user`; Pi Roam's harness as `pi.harness.input`, or under a plugin's
 * own kind with its mark in the data (a webhook's news, a widget's send). A piercloud's
 * Try again adds no message: its press leaves an entry of its own, and asks as anew. */
function beginsTurn(entry: EntryLike): boolean {
  if (entry.kind === "pi.user" || entry.kind === "pi.harness.input" || entry.kind === TRIED_AGAIN_KIND) return true;
  return (entry.data as { harness?: unknown } | null | undefined)?.harness === "drawn";
}

/** How old a failure may be for a chat to go on after it. One that failed longer ago is not moved or sent again because
 * somebody opens it, or because the host starts and hands every failed chat over once more. */
const RECOVER_MAX_AGE_MS = 10 * 60_000;

function newState(delay?: FallbackDelayPolicy): CoreState {
  return {
    handled: new Set(),
    resting: {},
    bare: {},
    episode: createEpisodeState(),
    delay: delay ?? buildDelayPolicy({}),
    cursors: new Map(),
    unplaced: new Map(),
    own: new Map(),
    going: new Map(),
    startingUntil: 0,
    stoppedEarly: new Set(),
    ended: new Set(),
    begun: new Set(),
    failing: new Map(),
    failedNow: new Map(),
  };
}

/** Goes on after a switch to `model`, once per failed run (the request id). */
async function placeContinue(options: {
  readonly host: AccountsHost;
  readonly state: CoreState;
  readonly conversation: ConversationHost;
  readonly conversationId: ConversationIdLike;
  readonly taskId: string;
  readonly model: AccountModel;
}): Promise<void> {
  const { host, state, conversation, taskId, model } = options;
  const chat = String(options.conversationId);
  state.unplaced.delete(chat);
  const going = state.going.get(chat);
  if (going !== undefined) going.wentOn = true;
  try {
    const status = await conversation.continue(`fallback-continue:${taskId}`);
    if (status === "busy") {
      log(host, `fallback-accounts: continue for ${chat} was busy; the next run uses ${model.provider}/${model.modelId}`);
    }
  } catch (error) {
    state.unplaced.set(chat, { taskId, model });
    log(host, `fallback-accounts: continue failed: ${errorTextOf(error)}`);
  }
}

function log(host: AccountsHost, message: string): void {
  try {
    host.log?.(message);
  } catch {
    // A logging failure never stops a switch.
  }
}

/** What a sentence calls `account`: the host's own name for it, else its id. */
function labelOf(host: AccountsHost, account: string): string {
  try {
    return host.accounts?.labelOf?.(account) ?? account;
  } catch {
    return account;
  }
}

/** A provider as a person reads it: the host's name for it, or its id. */
function providerLabelOf(host: AccountsHost, base: string): string {
  try {
    return host.accounts?.providerLabelOf?.(base) ?? base;
  } catch {
    return base;
  }
}

function errorTextOf(error: unknown): string {
  return String((error as Error)?.message ?? error);
}

async function loadResting(host: AccountsHost, state: CoreState, now: number): Promise<Record<string, RestingStored>> {
  let map: Record<string, RestingStored> = { ...state.resting };
  if (host.resting) {
    try {
      const loaded = await host.resting.load();
      if (loaded !== null && typeof loaded === "object") map = { ...loaded };
    } catch (error) {
      log(host, `fallback-accounts: resting load failed: ${errorTextOf(error)}`);
    }
  }
  pruneResting(map, now);
  return map;
}

function usedUpNow(host: AccountsHost, now: number): Readonly<Record<string, RestingEntry>> {
  try {
    return host.usedUp?.(now) ?? {};
  } catch (error) {
    log(host, `fallback-accounts: the used-up accounts are unreadable: ${errorTextOf(error)}`);
    return {};
  }
}

/** Keeps `resting`, in which `account` changed: rests until a time, or is gone from it. */
async function saveResting(
  host: AccountsHost,
  state: CoreState,
  resting: Record<string, RestingStored>,
  account: string,
  now: number,
): Promise<void> {
  state.resting = { ...resting };
  if (!host.resting) return;
  try {
    const entry = restEntry(resting, account);
    if (host.resting.mark !== undefined && host.resting.clear !== undefined) {
      if (entry === undefined) await host.resting.clear(account);
      else await host.resting.mark(account, entry, now);
    } else await host.resting.save({ ...resting });
  } catch (error) {
    log(host, `fallback-accounts: resting save failed: ${errorTextOf(error)}`);
  }
}

function baseOf(provider: string): string {
  return parseAliasId(provider)?.base ?? provider;
}

/**
 * The group a provider id belongs to. AN EXACT ROW ID ALWAYS WINS over parsing
 * (pc-agentd's naming rule): a row may be called custom-x-2 and hold its own
 * key, and parsing that id would hand the row to custom-x instead. Then
 * membership (the id is one of a row's accounts), then the parsed base.
 */
function findGroup(groups: readonly AccountGroup[], provider: string): AccountGroup | undefined {
  const base = baseOf(provider);
  for (const group of groups) if (group.base === provider) return group;
  for (const group of groups) {
    if (group.order.includes(provider)) return group;
    if ((group.accounts ?? []).some((account) => account.id === provider)) return group;
  }
  for (const group of groups) if (group.base === base) return group;
  return undefined;
}

/** The ROW an account id belongs to: the row's own name when the id is exactly a
 * row, else the group's base it is an account of (the same order of
 * preference as {@link findGroup}), else the id as it came. */
function rowOf(groups: readonly AccountGroup[], provider: string): string {
  return findGroup(groups, provider)?.base ?? baseOf(provider);
}

function orderOf(group: AccountGroup): string[] {
  return group.order.length > 0
    ? [...group.order]
    : (group.accounts ?? []).map((account) => account.id);
}

/** The accounts the list calls servable right now.
 *
 * THE FLAG IS A FACT OF THE MOMENT IT WAS WRITTEN, so it is a PREFERENCE, not a
 * wall: an account marked unservable is skipped only while another account of
 * the row can be served, so a stale or wrong false costs one failed try and the
 * next account — what a wrong true costs — instead of taking the person's whole
 * row away. (The candidates list asks for these first and the whole order
 * second.) */
function servableOf(group: AccountGroup): string[] {
  const servable = new Map((group.accounts ?? []).map((account) => [account.id, account.servable]));
  return orderOf(group).filter((id) => servable.get(id) !== false);
}

function assistantMessageOf(entry: EntryLike | undefined): Record<string, unknown> | undefined {
  if (!entry || entry.kind !== "pi.assistant" || !Array.isArray(entry.model)) return undefined;
  const message = entry.model[0];
  if (message === null || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  return record.role === "assistant" ? record : undefined;
}

/**
 * When the failure happened, and whether that is too long ago for the chat to go on. A rest runs from then, however much
 * later this half reads it: a host hands every failed chat over again at its start, and a rest counted from that moment
 * made an account that ran out days ago rest anew at each one.
 *
 * A message carries the time its request BEGAN, and a request can run for many minutes before it fails. So the time is
 * the one this process saw it fail at. Of a failure before this process only the beginning is known: its rest can end
 * early, never late. Never later than `now`, so a clock that went back gives no more than the full rest. A failure this
 * process didn't see and that has no time is an old one, and so is one dated long after now: nobody can say when it was.
 */
function failedAtOf(state: CoreState, conversationId: ConversationIdLike, message: Record<string, unknown>, now: number): { at: number; old: boolean } {
  const began = message.timestamp;
  const seen = state.failedNow.get(String(conversationId));
  const at = seen !== undefined && seen.began === began ? seen.at : began;
  if (typeof at !== "number" || !Number.isFinite(at)) return { at: 0, old: true };
  return { at: Math.min(at, now), old: Math.abs(now - at) > RECOVER_MAX_AGE_MS };
}

/**
 * The accounts this turn has already tried, and why each failed: every assistant
 * message after the person's own last message, in order. The journal is the
 * record, so a restart, a recovery scan or a second event reads the same list —
 * no host has to keep it.
 *
 * `failed` is the account the newest message ran on, given where the host names
 * accounts: there a message's provider is the provider TYPE, and a type can spell
 * another account of the same row. The switch lines between the messages then say
 * which account each earlier one ran on. (Measured in a Pi Roam sandbox,
 * 2026-12-23: anthropic-2 ran out, its message said "anthropic", and the chat
 * stopped with "Every anthropic account failed" with anthropic never asked.)
 *
 * `sinceAnswer`: only what failed since the last answer, however far back that is: a long list can fail more often than
 * one page holds. It is what a list walked `once` doesn't try again.
 */
async function turnAttempts(
  conversation: ConversationHost,
  failed: string | undefined,
  sinceAnswer = false,
): Promise<{ attempts: Attempt[]; closed: boolean }> {
  const page = await conversation.entries({ order: "descending" }, 50);
  const items = Array.isArray(page?.items) ? [...page.items] : [];
  const ends = (entry: EntryLike): boolean => beginsTurn(entry) || (assistantMessageOf(entry)?.stopReason ?? "error") !== "error";
  for (let next = page?.next; sinceAnswer && next !== undefined && !items.some(ends); ) {
    const more = await conversation.entries({ order: "descending" }, 50, next);
    items.push(...more.items);
    next = more.next;
  }
  const out: Attempt[] = [];
  let closed = false;
  let named = failed;
  for (const entry of items) {
    // A person's turn is the boundary: what came before it is another turn.
    if (beginsTurn(entry)) break;
    // A closing line already told this turn's story (every account tried, or
    // every account resting, or a stop): the turn is spent, and another event must
    // not tell the person the same thing again.
    if (entry.kind === EXHAUSTED_LINE_KIND || entry.kind === RESTING_LINE_KIND || entry.kind === MODEL_STOP_LINE_KIND) {
      closed = true;
      break;
    }
    if (named !== undefined && (entry.kind === SWITCH_LINE_KIND || entry.kind === MODEL_SWITCH_LINE_KIND)) {
      const data = entry.data as { from?: unknown; fromProvider?: unknown } | undefined;
      const before = entry.kind === SWITCH_LINE_KIND ? data?.from : data?.fromProvider;
      if (typeof before === "string" && before !== "") named = before;
    }
    const message = assistantMessageOf(entry);
    if (!message) continue;
    if (sinceAnswer && message.stopReason !== "error") break;
    const account = named ?? (typeof message.provider === "string" ? message.provider : "");
    if (account === "") continue;
    out.push({
      account,
      model: typeof message.model === "string" ? message.model : "",
      reason: typeof message.errorMessage === "string" ? message.errorMessage : "",
    });
  }
  return { attempts: out.reverse(), closed };
}

const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** One entry of a scope, with the thinking level written after it. */
type ScopeEntry = ScopedModelLike & { readonly thinking?: string };

/** Whether "pattern" (a provider, "*" for any letters) names the row "base". Read piece by piece, never as a RegExp:
 * a list can come from a project's own file, and one with many stars would hold the chat still. */
function namesRow(pattern: string, base: string): boolean {
  const name = base.toLowerCase();
  const [first = "", ...rest] = pattern.toLowerCase().split("*");
  const last = rest.pop();
  if (last === undefined) return name === first;
  if (!name.startsWith(first)) return false;
  let at = first.length;
  for (const piece of rest) {
    const found = name.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return name.length - last.length >= at && name.endsWith(last);
}

/** The ordered model scope as the shared policy walk reads it: each entry parsed
 * the way pi parses a scoped model ("provider/id", the id may carry slashes, an
 * optional ":level" at the end). A provider with a "*" is every row it names, in
 * the account list's order. A malformed entry is dropped, never guessed, and so
 * is one with a "*" in the model id: no model list is at hand here. */
function modelScopeOf(order: readonly string[], groups: readonly AccountGroup[]): ScopeEntry[] {
  const scope: ScopeEntry[] = [];
  for (const entry of order) {
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    const colon = text.lastIndexOf(":");
    const level = colon === -1 ? "" : text.slice(colon + 1);
    const thinking = THINKING_LEVELS.has(level) ? { thinking: level } : {};
    const { provider, id } = parseModelEntry(THINKING_LEVELS.has(level) ? text.slice(0, colon) : text);
    if (provider === "" || id === "" || id.includes("*")) continue;
    const rows = provider.includes("*") ? groups.map(({ base }) => base).filter((base) => namesRow(provider, base)) : [provider];
    for (const row of rows) scope.push({ model: { provider: row, id }, ...thinking });
  }
  return scope;
}

/** The models this turn has already run with, keyed "row/model-id": the journal's
 * own record, so a restart reads the same list and no model is tried twice in a
 * turn. The account is the carrier; the model is what the walk is about. */
function modelsTriedOf(
  attempts: ReadonlyArray<{ account: string; model: string }>,
  groups: readonly AccountGroup[],
): Set<string> {
  const tried = new Set<string>();
  for (const attempt of attempts) {
    if (attempt.account === "" || attempt.model === "") continue;
    tried.add(`${rowOf(groups, attempt.account)}/${attempt.model}`);
  }
  return tried;
}

/** One model of the person's list, with the ACCOUNTS of its row that could serve
 * it (the person's order, servable ones first): a model is only a candidate
 * while one of its accounts is awake, and a refused configure falls through to
 * the next one instead of dropping the whole model. `to` is the entry as the
 * person spelled it, which is what the chat line shows. */
type ModelCandidate = {
  readonly row: string;
  readonly id: string;
  readonly to: string;
  readonly accounts: readonly string[];
  /** The level written after the model; left out, the chat keeps its own. */
  readonly thinking?: string;
};

/**
 * The models to go on with, in the person's order, minus every model whose row
 * has no account awake right now.
 *
 * THE WALK IS THE CLI'S OWN FUNCTION (policy.ts `buildModelOrder`) at the CLI's
 * cursor: the person's list from the top, and once the chat has switched, from the
 * entry after the one it went on with; wrapping, the current model skipped.
 *
 * A model's row is its provider: when every account of that row is resting (the
 * row is used up) or the person's list carries no account for it at all, the
 * model is not a candidate — the walk moves on instead of configuring a provider
 * nothing can serve. The accounts offered for a candidate are that row's own
 * order, servable ones first (the account walk's preference), with the account a
 * `<row>-<n>`-spelled entry names first: a person who wrote the account meant it.
 */
function modelCandidates(options: {
  scope: readonly ScopeEntry[];
  row: string;
  model: string;
  groups: readonly AccountGroup[];
  resting: RestingUntil;
  now: number;
  cursor: number;
  /** Never a model of `row`: an endpoint that did not answer is not made
   * reachable by moving to another model served behind it. */
  skipRow?: boolean;
}): ModelCandidate[] {
  const walk = buildModelOrder(options.scope, options.row, options.model, options.cursor);
  const awake = (group: AccountGroup): string[] =>
    orderOf(group).filter((id) => !isResting(options.resting, id, options.now));
  const out: ModelCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of walk) {
    const group = findGroup(options.groups, entry.provider);
    if (!group) continue;
    // Two entries that resolve to the same row and model are one model.
    const key = `${group.base}/${entry.id}`;
    if (seen.has(key)) continue;
    // The model the conversation is already on is never a candidate (belt to
    // buildModelOrder's braces: an entry may spell it with an account id).
    if (group.base === options.row && (options.skipRow === true || entry.id === options.model)) continue;
    const available = awake(group);
    if (available.length === 0) continue;
    seen.add(key);
    const servable = servableOf(group);
    const preferred = available.filter((id) => servable.includes(id));
    const ordered = preferred.length > 0 ? preferred : available;
    const named = group.base !== entry.provider && ordered.includes(entry.provider) ? entry.provider : undefined;
    const written = options.scope.find(({ model }) => model.provider === entry.provider && model.id === entry.id);
    out.push({
      row: group.base,
      id: entry.id,
      ...(written?.thinking === undefined ? {} : { thinking: written.thinking }),
      to: `${entry.provider}/${entry.id}`,
      accounts: named === undefined ? ordered : [named, ...ordered.filter((id) => id !== named)],
    });
  }
  return out;
}

/**
 * The model walk: what happens when the ACCOUNT walk of the current model's row
 * has nowhere left to go. It is the CLI's behaviour (owner ruling 2026-12-22:
 * the CLI's is THE behaviour) applied to the list the person wrote, and it is
 * the same move a switch has always been on a slice — configure the
 * conversation, say so in one passive line, submit one idempotent continue.
 *
 * Never a loop: one pass over the person's list per run end, each model once per
 * turn (the journal is the record), and a model whose accounts all rest is
 * skipped rather than waited for. When nothing can be taken, the caller keeps
 * its own answer (the all-resting line).
 *
 * The outcome says which of the three it was: the run moved to another model,
 * the list had nothing this turn could take, or there is no list at all — and
 * only the last one is today's behaviour, with the caller's own words.
 */
export type ModelWalkOutcome = "switched" | "none" | "absent";

async function switchModel(options: {
  host: AccountsHost;
  state: CoreState;
  conversationId: ConversationIdLike;
  conversation: ConversationHost;
  groups: readonly AccountGroup[];
  resting: RestingUntil;
  attempts: ReadonlyArray<{ account: string; model: string }>;
  from: string;
  modelId: string;
  category: AccountErrorCategory | null;
  detail: string;
  taskId: string;
  now: number;
  /** When it failed ({@link failedAtOf}): a reset the provider named as "in 5h" counts from then. */
  failedAt: number;
  /** A delay to use instead of the episode's (an account pass that already
   * waited this run end gives the model walk no second wait). */
  delay?: FallbackDelayPolicy;
  /** Never take a model of the failed account's row (an unreachable endpoint
   * is not made reachable by another model behind it; see {@link modelCandidates}). */
  skipFailedRow?: boolean;
}): Promise<ModelWalkOutcome> {
  const { host, state, conversation } = options;
  if (typeof host.modelScope !== "function") return "absent";
  let models: ModelScopeLike | undefined;
  try {
    models = await host.modelScope(options.conversationId);
  } catch (error) {
    log(host, `fallback-accounts: the model scope is unreadable: ${errorTextOf(error)}`);
    return "absent";
  }
  if (!models || models.auto !== true || !Array.isArray(models.order)) return "absent";
  const scope = modelScopeOf(models.order, options.groups);
  if (scope.length === 0) return "absent";
  const row = rowOf(options.groups, options.from);
  const fromModel = `${row}/${options.modelId}`;
  const candidates = modelCandidates({
    scope,
    row,
    model: options.modelId,
    groups: options.groups,
    resting: options.resting,
    now: options.now,
    cursor: state.cursors.get(modelList(options.conversationId)) ?? 0,
    ...(options.skipFailedRow === true ? { skipRow: true } : {}),
  });
  if (candidates.length === 0) return "none";

  const tried = modelsTriedOf(options.attempts, options.groups);
  tried.add(fromModel);
  const result = await runSettleSwitch<ModelCandidate>({
    candidates,
    label: (candidate) => `${candidate.row}/${candidate.id}`,
    idOf: (candidate) => `${candidate.row}/${candidate.id}`,
    tried,
    episode: state.episode,
    delay: options.delay ?? state.delay,
    cycleLength: Math.max(scope.length, 1),
    debug: (message) => log(host, `fallback-accounts: ${message}`),
    switchTo: async (candidate) => {
      // An account that refuses the configure does not drop the model: the
      // next awake account of the same row is tried before the walk moves on.
      let account: string | undefined;
      let model: AccountModel | undefined;
      for (const candidateAccount of candidate.accounts) {
        const target = await modelForAccount(host, candidateAccount, candidate.id);
        // An account the host cannot name a model for is no provider here
        // (Roam: a document entry with no kept provider behind it).
        if (target === undefined) {
          log(host, `fallback-accounts: ${candidateAccount} is no model provider here`);
          continue;
        }
        try {
          await conversation.configure({ model: target, ...(candidate.thinking === undefined ? {} : { thinking: candidate.thinking }) });
          account = candidateAccount;
          model = target;
          break;
        } catch (error) {
          log(host, `fallback-accounts: configure ${candidateAccount} for ${candidate.row}/${candidate.id} failed: ${errorTextOf(error)}`);
        }
      }
      if (account === undefined || model === undefined) return false;
      const { provider, id } = parseModelEntry(candidate.to);
      wentOnWith(state, modelList(options.conversationId), indexOfScoped(scope, provider, id), scope.length);
      const accounts = orderOf(findGroup(options.groups, candidate.row)!);
      wentOnWith(state, accountList(options.conversationId, candidate.row), accounts.indexOf(account), accounts.length);
      // The same rule as the account line: one plain sentence, the raw answer in `detail`.
      const text = `Switched model from ${fromModel} to ${candidate.to}: ${labelOf(host, options.from)} ${accountReason(
        options.category,
        options.detail,
        options.failedAt,
      )}.`;
      const line: ChatLine = {
        kind: MODEL_SWITCH_LINE_KIND,
        requestId: `fallback-model-line:${options.taskId}`,
        text,
        data: {
          text,
          short: nowOn(labelOf(host, account), candidate.id),
          from: fromModel,
          to: candidate.to,
          fromProvider: options.from,
          toProvider: account,
          why: options.category ?? "error",
          detail: options.detail,
          taskId: options.taskId,
        },
      };
      try {
        await conversation.line(line);
      } catch (error) {
        log(host, `fallback-accounts: model switch line failed: ${errorTextOf(error)}`);
      }
      await placeContinue({ host, state, conversation, conversationId: options.conversationId, taskId: options.taskId, model });
      return true;
    },
  });
  if (result.outcome === "switched") return "switched";
  return "none";
}

/** An own list, flat: each entry once for every account it names, in the person's order, as the CLI resolves a scoped
 * model. An entry with a "*" in the model id is dropped: no model list is at hand here. */
function flatScopeOf(order: readonly string[], groups: readonly AccountGroup[]): ScopeEntry[] {
  const accounts = [...new Set(groups.flatMap((group) => [group.base, ...orderOf(group)]))].filter((id) =>
    groups.some((group) => orderOf(group).includes(id)),
  );
  const scope: ScopeEntry[] = [];
  for (const { model, thinking } of modelScopeOf(order, accounts.map((base) => ({ base, order: [base] }))))
    if (accounts.includes(model.provider) && indexOfScoped(scope, model.provider, model.id) === -1)
      scope.push({ model, ...(thinking === undefined ? {} : { thinking }) });
  return scope;
}

/** The candidates whose account can be used now, or all of them when the list says that of none: a stale "not servable"
 * then costs one try, never the only account. */
function servableFirst<T extends { readonly provider: string }>(groups: readonly AccountGroup[], candidates: readonly T[]): readonly T[] {
  const servable = candidates.filter(({ provider }) => groups.some((group) => servableOf(group).includes(provider)));
  return servable.length === 0 ? candidates : servable;
}

/** How long a model that was just configured may take to be there. */
const SERVES_WAIT_MS = 1_000;

/**
 * What an agent with a list of its own does after a failure: THE CLI'S OWN STEPS (boundary.ts), on the same functions.
 * The list is walked flat from this conversation's cursor, account by account, and goes round again with growing waits;
 * a network that is out is waited for on the model it has; it stops when nothing in the list can be taken. Nothing it
 * learns touches another chat, but for the rests every session shares.
 */
async function goOnWithOwnList(options: {
  readonly host: AccountsHost;
  readonly state: CoreState;
  readonly conversationId: ConversationIdLike;
  readonly conversation: ConversationHost;
  readonly groups: readonly AccountGroup[];
  readonly order: readonly string[];
  readonly unusable?: readonly string[] | undefined;
  /** What failed since the last answer, for a list walked once ({@link ModelScopeLike.once}). */
  readonly failed?: readonly Attempt[] | undefined;
  readonly from: string;
  readonly modelId: string;
  readonly errorText: string;
  readonly taskId: string;
  readonly now: number;
  /** When it failed ({@link failedAtOf}): a rest runs from then. */
  readonly failedAt: number;
  /** Whether the failed run is still where the conversation is, on this model: nobody wrote to it, moved it or stopped it. */
  readonly stands: (on: ModelRefLike | undefined) => Promise<boolean>;
  readonly serves?: ((model: AccountModel) => boolean) | undefined;
}): Promise<void> {
  const { host, state, conversationId, conversation, groups, failed, from, modelId, errorText, taskId, now, failedAt, stands } = options;
  const walk = ownWalkOf(state, conversationId);
  const debug = (message: unknown): void => log(host, `fallback-accounts: ${String(message)}`);
  const say = async (kind: ChatLine["kind"], text: string): Promise<void> => {
    try {
      await conversation.line({
        kind,
        requestId: `fallback-own:${taskId}`,
        text,
        data: { text, base: baseOf(from), account: from, taskId, detail: oneLine(errorText, 140), own: true, ...(kind === UNREACHABLE_LINE_KIND ? { waiting: true } : {}) },
      });
    } catch (error) {
      debug(`line failed: ${errorTextOf(error)}`);
    }
  };
  const sayWait = async (ms: number): Promise<void> => {
    try {
      await conversation.line({
        kind: MODEL_WAIT_LINE_KIND,
        requestId: `fallback-wait:${taskId}`,
        text: "",
        data: { until: Date.now() + ms, own: true, taskId },
      });
    } catch (error) {
      debug(`wait line failed: ${errorTextOf(error)}`);
    }
  };
  noteError(walk.episode, now);
  /** The model the conversation is on: the one that failed, then what this configured. */
  let on = await conversation.model();
  const scope = flatScopeOf(options.order, groups);
  const { verdict, offline } = noteFailure({
    text: errorText,
    account: from,
    provider: from,
    scoped: scope,
    episode: walk.episode,
    transport: walk.transport,
    bareRests: walk.bare,
    now,
    failedAt,
    debug,
  });
  const shared = await loadResting(host, state, now);
  if (verdict.rest?.placement === "shared" && verdict.rest.until > now) {
    const earned = restFor(errorText, verdict.category, failedAt);
    markResting(shared, from, verdict.rest.until, now, earned.why, earned.reset);
    await saveResting(host, state, shared, from, now);
  }
  if (scope.length === 0) {
    const names = options.unusable ?? options.order;
    if (names.length > 0) await say(EXHAUSTED_LINE_KIND, `No model to go on with: ${names.join(", ")} can't be used now.`);
    return;
  }

  // A person's chat waits for the network inside its run, where Stop ends it (holdForNetwork).
  if (offline && failed === undefined) {
    if (!walk.transport.noticeShown()) {
      walk.transport.noteNoticeShown();
      await say(UNREACHABLE_LINE_KIND, OFFLINE_MESSAGE);
    }
    await sayWait(OFFLINE_WAIT_MS);
    const waited = await waitCancellable({ ms: OFFLINE_WAIT_MS, what: "offline wait", cancelMessage: "offline wait cancelled", debug });
    if (waited === "cancelled" || !(await stands(on))) return;
    const model = await conversation.model();
    if (model !== undefined) await placeContinue({ host, state, conversation, conversationId, taskId, model });
    return;
  }

  const resting = withUsedUp({ ...walk.bare.read(now), ...shared }, usedUpNow(host, now));
  const candidates = servableFirst(groups, flatCandidates({
    scoped: scope,
    current: { provider: from, id: modelId },
    cursor: cursorOf(walk, scope),
    available: () => true,
    resting,
    now,
  }));
  const tried = new Set(failed?.map(({ account, model }) => entryOf(account, model)));
  const elsewhere = failed !== undefined && verdict.transport;
  const untried = candidates.filter(({ provider, id }) => !tried.has(entryOf(provider, id)) && !(elsewhere && baseOf(provider) === baseOf(from)));
  const accounts = scope.map(({ model }) => model.provider);
  if (untried.length === 0) {
    if (failed === undefined && !accounts.some((account) => isResting(resting, account, now))) return;
    const { text, allResting } = listStopped({ accounts, resting, failed: failed ?? [{ account: from, reason: errorText }], now, labelOf: (account) => labelOf(host, account) });
    await say(allResting ? RESTING_LINE_KIND : EXHAUSTED_LINE_KIND, text);
    return;
  }

  let left = false;
  const result = await runSettleSwitch<{ provider: string; id: string }>({
    candidates: untried,
    label: ({ provider, id }) => entryOf(provider, id),
    episode: walk.episode,
    delay: failed === undefined ? state.delay : { baseMs: 0, maxMs: 0 },
    cycleLength: scope.length,
    onDelay: sayWait,
    debug,
    switchTo: async (candidate) => {
      left ||= !(await stands(on));
      if (left) return false;
      const target = await modelForAccount(host, candidate.provider, candidate.id);
      if (target === undefined) return false;
      const index = indexOfScoped(scope, candidate.provider, candidate.id);
      const thinking = scope[index]?.thinking;
      try {
        await conversation.configure({ model: target, ...(thinking === undefined ? {} : { thinking }) });
      } catch (error) {
        debug(`configure ${candidate.provider}/${candidate.id} failed: ${errorTextOf(error)}`);
        return false;
      }
      on = target;
      // The CLI's list holds only models it has. Here one it lacks shows itself once it is configured, and a run on it
      // would end with "no model", which nothing goes on from.
      const end = Date.now() + SERVES_WAIT_MS;
      while (options.serves?.(target) === false) {
        if (Date.now() >= end) return false;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      walk.last = entryOf(candidate.provider, candidate.id);
      // The same model on the row's next account reads as a move inside a row does.
      const sameModel = candidate.id === modelId && rowOf(groups, candidate.provider) === rowOf(groups, from);
      const moved =
        sameModel
          ? `Switched from ${labelOf(host, from)} to ${labelOf(host, candidate.provider)}`
          : `Switched model from ${from}/${modelId} to ${candidate.provider}/${candidate.id}`;
      const text = `${moved}: ${labelOf(host, from)} ${accountReason(verdict.category, errorText, failedAt)}.`;
      const line: ChatLine = {
        kind: MODEL_SWITCH_LINE_KIND,
        requestId: `fallback-model-line:${taskId}`,
        text,
        data: {
          text,
          short: nowOn(labelOf(host, candidate.provider), sameModel ? undefined : candidate.id),
          from: `${from}/${modelId}`,
          to: `${candidate.provider}/${candidate.id}`,
          fromProvider: from,
          toProvider: candidate.provider,
          why: verdict.category ?? "error",
          detail: oneLine(errorText, 140),
          taskId,
          own: true,
        },
      };
      try {
        await conversation.line(line);
      } catch (error) {
        debug(`model switch line failed: ${errorTextOf(error)}`);
      }
      await placeContinue({ host, state, conversation, conversationId, taskId, model: target });
      return true;
    },
  });
  if (result.outcome === "none" && !left) await say(EXHAUSTED_LINE_KIND, "All fallback models exhausted.");
}

async function latestAssistantEntry(conversation: ConversationHost): Promise<EntryLike | undefined> {
  const page = await conversation.entries({ order: "descending" }, 50);
  const items = Array.isArray(page?.items) ? page.items : [];
  for (const entry of items) {
    if (assistantMessageOf(entry) !== undefined) return entry;
  }
  return undefined;
}

/**
 * Whether the conversation has MOVED since the run that failed: it runs on a
 * model that is not the one which failed, so this failure is history and nothing
 * here may change where the chat is.
 *
 * WHY (measured on pier, 2026-12-23): the run end is observed after the run, and
 * a person can pick another model in the seconds before the hook acts; the half
 * then configured the failed row's next account with the failed model OVER the
 * person's pick (the composer said Mistral, the chat ran DeepSeek again). A
 * read that fails is "cannot say", never a reason to skip a switch it could make.
 */
async function movedSince(
  host: AccountsHost,
  conversation: ConversationHost,
  provider: string,
  modelId: string,
  known: { readonly account: string; readonly model: ModelRefLike } | undefined,
): Promise<boolean> {
  let current: ModelRefLike | undefined;
  try {
    current = await conversation.model();
  } catch {
    return false;
  }
  if (!current || typeof current.provider !== "string" || typeof current.modelId !== "string") return false;
  // A HOST THAT NAMES ACCOUNTS IS ASKED ABOUT THE MODEL, NOT THE PROVIDER: on
  // such a host the failed message's provider is the provider TYPE, so comparing
  // providers would call every failure "the person moved the chat" and never
  // switch (measured in a Pi Roam sandbox, 2026-12-23: the guard fired on a chat
  // nobody had touched). The failed model id is in the message and is exact, so
  // the model is what a move is measured by.
  if (known !== undefined) return current.modelId !== modelId;
  return current.provider !== provider || current.modelId !== modelId;
}

/**
 * The document's account a conversation is on, when the host can name one (see
 * `AccountsHost.accounts.accountOf`). Undefined is a host that cannot, never an
 * account — a failure to read is "cannot say", and the caller falls back to the
 * failed message's own provider.
 */
async function currentAccount(
  host: AccountsHost,
  conversation: ConversationHost,
): Promise<{ account: string; model: ModelRefLike } | undefined> {
  const name = host.accounts?.accountOf;
  if (typeof name !== "function") return undefined;
  let model: ModelRefLike | undefined;
  try {
    model = await conversation.model();
  } catch {
    return undefined;
  }
  if (!model || typeof model.provider !== "string" || model.provider === "") return undefined;
  try {
    const account = await name(model);
    if (typeof account !== "string" || account === "") return undefined;
    return { account, model };
  } catch (error) {
    log(host, `fallback-accounts: the account of this conversation is unreadable: ${errorTextOf(error)}`);
    return undefined;
  }
}

/**
 * The model to configure for one of the document's accounts: the host's own
 * naming when it has one (`accounts.modelFor`), else the account id as the
 * provider — the CLI's and pc-agentd's shape, where a provider IS the row.
 * Undefined means the host says this account is no provider here.
 */
async function modelForAccount(host: AccountsHost, account: string, modelId: string): Promise<AccountModel | undefined> {
  const resolve = host.accounts?.modelFor;
  if (typeof resolve !== "function") return { provider: account, modelId };
  try {
    const resolved = await resolve(account, modelId);
    if (!resolved || typeof resolved.provider !== "string" || resolved.provider === "") return undefined;
    const id = typeof resolved.modelId === "string" && resolved.modelId !== "" ? resolved.modelId : modelId;
    return { provider: resolved.provider, modelId: id };
  } catch (error) {
    log(host, `fallback-accounts: account ${account} cannot be configured here: ${errorTextOf(error)}`);
    return undefined;
  }
}

async function clearRestFor(host: AccountsHost, state: CoreState, conversation: ConversationHost, now: number): Promise<void> {
  let model: ModelRefLike | undefined;
  try {
    model = await conversation.model();
  } catch {
    return;
  }
  if (!model || typeof model.provider !== "string" || model.provider === "") return;
  // Rests are kept by ACCOUNT, which on a Roam is the host's word, not the provider's id.
  const account = (await currentAccount(host, conversation))?.account ?? model.provider;
  const resting = await loadResting(host, state, now);
  if (resting[account] === undefined) return;
  delete resting[account];
  await saveResting(host, state, resting, account, now);
}

/**
 * Observe one run end. Idempotent for a given failed run (its task id, or the
 * failed assistant entry id when no task id is known): a duplicate event, a
 * restart recovery or a second host hook neither doubles the line nor the
 * continue.
 */
export async function handleRunEnd(host: AccountsHost, signal: RunEndSignal, state: CoreState = newState()): Promise<void> {
  if (!host || !signal || typeof signal !== "object") return;
  const { conversationId } = signal;
  if (conversationId === undefined || conversationId === null) return;
  const chat = String(conversationId);
  if (state.startingUntil > 0) state.ended.add(chat);
  if (!isTerminalError(signal)) {
    // An answer or a person's stop: the next failure starts from nothing, as after any turn of the CLI's.
    const walk = state.own.get(chat);
    if (walk !== undefined) {
      resetEpisode(walk.episode);
      walk.transport.reset();
    }
    showRetrying(host, state, conversationId, undefined);
    return afterRunEnd(host, signal, state);
  }
  // Said before anything is awaited: whoever waits for this conversation's answer asks at once.
  const run = String(signal.taskId ?? "");
  let going = state.going.get(chat);
  if (going?.run !== run) {
    going = { run, calls: 0, stopped: state.stoppedEarly.delete(chat), wentOn: false };
    state.going.set(chat, going);
  }
  going.serves ??= signal.serves;
  // A host can tell of one end twice: its own event, and this extension's hook. The first is being followed already.
  if (run !== "" && going.calls > 0) return;
  going.calls += 1;
  try {
    await afterRunEnd(host, signal, state);
  } finally {
    going.calls -= 1;
    if (going.calls === 0 && state.going.get(chat) === going) {
      state.going.delete(chat);
      // It went on, or it is over: the status said what comes next, and that has come. The count goes on with it.
      showStatus(host, conversationId, undefined);
      if (!going.wentOn) state.failing.delete(chat);
    }
  }
}

function showStatus(host: AccountsHost, conversationId: ConversationIdLike, text: string | undefined): void {
  try {
    host.retrying?.(conversationId, text);
  } catch (error) {
    log(host, `fallback-accounts: the status is not shown: ${errorTextOf(error)}`);
  }
}

/** One more failed answer of a chat (`next`: what it goes on with, if anything), or with `next` undefined the end of them. */
function showRetrying(
  host: AccountsHost,
  state: CoreState,
  conversationId: ConversationIdLike,
  next: { readonly label: string | undefined; readonly offline: boolean; readonly now: number } | undefined,
): void {
  const chat = String(conversationId);
  if (next === undefined) {
    if (state.failing.delete(chat)) showStatus(host, conversationId, undefined);
    return;
  }
  const failing = state.failing.get(chat) ?? createEpisodeState();
  state.failing.set(chat, failing);
  noteError(failing, next.now);
  const text = next.offline
    ? OFFLINE_STATUS
    : next.label === undefined
      ? undefined
      : formatPreAnnounceBanner(next.label, failing.attempts, episodeElapsedMs(failing, next.now));
  showStatus(host, conversationId, text);
}

/** What a chat goes on with if its model keeps failing, as "<account>/<model>": the first entry the walk after the run's
 * end would take, by what is known now. With `elsewhere`, only one behind another endpoint than the model it has. */
async function nextOf(host: AccountsHost, state: CoreState, conversationId: ConversationIdLike, now: number, elsewhere = false): Promise<string | undefined> {
  const conversation = await host.conversation?.(conversationId);
  if (!conversation) return undefined;
  const known = await currentAccount(host, conversation);
  const model = known?.model ?? (await conversation.model());
  if (!model) return undefined;
  const from = known?.account ?? model.provider;
  const { modelId } = model;
  const groups = (await host.accounts?.groups?.()) ?? [];
  const group = findGroup(groups, from);
  if (!group || group.auto === false) return undefined;
  const shared = await loadResting(host, state, now);
  const usedUp = usedUpNow(host, now);
  const models = await host.modelScope?.(conversationId);
  if (models?.own === true) {
    const walk = ownWalkOf(state, conversationId);
    const scope = flatScopeOf(models.order, groups);
    const failed = models.once === true ? (await turnAttempts(conversation, known?.account, true)).attempts : [];
    // Two endpoints that don't answer are the network: nothing to learn from a third.
    const away = ({ account }: { readonly account: string }): boolean => baseOf(account) !== baseOf(from);
    if (elsewhere && failed.some((attempt) => away(attempt) && decideFailure({ text: attempt.reason, now }).transport)) return undefined;
    const first = servableFirst(groups, flatCandidates({
      scoped: scope,
      current: { provider: from, id: modelId },
      cursor: cursorOf(walk, scope),
      available: () => true,
      resting: withUsedUp({ ...walk.bare.read(now), ...shared }, usedUp),
      now,
    })).find(({ provider, id }) => !failed.some(({ account, model }) => account === provider && model === id) && (!elsewhere || away({ account: provider })));
    return first === undefined ? undefined : `${first.provider}/${first.id}`;
  }
  const resting = withUsedUp({ ...state.bare, ...shared }, usedUp);
  const { attempts } = await turnAttempts(conversation, known?.account);
  const tried = new Set([from, ...attempts.map(({ account }) => account)]);
  const [account] = elsewhere ? [] : accountCandidates({ state, conversationId, group, from, modelId, tried, resting, now });
  if (account !== undefined) return host.accounts?.statusOf?.(account, modelId) ?? `${account}/${modelId}`;
  if (models?.auto !== true) return undefined;
  const triedModels = modelsTriedOf(attempts, groups);
  return modelCandidates({
    scope: modelScopeOf(models.order, groups),
    row: group.base,
    model: modelId,
    groups,
    resting,
    now,
    cursor: state.cursors.get(modelList(conversationId)) ?? 0,
    skipRow: elsewhere,
  }).find(({ row, id }) => !triedModels.has(`${row}/${id}`))?.to;
}

/** The accounts of a row a chat may go on with, best first: the walk from its cursor, without those tried this turn and
 * those that rest, servable ones first (a stale "not servable" then costs one try, never the only account). */
function accountCandidates(options: {
  readonly state: CoreState;
  readonly conversationId: ConversationIdLike;
  readonly group: AccountGroup;
  readonly from: string;
  readonly modelId: string;
  readonly tried: ReadonlySet<string>;
  readonly resting: RestingUntil;
  readonly now: number;
}): string[] {
  const { state, conversationId, group, from, modelId, tried, resting, now } = options;
  const servable = servableOf(group);
  const eligible = buildModelOrder(
    orderOf(group).map((id) => ({ model: { provider: id, id: modelId } })),
    from,
    modelId,
    state.cursors.get(accountList(conversationId, group.base)) ?? 0,
  )
    .map(({ provider: id }) => id)
    .filter((id) => !tried.has(id) && !isResting(resting, id, now));
  return [...eligible.filter((id) => servable.includes(id)), ...eligible.filter((id) => !servable.includes(id))];
}

/**
 * THE NETWORK IS OUT, SO THE TURN WAITS (as the CLI's offline wait, boundary.ts: the same model every 5 seconds until one
 * answers, for hours if need be). True when it does.
 *
 * It waits INSIDE the run, in pi-durable's own retry: after this hook pi-durable reads `settings.retry` from the object
 * the hook gets, so that object gets a policy without an end for this one answer. The wait is then a durable backoff: it
 * stands in the store, goes on after a restart, ends at a person's stop, and whoever waits for this answer (a helper's
 * parent, the agent that writes the notes) sees a run that works.
 *
 * Only when nothing else is left: pi's own retries come first, then a model behind another endpoint, if the person's list
 * has one. Any answer of a provider, a refusal too, is judged as ever, with all of pi's own retries: the tries of the
 * outage spent them ({@link retriesAfterOutage}).
 */
async function holdForNetwork(
  host: AccountsHost,
  state: CoreState,
  conversationId: ConversationIdLike,
  api: RunEndApiLike,
  errorText: string,
  now: number,
): Promise<boolean> {
  const retry = api.settings?.retry;
  if (retry === undefined) return false;
  const conversation = await host.conversation?.(conversationId);
  if (!conversation) return false;
  const attempt = (await conversation.live())?.attempt;
  if (attempt !== undefined && retry.enabled !== false && attempt <= (retry.maxRetries ?? 0)) return false;
  if (!decideFailure({ text: errorText, now }).transport) {
    if (attempt !== undefined) await retriesAfterOutage(conversation, api, retry, attempt, now);
    return false;
  }
  const { transport } = ownWalkOf(state, conversationId);
  if (!transport.offline()) {
    // A helper's own list starts its walk, and its first wait, at the run's end (goOnWithOwnList).
    const scope = await host.modelScope?.(conversationId);
    if (scope?.own === true && scope.once !== true) return false;
    if ((await nextOf(host, state, conversationId, now, true)) !== undefined) return false;
  }
  // From here on the run waits for the network: a later failed try of this stretch is the network's too, and its
  // status (OFFLINE_STATUS, said again after a resumed answer that broke off) must not go for lack of evidence.
  transport.markOffline();
  retryWith(api, { ...retry, enabled: true, maxRetries: Infinity, baseDelayMs: OFFLINE_WAIT_MS, maxAgentDelayMs: OFFLINE_WAIT_MS });
  if (!transport.noticeShown()) {
    transport.noteNoticeShown();
    const taskId = String(api.taskId ?? now);
    const base = baseOf((await currentAccount(host, conversation))?.account ?? (await conversation.model())?.provider ?? "");
    await conversation.line({
      kind: UNREACHABLE_LINE_KIND,
      requestId: `fallback-offline:${taskId}`,
      text: OFFLINE_MESSAGE,
      data: { text: OFFLINE_MESSAGE, base, account: base, taskId, detail: oneLine(errorText, 140), waiting: true },
    });
  }
  return true;
}

/**
 * An account that is known to be used up gives the same answer to every retry, so this one is the last: the run ends and
 * the chat goes on with the next account. With no account to go on with, pi's own retries stay.
 */
async function askSpentOnce(
  host: AccountsHost,
  state: CoreState,
  conversationId: ConversationIdLike,
  api: RunEndApiLike,
  errorText: string,
  now: number,
): Promise<void> {
  const retry = api.settings?.retry;
  if (retry === undefined || retry.enabled === false || decideFailure({ text: errorText, now }).category !== "limit") return;
  const usedUp = usedUpNow(host, now);
  if (Object.keys(usedUp).length === 0) return;
  const conversation = await host.conversation?.(conversationId);
  if (!conversation) return;
  const account = (await currentAccount(host, conversation))?.account ?? (await conversation.model())?.provider;
  if (account === undefined || !isResting(usedUp, account, now)) return;
  if ((await nextOf(host, state, conversationId, now)) === undefined) return;
  retryWith(api, { ...retry, enabled: false });
}

/** What pi-durable reads of `settings.retry` for the answer whose hook got `api`. */
function retryWith(api: RunEndApiLike, retry: RetryLike): void {
  Object.defineProperty(api, "settings", { configurable: true, value: { ...api.settings, retry } });
}

/**
 * pi-durable counts every try of an answer, those of an outage too, so the first hiccup after a long one would end the run
 * unretried. Try `attempt` failed, and not for the network: when the last failure of the network was one the run waited
 * for, it gets pi's retries and delays as if the tries since then were all.
 */
async function retriesAfterOutage(conversation: ConversationHost, api: RunEndApiLike, retry: RetryLike, attempt: number, now: number): Promise<void> {
  const { enabled, maxRetries = 0, baseDelayMs = 0, maxAgentDelayMs = Infinity } = retry;
  if (enabled === false) return;
  // This failure is not in the journal yet.
  let since = 1;
  for (const entry of (await conversation.entries({ order: "descending" }, 50))?.items ?? []) {
    const message = assistantMessageOf(entry);
    if (!message) {
      if (beginsTurn(entry)) return;
      continue;
    }
    if (message.stopReason !== "error" || since > maxRetries) return;
    if (decideFailure({ text: String(message.errorMessage ?? ""), now }).transport) {
      if (attempt - since <= maxRetries) return;
      const delay = Math.min(baseDelayMs * 2 ** (since - 1), maxAgentDelayMs);
      return retryWith(api, { ...retry, maxRetries: attempt, baseDelayMs: delay, maxAgentDelayMs: delay });
    }
    since++;
  }
}

/**
 * With nothing usable in the person's list a new chat begins with the host's default, as the CLI does. That can be an
 * account they left out on purpose, so the chat says it, once, before its first answer.
 */
async function sayOutsideList(host: AccountsHost, state: CoreState, conversationId: ConversationIdLike): Promise<void> {
  const chat = String(conversationId);
  if (state.begun.has(chat)) return;
  state.begun.add(chat);
  const conversation = await host.conversation?.(conversationId);
  if (!conversation) return;
  // Asked first: this request's own failure must not count as an earlier answer. From the chat's start, where a fork has
  // its answers too.
  const { items } = await conversation.entries({ order: "ascending" }, 50);
  if (items.some((entry) => assistantMessageOf(entry) !== undefined)) return;
  const list = await host.modelScope?.(conversationId);
  if (list?.unusable === undefined) return;
  const model = await conversation.model();
  if (model === undefined) return;
  // A host with names of its own that has none for this model: its id for it would tell a person nothing.
  const account = typeof host.accounts?.accountOf === "function" ? (await currentAccount(host, conversation))?.account : model.provider;
  const start = account === undefined ? model.modelId : `${labelOf(host, account)} (${model.modelId})`;
  const text = `None of your scoped models can be used now, so this chat begins with ${start}.`;
  await conversation.line({
    kind: OUTSIDE_LIST_LINE_KIND,
    requestId: `fallback-outside-list:${chat}`,
    text,
    data: { text, model: model.modelId, ...(account === undefined ? {} : { account }) },
  });
}

const idOf = (id: unknown): string | undefined => (typeof id === "string" || typeof id === "number" ? String(id) : undefined);

async function afterRunEnd(host: AccountsHost, signal: RunEndSignal, state: CoreState): Promise<void> {
  const { conversationId } = signal;
  if (typeof host.conversation !== "function") return;
  let conversation: ConversationHost | undefined;
  try {
    conversation = await host.conversation(conversationId);
  } catch (error) {
    log(host, `fallback-accounts: conversation ${String(conversationId)} unavailable: ${errorTextOf(error)}`);
    return;
  }
  if (!conversation) return;

  const now = typeof host.now === "function" ? host.now() : Date.now();

  if (signal.kind === "answered") {
    // A run that answered closes the episode (the CLI clears it at turn_end and
    // at settle), so the next failure starts counting from one again.
    resetEpisode(state.episode);
    await clearRestFor(host, state, conversation, now);
    return;
  }
  // The shared rule decides what counts (settle.ts): any error the harness
  // settled on, never a person's stop.
  if (!isTerminalError({ kind: "unanswered", reason: signal.reason })) return;

  let live: LiveLike | undefined;
  try {
    live = await conversation.live();
  } catch (error) {
    log(host, `fallback-accounts: live state unreadable: ${errorTextOf(error)}`);
    return;
  }
  // Only an idle conversation whose ended run failed with model_error.
  if (live?.run !== undefined) return;
  if (live?.runFailure?.reason !== "model_error") return;

  let failedEntry: EntryLike | undefined;
  try {
    failedEntry = await latestAssistantEntry(conversation);
  } catch (error) {
    log(host, `fallback-accounts: entries unreadable: ${errorTextOf(error)}`);
    return;
  }
  const message = assistantMessageOf(failedEntry);
  if (!message || message.stopReason !== "error") return;

  const taskId = String(live.runFailure.taskId ?? signal.taskId ?? failedEntry?.id ?? "");
  if (taskId === "") return;
  const key = `${String(conversationId)}:${taskId}`;
  if (state.handled.has(key)) return;

  // AN OLD FAILURE CHANGES NOTHING. A chat somebody left days ago would go on by itself at the host's next start. And its
  // account may have answered since, in another chat: a rest written now would take it away again.
  const { at: failedAt, old } = failedAtOf(state, conversationId, message, now);
  if (old) {
    state.handled.add(key);
    if (failedAt === 0) log(host, "fallback-accounts: the failed answer has no time, so it counts as an old one");
    return;
  }

  const provider = typeof message.provider === "string" && message.provider !== "" ? message.provider : undefined;
  let modelRef: ModelRefLike | undefined;
  if (!provider || typeof message.model !== "string" || message.model === "") {
    try {
      modelRef = await conversation.model();
    } catch {
      modelRef = undefined;
    }
  }
  // WHICH ACCOUNT FAILED: the host's own naming when it has one (Roam's model
  // providers are things, and the failed message carries the provider TYPE),
  // else the failed message's provider — the CLI's and pc-agentd's shape.
  const known = await currentAccount(host, conversation);
  const from = known?.account ?? provider ?? modelRef?.provider;
  const modelId =
    typeof message.model === "string" && message.model !== ""
      ? message.model
      : known?.model.modelId ?? modelRef?.modelId;
  if (!from || !modelId) return;

  const errorText =
    (typeof message.errorMessage === "string" && message.errorMessage) ||
    signal.detail ||
    live.runFailure.detail ||
    "";
  // A PERSON'S OWN PICK WINS OVER A STALE FAILURE (#70, measured on pier
  // 2026-12-23): the run end is observed after the run, and a person can pick
  // another model in the seconds before the hook acts; without this the half
  // configured the failed row's next account with the FAILED model over their
  // pick. A read that fails is "cannot say", never a reason to skip a switch.
  if (await movedSince(host, conversation, from, modelId, known)) {
    log(host, "fallback-accounts: the chat moved since this run failed — leaving it where it is");
    return;
  }

  let groups: readonly AccountGroup[] = [];
  try {
    const raw = await host.accounts?.groups?.();
    if (Array.isArray(raw)) groups = raw;
  } catch (error) {
    log(host, `fallback-accounts: account groups unavailable: ${errorTextOf(error)}`);
    return;
  }
  if (groups.length === 0) return;
  const group = findGroup(groups, from);
  if (!group) return;

  // WHETHER to switch is settle.ts's rule (isTerminalError), never this one's:
  // an error classify does not name still moves the run to the next account and
  // is told as "a provider error". WHAT it means — the reason, whether the
  // network is to blame, the rest it earns, and whether moving could teach
  // anything — is the CLI's decision (classify.ts's decideFailure), given this
  // host's routes, so no surface can drift.
  const verdict = decideFailure({
    text: errorText,
    account: from,
    now: failedAt,
    endpoints: { failed: baseOf(from), candidates: orderOf(group).map(baseOf) },
  });
  const category = verdict.category;
  // The provider's own words, one line and cut. Every line this half writes
  // carries them in data.detail and never in text: the sentence a person reads
  // is a sentence (the sandbox measured "because out of credit: 402: ...", the
  // words that say what happened, buried in a JSON body).
  const detail = oneLine(errorText, 140);

  // AUTOMATIC SWITCHING IS OFF FOR THIS ROW (2026-12-23). Nothing moves, and
  // the person is still TOLD: pi's own "The run ended without an answer" is what
  // an outage shows too, so a chat that stays silent here cannot be told from a
  // network failure, and nothing on the page says a second account exists. One
  // passive line says the reason and that switching is off — the same sentence
  // every host draws, and never a word in the model's context.
  if (group.auto === false) {
    state.handled.add(key);
    const text = `Stopped: ${labelOf(host, from)} ${accountReason(category, errorText, failedAt)}. Automatic switching is off.`;
    const line: ChatLine = {
      kind: AUTO_OFF_LINE_KIND,
      requestId: `fallback-auto-off:${taskId}`,
      text,
      data: { text, from, base: group.base, why: category ?? "error", detail, taskId },
    };
    try {
      await conversation.line(line);
    } catch (error) {
      log(host, `fallback-accounts: auto-off line failed: ${errorTextOf(error)}`);
    }
    return;
  }

  let own: ModelScopeLike | undefined;
  try {
    const list = await host.modelScope?.(conversationId);
    if (list?.own === true) own = list;
  } catch (error) {
    // Nobody can say which accounts the list allows, so the chat goes to none of them.
    log(host, `fallback-accounts: the model scope is unreadable: ${errorTextOf(error)}`);
    state.handled.add(key);
    const text = "No model to go on with: the list of models can't be read now.";
    try {
      await conversation.line({
        kind: EXHAUSTED_LINE_KIND,
        requestId: `fallback-own:${taskId}`,
        text,
        data: { text, base: group.base, account: from, taskId, detail },
      });
    } catch (failure) {
      log(host, `fallback-accounts: line failed: ${errorTextOf(failure)}`);
    }
    return;
  }
  if (own !== undefined) {
    state.handled.add(key);
    let failed: readonly Attempt[];
    try {
      const turn = await turnAttempts(conversation, known?.account, own.once === true);
      if (turn.closed) return;
      failed = turn.attempts;
    } catch (error) {
      log(host, `fallback-accounts: the turn's attempts are unreadable: ${errorTextOf(error)}`);
      return;
    }
    await goOnWithOwnList({
      host,
      state,
      conversationId,
      conversation,
      groups,
      order: own.order,
      unusable: own.unusable,
      failed: own.once === true ? failed : undefined,
      from,
      modelId,
      errorText,
      taskId,
      now,
      failedAt,
      serves: (model) => state.going.get(String(conversationId))?.serves?.(model) ?? true,
      stands: async (on) => {
        const going = state.going.get(String(conversationId));
        if (going === undefined || going.run !== String(signal.taskId ?? "") || going.stopped) return false;
        try {
          const now = await conversation!.live();
          if (now === undefined || now.run !== undefined || String(now.runFailure?.taskId ?? taskId) !== taskId) return false;
          const model = await conversation!.model();
          if (model?.provider !== on?.provider || model?.modelId !== on?.modelId) return false;
          const page = await conversation!.entries({ order: "descending" }, 50);
          return page.items.find((entry) => beginsTurn(entry) || assistantMessageOf(entry) !== undefined)?.id === failedEntry?.id;
        } catch (error) {
          log(host, `fallback-accounts: the chat is unreadable: ${errorTextOf(error)}`);
          return false;
        }
      },
    });
    return;
  }

  // A TRANSPORT FAILURE A MOVE CANNOT HELP (owner ruling 2026-12-23): every
  // account of this row is behind the endpoint that did not answer — a slice's
  // siblings all go through the one relay — so switching to one of them would
  // land on the same dead host. Nothing rests, nothing is configured, nothing is
  // continued, and the person is told once. A run gets here only when it could not
  // wait inside itself (holdForNetwork): pi-durable doesn't retry these words, or
  // the chat could not be read.
  //
  // THE PERSON'S MODEL LIST IS THE ONE MOVE LEFT (#68): another model of another
  // ROW is another endpoint, so it may answer where this row cannot. Never a
  // model of the failed row itself — that is the host that did not answer.
  if (verdict.transport && !verdict.anotherEndpoint) {
    state.handled.add(key);
    const restingAt = await loadResting(host, state, now);
    let attempts: Attempt[] = [];
    try {
      attempts = (await turnAttempts(conversation, known?.account)).attempts;
    } catch (error) {
      log(host, `fallback-accounts: the turn's attempts are unreadable: ${errorTextOf(error)}`);
    }
    const walked = await switchModel({
      host,
      state,
      conversationId,
      conversation,
      groups,
      resting: restingAt,
      attempts,
      from,
      modelId,
      category,
      detail,
      taskId,
      now,
      failedAt,
      skipFailedRow: true,
    });
    if (walked === "switched") return;
    const unreachable = unreachableText(providerLabelOf(host, group.base), walked);
    const line: ChatLine = {
      kind: UNREACHABLE_LINE_KIND,
      requestId: `fallback-unreachable:${taskId}`,
      text: unreachable,
      data: { text: unreachable, base: group.base, account: from, taskId, detail },
    };
    try {
      await conversation.line(line);
    } catch (error) {
      log(host, `fallback-accounts: unreachable line failed: ${errorTextOf(error)}`);
    }
    return;
  }

  state.handled.add(key);


  // The episode this failure belongs to: the CLI counts an errored turn here,
  // which is what paces the switches (settle.ts) and gives a person the count.
  noteError(state.episode, now);


  // The rests, written where the decision says they belong: a reason another
  // account can fix until the reset the provider named (or the reason's own
  // default), a bare rate limit in this process only, and NOTHING for an error
  // every account would repeat - a bad request is switched away from, not
  // rested, exactly as the CLI has always done it.
  //
  // THE REASON AND THE PROVIDER'S OWN CLOCK ARE STORED WITH THE REST
  // (2026-12-23): a panel, a chat line and this half after a restart all have to
  // say WHICH reason and WHEN without the error text in hand. until is our
  // pause; reset exists only when the provider named a time.
  const shared = await loadResting(host, state, now);
  if (verdict.rest !== null && verdict.rest.until > now) {
    const earned = restFor(errorText, category, failedAt);
    if (verdict.rest.placement === "process") {
      pruneResting(state.bare, now);
      markResting(state.bare, verdict.rest.account, verdict.rest.until, now, earned.why, earned.reset);
    } else {
      markResting(shared, verdict.rest.account, verdict.rest.until, now, earned.why, earned.reset);
      await saveResting(host, state, shared, verdict.rest.account, now);
    }
  }
  const resting = withUsedUp({ ...state.bare, ...shared }, usedUpNow(host, now));

  const order = orderOf(group);
  const servable = servableOf(group);
  // ONE TURN TRIES EACH ACCOUNT ONCE (settle.ts's `tried`, fed from the journal):
  // an error every account repeats — a bad request — ends after one round
  // instead of cycling providers forever.
  let attempts: Attempt[] = [];
  let closed = false;
  try {
    const turn = await turnAttempts(conversation, known?.account);
    attempts = turn.attempts;
    closed = turn.closed;
  } catch (error) {
    log(host, `fallback-accounts: the turn's attempts are unreadable: ${errorTextOf(error)}`);
  }
  const tried = new Set(attempts.map((attempt) => attempt.account));
  tried.add(from);
  // A turn that has already been closed out is spent: the person was told once,
  // and no further failure of it switches or tells again.
  if (closed) return;
  const candidates = accountCandidates({ state, conversationId, group, from, modelId, tried, resting, now });

  // THE PERSON'S MODEL LIST IS THE NEXT STEP (never the first): it is walked
  // only when this row's account walk has nowhere left to go — no account awake
  // or left to try, or every account of the row tried and failed — with the
  // same policy walk, the same pacing and the same one-continue discipline.
  //
  // IT IS WALKED FOR AN UNCLASSIFIED ERROR TOO (a 502, a provider that cannot
  // be reached): the CLI moves on after any terminal error, and an error that no
  // account of this row can fix is exactly the case where another provider can.
  const walkModel = (skipDelay = false): Promise<ModelWalkOutcome> =>
    switchModel({
      host,
      state,
      conversationId,
      conversation: conversation!,
      groups,
      resting,
      attempts,
      from,
      modelId,
      category,
      detail,
      taskId,
      now,
      failedAt,
      ...(skipDelay ? { delay: { baseMs: 0, maxMs: 0 } } : {}),
    });

  // Every account of the row has been tried this turn and each one failed: ONE
  // closing line names them and why, and nothing is continued. WHETHER the last
  // failure was classified decides nothing here: a turn whose first account
  // answered a bad request rests nothing, so once the last account's limit is
  // reached there is no candidate left to walk and no rest to wait for — and
  // that turn ended in silence before (reviewer finding, 2026-12-23). The ONE
  // exception is a row where every account is now resting: the reset time is
  // what a person needs there, and the resting line below says it.
  const everyoneResting = order.length > 0 && order.every((id) => isResting(resting, id, now));
  if (order.length > 0 && order.every((id) => tried.has(id)) && !everyoneResting) {
    if ((await walkModel()) === "switched") return;
    const reasons = [...attempts];
    if (!reasons.some((attempt) => attempt.account === from)) reasons.push({ account: from, model: modelId, reason: errorText });
    const named = order.map((id) => ({
      account: id,
      reason: reasonOf(reasons.find((attempt) => attempt.account === id)?.reason),
    }));
    const text = `Every ${providerLabelOf(host, group.base)} account failed this turn: ${named
      .map((entry) => `${labelOf(host, entry.account)} (${entry.reason})`)
      .join("; ")}.`;
    const line: ChatLine = {
      kind: EXHAUSTED_LINE_KIND,
      requestId: `fallback-exhausted:${taskId}`,
      text,
      data: { text, base: group.base, accounts: named, taskId },
    };
    try {
      await conversation.line(line);
    } catch (error) {
      log(host, `fallback-accounts: exhausted line failed: ${errorTextOf(error)}`);
    }
    return;
  }

  if (candidates.length === 0) {
    const modelWalk = await walkModel();
    if (modelWalk === "switched") return;
    // THE ALL-RESTING SENTENCE IS SHARED (shared/resting.ts): the durable half
    // and the pi CLI now say the same words, with each account's own reason and
    // a clock only where the provider named one. Causes in the person's order,
    // `from` appended only when it is not there; a slice with no model list
    // keeps the sentence it always had.
    const causes = restingCauses({ order: [...order, ...group.order], from, resting, now });
    const text = restingSentence({
      base: providerLabelOf(host, group.base),
      causes,
      now,
      labelOf: (account) => labelOf(host, account),
      spent: modelWalk === "none",
    });
    const accounts = causes.map((entry) => ({
      account: entry.account,
      until: entry.until,
      ...(entry.recorded ? { why: entry.why } : {}),
      ...(entry.reset === undefined ? {} : { reset: entry.reset }),
    }));
    const line: ChatLine = {
      kind: RESTING_LINE_KIND,
      requestId: `fallback-resting:${taskId}`,
      text,
      data: {
        text,
        base: group.base,
        // NO TOP-LEVEL `until`: it carried THIS half's pause, and a host that drew
        // it said "the first one is back at 06:19" about an account nobody had
        // topped up. The provider's own clock travels per account, as `reset`, and
        // only when it named one (maintainer review, 2026-12-23).
        accounts,
        taskId,
        detail,
      },
    };
    try {
      await conversation.line(line);
    } catch (error) {
      log(host, `fallback-accounts: resting line failed: ${errorTextOf(error)}`);
    }
    return;
  }

  // THE LOOP IS SHARED (settle.ts): the same pacing, the same abortable wait and
  // the same "try each candidate, skip the ones that refuse" walk the CLI runs.
  // What stays here is what a switch IS for a slice: configure the account, say
  // so in one passive line, and submit one idempotent continue.
  const result = await runSettleSwitch<string>({
    candidates,
    label: (id) => id,
    idOf: (id) => id,
    tried,
    episode: state.episode,
    delay: state.delay,
    cycleLength: Math.max(order.length, 1),
    debug: (message) => log(host, `fallback-accounts: ${message}`),
    switchTo: async (next) => {
      const target = await modelForAccount(host, next, modelId);
      if (target === undefined) {
        log(host, `fallback-accounts: ${next} is no model provider here`);
        return false;
      }
      try {
        await conversation!.configure({ model: target });
      } catch (error) {
        log(host, `fallback-accounts: configure ${next} failed: ${errorTextOf(error)}`);
        return false;
      }
      wentOnWith(state, accountList(conversationId, group.base), order.indexOf(next), order.length);
      // ONE PLAIN SENTENCE, AND THE RAW ANSWER KEPT BESIDE IT (2026-12-23). The
      // provider's own error text was appended here, so a person read
      // "because out of credit: 402: {"type":"insufficient_quota",…}" — the
      // words that say what happened, buried in a JSON body. It stays in
      // `data.detail` (a host may show it, the failed answer above already
      // carries it); the sentence a person reads is the sentence.
      const left = labelOf(host, from);
      const text = `Switched from ${left} to ${labelOf(host, next)}: ${left} ${accountReason(category, errorText, failedAt)}.`;
      const line: ChatLine = {
        kind: SWITCH_LINE_KIND,
        requestId: `fallback-line:${taskId}`,
        text,
        data: { text, short: nowOn(labelOf(host, next)), from, to: next, why: category ?? "error", detail, taskId },
      };
      try {
        await conversation!.line(line);
      } catch (error) {
        // A line that cannot be written never undoes a switch the harness made.
        log(host, `fallback-accounts: switch line failed: ${errorTextOf(error)}`);
      }
      await placeContinue({ host, state, conversation: conversation!, conversationId, taskId, model: target });
      return true;
    },
  });
  if (result.outcome === "switched") return;
  if (result.outcome === "none") {
    // Every account of the row that could be configured refused or was already
    // tried: the person's model list is what is left. The account pass already
    // waited its turn, so the model walk does not wait again.
    if ((await walkModel(true)) === "switched") return;
    // Nothing could be configured: forget the mark so a later event may retry,
    // and say nothing — the person still has the failed turn's own error.
    state.handled.delete(key);
    log(host, "fallback-accounts: no candidate account could be configured");
  }
}

/** The words for a provider that could not be reached, with or without a model
 * list to go on with: the endpoint fact, then what the person's list could not
 * do, and that nothing about their accounts changed. */
function unreachableText(base: string, walked: ModelWalkOutcome): string {
  const tail = walked === "none" ? " Nothing in your model list could be taken either." : "";
  return `Couldn't reach ${base}: every account of it goes through the endpoint that did not answer, so nothing was switched.${tail} The next turn tries again.`;
}

/**
 * Recover a switch a crash interrupted before the run-end hook could submit
 * the continue. Hosts call this on start for the conversations they own; it is
 * idempotent and never doubles a continue that was already submitted.
 */
export async function recover(
  host: AccountsHost,
  conversationIds: readonly ConversationIdLike[],
  /** False: the host doesn't know all its conversations yet, and will call again. */
  all = true,
): Promise<void> {
  if (!host || !Array.isArray(conversationIds)) return;
  // In the process that made the switch, the extension's own memory: Pi Roam also calls this when a session's settings
  // change, as they do in the middle of a switch, and a second pass from the top would pick another account.
  const state = states.get(host) ?? newState(host?.delay);
  /** The run end one conversation still owes, once all that is read. */
  const owed = async (conversationId: ConversationIdLike): Promise<RunEndSignal | undefined> => {
    try {
      const conversation = await host.conversation?.(conversationId);
      if (!conversation) return undefined;
      const live = await conversation.live();
      if (live?.run !== undefined) return undefined;
      if (live?.runFailure?.reason !== "model_error") return undefined;
      const failed = assistantMessageOf(await latestAssistantEntry(conversation));
      const now = typeof host.now === "function" ? host.now() : Date.now();
      if (failed !== undefined && failedAtOf(state, conversationId, failed, now).old) return undefined;
      // The switch is made and only its continue is missing. The chat is already
      // on the next account, so the whole failure again would blame that one.
      const unplaced = state.unplaced.get(String(conversationId));
      if (unplaced !== undefined && unplaced.taskId === String(live.runFailure.taskId)) {
        const { taskId, model } = unplaced;
        const current = await conversation.model();
        // Another model by now is the person's pick: it stays, and nothing is sent.
        if (current?.provider === model.provider && current?.modelId === model.modelId) {
          await placeContinue({ host, state, conversation, conversationId, taskId, model });
        } else state.unplaced.delete(String(conversationId));
        return undefined;
      }
      const { detail, taskId, first } = live.runFailure;
      return { conversationId, kind: "unanswered", reason: "model_error", detail, taskId, first };
    } catch (error) {
      log(host, `fallback-accounts: recover ${String(conversationId)} failed: ${errorTextOf(error)}`);
      return undefined;
    }
  };
  const ends = await Promise.all(conversationIds.map(owed));
  // Each is marked as going on before this process stops saying so of every conversation.
  const went = ends.map((end) =>
    end === undefined
      ? undefined
      : handleRunEnd(host, end, state).catch((error) =>
          log(host, `fallback-accounts: recover ${String(end.conversationId)} failed: ${errorTextOf(error)}`),
        ),
  );
  if (all) {
    state.startingUntil = 0;
    state.stoppedEarly.clear();
    state.ended.clear();
  }
  await Promise.all(went);
}

/**
 * SAY ONE LINE FOR A CHAT WHOSE MODEL MOVED BEFORE IT SENT ANYTHING (Pi Roam's pool move, {@link MODEL_MOVED}).
 *
 * The same sentence as the half's other model switch, with the reason the half's own accounts document supports: the
 * account it was on is gone from that document ("was removed"), or the account is still here and only the model is not
 * offered any more ("is no longer offered here"). Pi Roam can only say it does not compose the model, so the sentence is
 * not picked there. The account is NOT named: one that is gone is a name Settings cannot show (main, 2027-01-01). What is
 * named is what the person can check: the model it was on and the model that answers now.
 *
 * One durable entry with a request id of the move's own, so a second call for the same move says it once, and nothing is
 * remembered afterwards: there is no list of lines still to say, and a line that cannot be written never stops a send that
 * already went out on the new model.
 */
export async function saysModelMoved(host: AccountsHost, move: ModelMoved): Promise<void> {
  try {
    const conversation = await host.conversation?.(move.conversation);
    if (conversation === undefined) {
      log(host, `fallback-accounts: the moved chat ${String(move.conversation)} is not here`);
      return;
    }
    // A read that fails says nothing about the person's accounts, so the line still goes out (the move happened): an
    // empty document below is answered with the weaker of the two reasons, never with a removal that did not happen.
    const groups = await groupsOf(host);
    const from = `${rowOf(groups, move.from.provider)}/${move.from.model}`;
    const to = `${rowOf(groups, move.to.provider)}/${move.to.model}`;
    const reason = movedReason(groups, move.from.provider);
    const text = `Switched model from ${from} to ${to}: ${MOVED_REASONS[reason]}`;
    await conversation.line({
      kind: MODEL_SWITCH_LINE_KIND,
      requestId: `fallback-moved:${String(move.conversation)}:${move.id}`,
      text,
      data: {
        text,
        short: nowOn(labelOf(host, move.to.provider), move.to.model),
        from,
        to,
        fromProvider: move.from.provider,
        toProvider: move.to.provider,
        why: reason,
      },
    });
  } catch (error) {
    // A line that cannot be written never stops a send: the chat already shows the model it answers on.
    log(host, `fallback-accounts: the moved line is not written: ${errorTextOf(error)}`);
  }
}

/** Why a chat's model moved with no run behind it ({@link MODEL_MOVED}): the account it was on is gone from the person's
 * accounts, or that account is still here and only the model is not offered any more. */
export type ModelMovedReason = "removed" | "not-offered";

/**
 * What the line says for each reason, in the words the half's other switch lines use after the account's name. Neither
 * names the account: a name for one that is gone is a name the person's Settings cannot show (main, 2027-01-01).
 */
const MOVED_REASONS: Readonly<Record<ModelMovedReason, string>> = {
  removed: "the account it was on was removed.",
  "not-offered": "the model it was on is no longer offered here.",
};

/**
 * WHICH of the two it is comes from the half's own accounts document, never from the host: Pi Roam only knows that it
 * does not compose the model the chat was on (an account removed, a model dropped or renamed out of its provider, a
 * provider narrowed in Settings), so a sentence picked there would say "removed" for states that are not removals.
 *
 * THE ACCOUNT IS THE TEST, not only its row: a row that keeps another account is still in the document while the account
 * the chat was on is gone (a multi-account row is this half's ordinary case), and the row's name is what the sentence
 * shows, so that one is a removal all the same. An account the document still names is here; one it does not name was
 * taken away, or never was. A document that answers nothing at all is no witness either way, so it gets the weaker
 * reason: the model is not offered here — which is exactly what the harness knew.
 */
function movedReason(groups: readonly AccountGroup[], provider: string): ModelMovedReason {
  if (groups.length === 0) return "not-offered";
  const group = findGroup(groups, provider);
  if (group === undefined) return "removed";
  // The same membership `findGroup` reads, so the two cannot disagree about an account the document lists only as one of
  // its row's accounts (both shipped hosts fill `order` from `accounts`, but the shape allows either).
  const here = orderOf(group).includes(provider) || (group.accounts ?? []).some((account) => account.id === provider);
  return here ? "not-offered" : "removed";
}

/** The person's accounts document, or nothing: a host whose read fails has said nothing about the accounts, and that is
 * no reason to lose the line about a move that already happened. */
async function groupsOf(host: AccountsHost): Promise<readonly AccountGroup[]> {
  try {
    return (await host.accounts?.groups?.()) ?? [];
  } catch (error) {
    log(host, `fallback-accounts: the accounts are unreadable: ${errorTextOf(error)}`);
    return [];
  }
}

/**
 * The durable Extension factory: `(host) => Extension`.
 *
 * The `pi.generation` `onRunEnd` hook covers pi-durable 1.10 (Pi Roam).
 * Hosts on pi-durable 1.9 also fire `host.on("run_end", event)`;
 * a host whose event registry refuses the unknown event is logged and the
 * extension still loads.
 */
export default function createAccountsExtension(host: AccountsHost): ExtensionLike {
  const state = newState(host?.delay);
  if (host) states.set(host, state);
  state.startingUntil = Date.now() + STARTING_MS;
  const goesOn: GoesOn = {
    asks: (conversation) => {
      const going = state.going.get(conversation);
      if (going !== undefined) return !going.stopped;
      return Date.now() < state.startingUntil && !state.stoppedEarly.has(conversation) && !state.ended.has(conversation);
    },
    stop: (conversation) => {
      const going = state.going.get(conversation);
      if (going !== undefined) going.stopped = true;
      else if (Date.now() < state.startingUntil) state.stoppedEarly.add(conversation);
      else return;
      // The mark above ends with the process, and a failed run may be looked at again by the next one.
      void Promise.resolve(host.conversation?.(conversation))
        .then((chat) =>
          chat?.line({
            kind: MODEL_STOP_LINE_KIND,
            requestId: `fallback-stop:${going?.run ?? String(Date.now())}`,
            text: "",
            data: { stopped: true },
          }),
        )
        .catch((error: unknown) => log(host, `fallback-accounts: the stop is not written: ${errorTextOf(error)}`));
    },
  };
  (globalThis as Record<symbol, unknown>)[GOES_ON] = goesOn;
  // The harness moves a chat's model with no run behind it (its pool move) and asks here whether anyone says it: a host
  // that carried this archive has the line, and a build without the half keeps the sentence and moves nothing.
  (globalThis as Record<symbol, unknown>)[MODEL_MOVED] = (move: ModelMoved) => saysModelMoved(host, move);
  if (typeof host?.on === "function") {
    try {
      host.on("run_end", (event: RunEndSignal) => handleRunEnd(host, event, state));
    } catch (error) {
      log(host, `fallback-accounts: host.on(run_end) unavailable: ${errorTextOf(error)}`);
    }
  }
  return {
    name: NAME,
    hooks: [
      {
        task: GENERATION_TASK,
        handlers: {
          // THE ACCOUNT IS READ FROM THE REQUEST, never from the conversation: the
          // two differ while a switch is under way (measured, 2026-12-23), and the
          // body has to match the account the request is really sent to.
          async beforeProviderRequest(request: ProviderRequestLike, api?: RunEndApiLike): Promise<{ readonly payload: unknown } | undefined> {
            // Not waited for: a line never holds a request.
            if (api?.conversationId !== undefined)
              void sayOutsideList(host, state, api.conversationId).catch((error: unknown) =>
                log(host, `fallback-accounts: the start outside the list is not said: ${errorTextOf(error)}`),
              );
            const provider = request?.model?.provider;
            if (typeof provider !== "string" || provider === "") return undefined;
            const name = host?.accounts?.accountOf;
            let account: string | undefined = provider;
            if (typeof name === "function") {
              try {
                account = await name({ provider, modelId: String(request.model?.id ?? "") });
              } catch (error) {
                log(host, `fallback-accounts: the account of this request is unreadable: ${errorTextOf(error)}`);
                return undefined;
              }
            }
            let payload = planPayload(account, request.model?.api, request.payload);
            if (payload === undefined) {
              try {
                payload = markedPayload(account, request.payload, (await host?.requestMarks?.()) ?? []);
              } catch (error) {
                log(host, `fallback-accounts: the request marks are unreadable: ${errorTextOf(error)}`);
              }
            }
            return payload === undefined ? undefined : { payload };
          },
          // As the CLI's status (boundary.ts), which counts every failed try and goes at the first answer.
          async afterResponse(message: unknown, api: RunEndApiLike): Promise<void> {
            const conversationId = api?.conversationId;
            if (conversationId === undefined || conversationId === null) return;
            const { stopReason, errorMessage, timestamp } = (message ?? {}) as { stopReason?: unknown; errorMessage?: unknown; timestamp?: unknown };
            const now = host?.now?.() ?? Date.now();
            if (stopReason === "error") state.failedNow.set(String(conversationId), { began: timestamp, at: now });
            else state.failedNow.delete(String(conversationId));
            let held = false;
            try {
              if (stopReason === "error") held = await holdForNetwork(host, state, conversationId, api, String(errorMessage ?? ""), now);
              // It answered: the next failure is a new outage, and is said again.
              else state.own.get(String(conversationId))?.transport.reset();
            } catch (error) {
              log(host, `fallback-accounts: the wait for the network is unreadable: ${errorTextOf(error)}`);
            }
            try {
              if (stopReason === "error" && !held) await askSpentOnce(host, state, conversationId, api, String(errorMessage ?? ""), now);
            } catch (error) {
              log(host, `fallback-accounts: whether the account is used up is unreadable: ${errorTextOf(error)}`);
            }
            if (typeof host?.retrying !== "function") return;
            try {
              if (stopReason !== "error") return showRetrying(host, state, conversationId, undefined);
              const offline = held || state.own.get(String(conversationId))?.transport.offline() === true;
              const label = offline ? undefined : await nextOf(host, state, conversationId, now);
              showRetrying(host, state, conversationId, { label, offline, now });
            } catch (error) {
              log(host, `fallback-accounts: the status is unreadable: ${errorTextOf(error)}`);
            }
          },
          async onRunEnd(end: unknown, api: RunEndApiLike): Promise<void> {
            if (end === null || typeof end !== "object") return;
            const record = end as Record<string, unknown>;
            const conversationId = api?.conversationId;
            if (conversationId === undefined || conversationId === null) return;
            const kind = record.kind === "answered" ? "answered" : "unanswered";
            const reason = typeof record.reason === "string" ? record.reason : "";
            const { models } = api;
            const signal: RunEndSignal = {
              conversationId,
              kind,
              reason,
              detail: typeof record.detail === "string" ? record.detail : undefined,
              // pi-durable numbers its tasks and entries.
              taskId: idOf(record.taskId),
              first: idOf(record.first),
              last: idOf(record.last),
              ...(typeof models?.getModel !== "function"
                ? {}
                : { serves: ({ provider, modelId }: AccountModel) => models.getModel!(provider, modelId) !== undefined }),
            };
            await handleRunEnd(host, signal, state);
          },
        },
      },
    ],
  };
}

export { createAccountsExtension };
