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
 *  - only errors another account can fix switch: limit reached, out of credit,
 *    signed out (classify.ts holds the table); a bad request, context overflow,
 *    content filter, missing model, network/transport failure or provider
 *    overload/5xx never does;
 *  - the failed account rests until the reset time in the error text (else a
 *    default by reason), and the next account in the person's order that is not
 *    resting (and is servable) is configured with the same model id;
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
  classifyAccountError,
  oneLine,
  restUntilFor,
  type AccountErrorCategory,
} from "../classify.ts";
import {
  earliestRestEnd,
  formatDuration,
  markResting,
  nextAccount,
  pruneResting,
  type RestingUntil,
} from "../policy.ts";

export const NAME = "fallback-accounts";
export const GENERATION_TASK = "pi.generation";
export const SWITCH_LINE_KIND = "fallback.account-switch";
export const RESTING_LINE_KIND = "fallback.accounts-resting";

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
      readonly why: AccountErrorCategory;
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
    };

export type ChatLine = {
  readonly kind: typeof SWITCH_LINE_KIND | typeof RESTING_LINE_KIND;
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
};

function newState(): CoreState {
  return { handled: new Set(), resting: {} };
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
  const listed = group.order.length > 0 ? group.order : (group.accounts ?? []).map((account) => account.id);
  const servable = new Map((group.accounts ?? []).map((account) => [account.id, account.servable]));
  return listed.filter((id) => servable.get(id) !== false);
}

function assistantMessageOf(entry: EntryLike | undefined): Record<string, unknown> | undefined {
  if (!entry || entry.kind !== "pi.assistant" || !Array.isArray(entry.model)) return undefined;
  const message = entry.model[0];
  if (message === null || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  return record.role === "assistant" ? record : undefined;
}

async function latestAssistantEntry(conversation: ConversationHost): Promise<EntryLike | undefined> {
  const page = await conversation.entries({ order: "descending" }, 50);
  const items = Array.isArray(page?.items) ? page.items : [];
  for (const entry of items) {
    if (assistantMessageOf(entry) !== undefined) return entry;
  }
  return undefined;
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
    await clearRestFor(host, state, conversation, now);
    return;
  }
  if (signal.reason !== "model_error") return;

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
  const category = classifyAccountError(errorText);
  if (!category) return;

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

  state.handled.add(key);

  const resting = await loadResting(host, state, now);
  const until = restUntilFor(errorText, category, now);
  markResting(resting, from, until, now);
  await saveResting(host, state, resting);

  const order = orderOf(group);
  const next = nextAccount(order, from, { resting, now });
  const detail = oneLine(errorText, 140);

  if (next === undefined) {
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

  try {
    await conversation.configure({ model: { provider: next, modelId } });
  } catch (error) {
    state.handled.delete(key);
    log(host, `fallback-accounts: configure ${next} failed: ${errorTextOf(error)}`);
    return;
  }

  const why = accountErrorLabel(category);
  const text = `Switched account from ${from} to ${next} because ${why}${detail === "" ? "" : `: ${detail}`}`;
  const line: ChatLine = {
    kind: SWITCH_LINE_KIND,
    requestId: `fallback-line:${taskId}`,
    text,
    data: { text, from, to: next, why: category, detail, taskId },
  };
  try {
    await conversation.line(line);
  } catch (error) {
    log(host, `fallback-accounts: switch line failed: ${errorTextOf(error)}`);
  }

  try {
    const status = await conversation.continue(`fallback-continue:${taskId}`);
    if (status === "busy") {
      log(host, `fallback-accounts: continue for ${String(conversationId)} was busy; the next run uses ${next}`);
    }
  } catch (error) {
    log(host, `fallback-accounts: continue failed: ${errorTextOf(error)}`);
  }
}

/**
 * Recover a switch a crash interrupted before the run-end hook could submit
 * the continue. Hosts call this on start for the conversations they own; it is
 * idempotent and never doubles a continue that was already submitted.
 */
export async function recover(host: AccountsHost, conversationIds: readonly ConversationIdLike[]): Promise<void> {
  if (!host || !Array.isArray(conversationIds) || conversationIds.length === 0) return;
  const state = newState();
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
  const state = newState();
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
            if (kind === "unanswered" && reason !== "model_error") return;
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
