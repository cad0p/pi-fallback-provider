/**
 * The durable half of automatic account switching (framework-free, Node-free).
 *
 * Loaded by a durable host (a server-side durable harness, or the Pi Roam
 * plugin wrapper) from an extension archive. Its default export is a factory `(host) => Extension`
 * whose one hook observes the end of every generation run:
 *
 *   pi.generation.onRunEnd(end, api, context)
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
 *  - when every account is resting, one clear line says so and nothing is
 *    continued (no loop);
 *  - the relay never switches: the durable half only reads the account list
 *    and configures the conversation's model + submits a continue.
 *
 * The host contract (implemented by each harness adapter; nothing shared
 * depends on one host):
 *
 *   host.accounts.groups() -> AccountGroup[]        (read only)
 *   host.conversation(id)  -> ConversationHost      (committed reads + mutations)
 *   host.resting?.load()/save(map)                  (optional durable rest store)
 *   host.on?.("run_end", handler)                   (hosts without pi-durable 1.10 onRunEnd)
 *   host.now?.()                                    (clock, default Date.now)
 *   host.log?.(message)
 */

import { parseAliasId } from "../accounts.ts";
import {
  accountErrorLabel,
  decideFailure,
  oneLine,
  type AccountErrorCategory,
} from "../classify.ts";
import {
  buildDelayPolicy,
  createEpisodeState,
  earliestRestEnd,
  formatDuration,
  isResting,
  markResting,
  noteError,
  pruneResting,
  resetEpisode,
  type EpisodeState,
  type FallbackDelayPolicy,
  type RestingUntil,
} from "../policy.ts";
import { isTerminalError, runSettleSwitch } from "../settle.ts";

export const NAME = "fallback-accounts";
export const GENERATION_TASK = "pi.generation";
export const SWITCH_LINE_KIND = "fallback.account-switch";
export const RESTING_LINE_KIND = "fallback.accounts-resting";
/** The endpoint that did not answer, and every candidate of it is behind it. */
export const UNREACHABLE_LINE_KIND = "fallback.provider-unreachable";
/** Every account of the row was tried this turn and each one failed. */
export const EXHAUSTED_LINE_KIND = "fallback.accounts-exhausted";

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
};

export type ModelRefLike = { readonly provider: string; readonly modelId: string };

export type ChatLineData =
  | {
      readonly text: string;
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
    };

export type ChatLine = {
  readonly kind:
    | typeof SWITCH_LINE_KIND
    | typeof RESTING_LINE_KIND
    | typeof EXHAUSTED_LINE_KIND
    | typeof UNREACHABLE_LINE_KIND;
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
  configure(change: { readonly model: ModelRefLike }): Promise<void>;
  /** Submit a continue; a known requestId answers "duplicate" without writing. */
  continue(requestId: string): Promise<"placed" | "duplicate" | "busy">;
  /** Write one passive chat line; a known requestId is a no-op (no duplicate line). */
  line(line: ChatLine): Promise<void>;
};

export type AccountsHost = {
  readonly accounts?: {
    groups(): readonly AccountGroup[] | Promise<readonly AccountGroup[]>;
  };
  readonly conversation?: (
    conversationId: ConversationIdLike,
  ) => ConversationHost | undefined | Promise<ConversationHost | undefined>;
  readonly resting?: {
    load(): RestingUntil | Promise<RestingUntil>;
    save(resting: RestingUntil): Promise<void> | void;
  };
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
};

export type RunEndApiLike = { readonly conversationId?: ConversationIdLike };

export type GenerationHookHandler = {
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
  resting: Record<string, number>;
  /** Rests that live in THIS PROCESS only — a bare rate limit (decideFailure's
   * `placement: "process"`). Never written to the host's store, and gone when
   * the process is: the CLI keeps the same memory for the same reason. */
  bare: Record<string, number>;
  /** The consecutive-error episode — the SAME shape the CLI runs: it counts the
   * errors that fed the fallback and the switches this episode made, which is
   * what the inter-attempt delay reads. */
  episode: EpisodeState;
  /** How long to wait between switches: the policy default (the CLI's own 2 s
   * growing to 60 s) unless the host states one (host.delay). */
  delay: FallbackDelayPolicy;
};

function newState(delay?: FallbackDelayPolicy): CoreState {
  return {
    handled: new Set(),
    resting: {},
    bare: {},
    episode: createEpisodeState(),
    delay: delay ?? buildDelayPolicy({}),
  };
}

function log(host: AccountsHost, message: string): void {
  try {
    host.log?.(message);
  } catch {
    // A logging failure never stops a switch.
  }
}

function errorTextOf(error: unknown): string {
  return String((error as Error)?.message ?? error);
}

async function loadResting(host: AccountsHost, state: CoreState, now: number): Promise<Record<string, number>> {
  let map: Record<string, number> = { ...state.resting };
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

async function saveResting(host: AccountsHost, state: CoreState, resting: Record<string, number>): Promise<void> {
  state.resting = { ...resting };
  if (!host.resting) return;
  try {
    await host.resting.save({ ...resting });
  } catch (error) {
    log(host, `fallback-accounts: resting save failed: ${errorTextOf(error)}`);
  }
}

function baseOf(provider: string): string {
  return parseAliasId(provider)?.base ?? provider;
}

function findGroup(groups: readonly AccountGroup[], provider: string): AccountGroup | undefined {
  const base = baseOf(provider);
  for (const group of groups) {
    if (group.base === provider || group.base === base) return group;
    if (group.order.includes(provider)) return group;
    if ((group.accounts ?? []).some((account) => account.id === provider)) return group;
  }
  return undefined;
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
 * The accounts this turn has already tried, and why each failed: every assistant
 * message after the person's own last message, in order. The journal is the
 * record, so a restart, a recovery scan or a second event reads the same list —
 * no host has to keep it.
 */
async function turnAttempts(
  conversation: ConversationHost,
): Promise<{ attempts: Array<{ account: string; reason: string }>; closed: boolean }> {
  const page = await conversation.entries({ order: "descending" }, 50);
  const items = Array.isArray(page?.items) ? page.items : [];
  const out: Array<{ account: string; reason: string }> = [];
  let closed = false;
  for (const entry of items) {
    // A person's turn is the boundary: what came before it is another turn.
    if (entry.kind === "pi.user") break;
    // A closing line already told this turn's story (every account tried, or
    // every account resting): the turn is spent, and another event must not
    // tell the person the same thing again.
    if (entry.kind === EXHAUSTED_LINE_KIND || entry.kind === RESTING_LINE_KIND) {
      closed = true;
      break;
    }
    const message = assistantMessageOf(entry);
    if (!message) continue;
    const account = typeof message.provider === "string" ? message.provider : "";
    if (account === "") continue;
    out.push({ account, reason: typeof message.errorMessage === "string" ? message.errorMessage : "" });
  }
  return { attempts: out.reverse(), closed };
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
async function movedSince(conversation: ConversationHost, provider: string, modelId: string): Promise<boolean> {
  let current: ModelRefLike | undefined;
  try {
    current = await conversation.model();
  } catch {
    return false;
  }
  if (!current || typeof current.provider !== "string" || typeof current.modelId !== "string") return false;
  return current.provider !== provider || current.modelId !== modelId;
}

async function clearRestFor(host: AccountsHost, state: CoreState, conversation: ConversationHost, now: number): Promise<void> {
  let model: ModelRefLike | undefined;
  try {
    model = await conversation.model();
  } catch {
    return;
  }
  if (!model || typeof model.provider !== "string" || model.provider === "") return;
  const resting = await loadResting(host, state, now);
  if (resting[model.provider] === undefined) return;
  delete resting[model.provider];
  await saveResting(host, state, resting);
}

/**
 * Observe one run end. Idempotent for a given failed run (its task id, or the
 * failed assistant entry id when no task id is known): a duplicate event, a
 * restart recovery or a second host hook neither doubles the line nor the
 * continue.
 */
export async function handleRunEnd(host: AccountsHost, signal: RunEndSignal, state: CoreState = newState()): Promise<void> {
  if (!host || !signal || typeof signal !== "object") return;
  const conversationId = signal.conversationId;
  if (conversationId === undefined || conversationId === null) return;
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

  const provider = typeof message.provider === "string" && message.provider !== "" ? message.provider : undefined;
  let modelRef: ModelRefLike | undefined;
  if (!provider || typeof message.model !== "string" || message.model === "") {
    try {
      modelRef = await conversation.model();
    } catch {
      modelRef = undefined;
    }
  }
  const from = provider ?? modelRef?.provider;
  const modelId = typeof message.model === "string" && message.model !== "" ? message.model : modelRef?.modelId;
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
  if (await movedSince(conversation, from, modelId)) {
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
  if (group.auto === false) return;

  // WHETHER to switch is settle.ts's rule (isTerminalError), never this one's:
  // an error classify does not name still moves the run to the next account and
  // is told as "a provider error". WHAT it means — the reason, whether the
  // network is to blame, the rest it earns, and whether moving could teach
  // anything — is the CLI's decision (classify.ts's decideFailure), given this
  // host's routes, so no surface can drift.
  const verdict = decideFailure({
    text: errorText,
    account: from,
    now,
    endpoints: { failed: baseOf(from), candidates: orderOf(group).map(baseOf) },
  });
  const category = verdict.category;

  // A TRANSPORT FAILURE A MOVE CANNOT HELP (owner ruling 2026-12-23): every
  // account of this row is behind the endpoint that did not answer — a slice's
  // siblings all go through the one relay — so switching would land on the same
  // dead host. Nothing rests, nothing is configured, nothing is continued, and
  // the person is told once; the failed attempt is the whole story of the turn.
  if (verdict.transport && !verdict.anotherEndpoint) {
    state.handled.add(key);
    const unreachable = `Couldn't reach ${group.base}: every account of it goes through the endpoint that did not answer, so nothing was switched. The next turn tries again.`;
    const line: ChatLine = {
      kind: UNREACHABLE_LINE_KIND,
      requestId: `fallback-unreachable:${taskId}`,
      text: unreachable,
      data: { text: unreachable, base: group.base, account: from, taskId, detail: oneLine(errorText, 140) },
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
  // every account would repeat — a bad request is switched away from, not
  // rested, exactly as the CLI has always done it.
  const shared = await loadResting(host, state, now);
  if (verdict.rest !== null) {
    if (verdict.rest.placement === "process") {
      pruneResting(state.bare, now);
      markResting(state.bare, verdict.rest.account, verdict.rest.until, now);
    } else {
      markResting(shared, verdict.rest.account, verdict.rest.until, now);
      await saveResting(host, state, shared);
    }
  }
  const resting: RestingUntil = { ...state.bare, ...shared };

  const order = orderOf(group);
  const servable = servableOf(group);
  // ONE TURN TRIES EACH ACCOUNT ONCE (settle.ts's `tried`, fed from the journal):
  // an error every account repeats — a bad request — ends after one round
  // instead of cycling providers forever.
  let attempts: Array<{ account: string; reason: string }> = [];
  let closed = false;
  try {
    const turn = await turnAttempts(conversation);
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
  // The candidates: every other account that is not resting and not tried yet
  // (`settle.ts`'s walk skips a tried one anyway, so leaving it in the list only
  // invented a pass that could come back with nothing), servable ones first (a
  // stale "not servable" then costs one try, never the only account).
  const eligible = order.filter((id) => id !== from && !tried.has(id) && !isResting(resting, id, now));
  const candidates = [
    ...eligible.filter((id) => servable.includes(id)),
    ...eligible.filter((id) => !servable.includes(id)),
  ];
  const detail = oneLine(errorText, 140);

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
    const reasons = [...attempts];
    if (!reasons.some((attempt) => attempt.account === from)) reasons.push({ account: from, reason: errorText });
    const named = order.map((id) => ({
      account: id,
      reason: oneLine(reasons.find((attempt) => attempt.account === id)?.reason || "no reason was reported", 90),
    }));
    const text = `Every ${group.base} account failed this turn: ${named
      .map((entry) => `${entry.account} (${entry.reason})`)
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
    const nextAt = earliestRestEnd(order, resting, now) ?? earliestRestEnd(group.order, resting, now);
    const accounts: Array<{ account: string; until: number }> = [];
    for (const account of order) {
      const at = resting[account];
      if (at !== undefined && at > now) accounts.push({ account, until: at });
    }
    if (resting[from] !== undefined && resting[from] > now && !accounts.some((entry) => entry.account === from)) {
      accounts.push({ account: from, until: resting[from] });
    }
    const back = nextAt !== undefined && nextAt > now ? ` Next one is back in ${formatDuration(nextAt - now)}.` : "";
    const text = `Every ${group.base} account is resting; stopped.${back}`;
    const line: ChatLine = {
      kind: RESTING_LINE_KIND,
      requestId: `fallback-resting:${taskId}`,
      text,
      data: {
        text,
        base: group.base,
        ...(nextAt === undefined ? {} : { until: nextAt }),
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
  const why = category ? accountErrorLabel(category) : "a provider error";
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
      try {
        await conversation!.configure({ model: { provider: next, modelId } });
      } catch (error) {
        log(host, `fallback-accounts: configure ${next} failed: ${errorTextOf(error)}`);
        return false;
      }
      const text = `Switched account from ${from} to ${next} because ${why}${detail === "" ? "" : `: ${detail}`}`;
      const line: ChatLine = {
        kind: SWITCH_LINE_KIND,
        requestId: `fallback-line:${taskId}`,
        text,
        data: { text, from, to: next, why: category ?? "error", detail, taskId },
      };
      try {
        await conversation!.line(line);
      } catch (error) {
        // A line that cannot be written never undoes a switch the harness made.
        log(host, `fallback-accounts: switch line failed: ${errorTextOf(error)}`);
      }
      try {
        const status = await conversation!.continue(`fallback-continue:${taskId}`);
        if (status === "busy") {
          log(host, `fallback-accounts: continue for ${String(conversationId)} was busy; the next run uses ${next}`);
        }
      } catch (error) {
        log(host, `fallback-accounts: continue failed: ${errorTextOf(error)}`);
      }
      return true;
    },
  });
  if (result.outcome === "none") {
    // Nothing could be configured: forget the mark so a later event may retry,
    // and say nothing — the person still has the failed turn's own error.
    state.handled.delete(key);
    log(host, "fallback-accounts: no candidate account could be configured");
  }
}

/**
 * Recover a switch a crash interrupted before the run-end hook could submit
 * the continue. Hosts call this on start for the conversations they own; it is
 * idempotent and never doubles a continue that was already submitted.
 */
export async function recover(host: AccountsHost, conversationIds: readonly ConversationIdLike[]): Promise<void> {
  if (!host || !Array.isArray(conversationIds) || conversationIds.length === 0) return;
  const state = newState(host?.delay);
  for (const conversationId of conversationIds) {
    try {
      if (typeof host.conversation !== "function") return;
      const conversation = await host.conversation(conversationId);
      if (!conversation) continue;
      const live = await conversation.live();
      if (live?.run !== undefined) continue;
      if (live?.runFailure?.reason !== "model_error") continue;
      await handleRunEnd(
        host,
        {
          conversationId,
          kind: "unanswered",
          reason: "model_error",
          detail: live.runFailure.detail,
          taskId: live.runFailure.taskId,
          first: live.runFailure.first,
        },
        state,
      );
    } catch (error) {
      log(host, `fallback-accounts: recover ${String(conversationId)} failed: ${errorTextOf(error)}`);
    }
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
          async onRunEnd(end: unknown, api: RunEndApiLike): Promise<void> {
            if (end === null || typeof end !== "object") return;
            const record = end as Record<string, unknown>;
            const conversationId = api?.conversationId;
            if (conversationId === undefined || conversationId === null) return;
            const kind = record.kind === "answered" ? "answered" : "unanswered";
            const reason = typeof record.reason === "string" ? record.reason : "";
            if (kind === "unanswered" && !isTerminalError({ kind: "unanswered", reason })) return;
            const signal: RunEndSignal = {
              conversationId,
              kind,
              reason,
              detail: typeof record.detail === "string" ? record.detail : undefined,
              taskId: typeof record.taskId === "string" ? record.taskId : undefined,
              first: typeof record.first === "string" ? record.first : undefined,
              last: typeof record.last === "string" ? record.last : undefined,
            };
            await handleRunEnd(host, signal, state);
          },
        },
      },
    ],
  };
}

export { createAccountsExtension };
