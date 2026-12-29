// The Pi Roam adapter of the fallback-accounts durable half: the same
// `durable/index.ts` a durable host loads reaches every Roam conversation
// through `HarnessPlugins`, with this adapter supplying the host contract.
//
// The accounts and their order/auto come from the root-owned
// /etc/pi/accounts.json (empty until the relay generator's follow-up writes it;
// until then no switch happens, never a wrong one). The conversation reads and
// mutations go through Durable: configure the next account's model, submit a
// continue with the deterministic request id, and write one passive chat line.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_CONTEXT, contribute, defineFacet, reportError } from "@earendil-works/p4/v1";
import { admitBySessionAccess, AgentDoc, ConversationBusy, LiveDoc, WorkerRuntime } from "@earendil-works/p4/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from "@earendil-works/p4/v1/worker/harness";
import { parseMarks, type RequestMark } from "./billing.ts";
import createAccountsExtension, {
  recover,
  type AccountsHost,
  type ConversationHost,
  type ConversationIdLike,
  type ModelRefLike,
  type ModelScopeLike,
} from "./durable/index.ts";
import { type RetryLine, RetryLines, Retrying } from "./contract.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";
import { createRestStore, restsDir, type RestStore } from "./rests.ts";
import { hasAnswerPiece } from "./shared/answer.ts";
import { accountsFilePath, modelListFilePath, parseAccountsJson, parseModelList, parseModelScope } from "./shared/pi.ts";
import { providerNaming, readProviderNaming, switchModel, type ProviderNaming } from "./shared/providers.ts";

function readGroups(): ReturnType<typeof parseAccountsJson> {
  try {
    return parseAccountsJson(readFileSync(accountsFilePath(), "utf8"));
  } catch {
    return [];
  }
}

/** The person's own scoped models (the pi CLI's enabledModels, /scoped-models), resolved by whoever set this Pi up. They
 * are walked in the CLI's order, each entry once, so a chat here goes on where the same chat in the terminal would. Read
 * at each call, as the accounts are. */
function readList(): ModelScopeLike | undefined {
  try {
    const list = parseModelList(readFileSync(modelListFilePath(), "utf8"), readGroups());
    return list === undefined ? undefined : { ...list, auto: true, own: true, once: true };
  } catch {
    return undefined;
  }
}

/** The person's ordered model list, from the same document. Read at each call,
 * so a list written while Roam runs needs no restart; a document with no list is
 * no model fallback at all, which is every slice until a person asks. */
function readModels(): ReturnType<typeof parseModelScope> {
  try {
    return parseModelScope(readFileSync(accountsFilePath(), "utf8"));
  } catch {
    return undefined;
  }
}

/** The person's request-marks.json (billing.ts), where the administrator laid it. A
 * Pi without the file sends every request as it is. */
function readMarks(): readonly RequestMark[] {
  try {
    return parseMarks(readFileSync(process.env.PC_REQUEST_MARKS_FILE?.trim() || "/etc/pi/request-marks.json", "utf8"));
  } catch {
    return [];
  }
}

/** Where a plugin that starts helpers says which models one of them may go on with: the `scoped_models` of its agent
 * file (pc.subagents). Undefined for a chat, and for a helper whose file has no list. */
const HELPER_MODELS = Symbol.for("pi.helper-models");
type HelperModels = (conversation: string) => Promise<readonly string[] | undefined>;

/** The list one conversation goes on with: a helper's own (its file wrote it, so it is on), else the person's scoped
 * models, else the list the accounts document carries. */
async function modelsOf(conversation: ConversationIdLike): Promise<ModelScopeLike | undefined> {
  const own = await (globalThis as { [HELPER_MODELS]?: HelperModels })[HELPER_MODELS]?.(String(conversation));
  return own === undefined ? (readList() ?? readModels()) : { order: own, auto: true, own: true };
}

/** How long one read of the Pi's providers stands: a run end asks once for the
 * account that failed and once per candidate, and a person's settings change
 * needs no faster answer than the turn that follows it. */
const NAMING_MEMO_MS = 2_000;

let namingMemo: { readonly at: number; readonly naming: ProviderNaming } | undefined;

/**
 * The Pi's model providers by both namings (see shared/providers.ts), read-only.
 * A store this cannot read is NO provider, never a wrong one: every translation
 * answers undefined, and the half then configures nothing and claims nothing.
 */
function providerNamingNow(workerDir: string): ProviderNaming {
  const now = Date.now();
  if (namingMemo !== undefined && now - namingMemo.at < NAMING_MEMO_MS) return namingMemo.naming;
  let naming = providerNaming(undefined, [], []);
  try {
    const accounts = readGroups().flatMap((group) => [...group.order, ...group.accounts.map((account) => account.id)]);
    naming = readProviderNaming(workerDir, accounts);
  } catch (error) {
    try {
      reportError("pc.fallback-accounts: the Pi's model providers are unreadable", error as Error, BACKGROUND_CONTEXT);
    } catch {
      // A log line never stops a switch; and this is the read that would feed one.
    }
  }
  namingMemo = { at: now, naming };
  return naming;
}

/** The host contract over Durable's harness; reads the current harness at each call. */
function roamHost(harness: { value: any }, workerDir: () => string, heldThings: { readonly value?: any }, tell: (line: RetryLine) => Promise<unknown>): AccountsHost {
  const context = BACKGROUND_CONTEXT;
  // THE RESTS EVERY CHAT OF THIS PI READS, in the CLI's own files (rests.ts): a
  // worker is one session, so a rest kept in its memory made every new chat ask
  // the spent account again. They lie in the Pi's own folder, beside the store.
  let opened: RestStore | undefined;
  // THE STATUS COMES DOWN AT THE FIRST PIECE OF THE ANSWER (issue #104), not
  // when the run ends: while a line is shown, watch the chat's live partial;
  // the first text, thinking or tool call clears the line. A later failure
  // sets the line again through the durable half, which starts a fresh watch.
  const watching = new Map<string, { armed: boolean; detach?: () => void }>();
  const stopWatching = (conversation: string): void => {
    const watch = watching.get(conversation);
    if (watch === undefined) return;
    watching.delete(conversation);
    try {
      watch.detach?.();
    } catch {
      // A closing worker is no failure.
    }
  };
  const watchAnswer = (conversation: string): void => {
    if (watching.has(conversation)) return;
    const open = harness.value;
    if (open === undefined || open === null || open.closing) return;
    const id = Number(conversation);
    if (!Number.isFinite(id)) return;
    const watch: { armed: boolean; detach?: () => void } = { armed: false };
    watching.set(conversation, watch);
    const clear = (): void => {
      if (watching.get(conversation) !== watch) return;
      stopWatching(conversation);
      tell({ conversation, text: "" }).catch((error: unknown) =>
        reportError("pc.fallback-accounts: the status is not cleared", error as Error, context),
      );
    };
    Promise.resolve(
      open.durable.observeDoc(
        LiveDoc,
        id,
        {
          advance(call: any) {
            if (call?.kind !== "value") return;
            const live = call.value as { generation?: { message?: unknown } } | undefined;
            if (!hasAnswerPiece(live?.generation?.message)) {
              watch.armed = true;
              return;
            }
            if (!watch.armed) return;
            watch.armed = false;
            queueMicrotask(clear);
          },
          end() {
            if (watching.get(conversation) === watch) watching.delete(conversation);
            watch.detach = undefined;
          },
        },
        context,
      ) as Promise<{ value?: unknown; detach?: () => void } | undefined>,
    )
      .then((observed) => {
        if (observed === undefined) {
          if (watching.get(conversation) === watch) watching.delete(conversation);
          return;
        }
        if (watching.get(conversation) !== watch) {
          observed.detach?.();
          return;
        }
        watch.detach = () => observed.detach?.();
        const live = observed.value as { generation?: { message?: unknown } } | undefined;
        if (!hasAnswerPiece(live?.generation?.message)) watch.armed = true;
      })
      .catch((error: unknown) => {
        if (watching.get(conversation) === watch) watching.delete(conversation);
        try {
          reportError("pc.fallback-accounts: the answer start is not watched", error as Error, context);
        } catch {
          // A log line never stops a switch.
        }
      });
  };
  const rests = (): RestStore => {
    if (opened === undefined) {
      opened = createRestStore(restsDir(join(workerDir(), "..", "..")), (message) => {
        try {
          reportError("pc.fallback-accounts: " + message, new Error(message), context);
        } catch {
          // A log line never stops a switch.
        }
      });
      opened.prune(Date.now());
    }
    return opened;
  };
  return {
    resting: {
      load: () => rests().entries(Date.now()),
      // Not called while mark and clear are here: another chat's rest would be lost.
      save: () => {},
      mark: (account, rest, now) => rests().mark(account, rest.until, now, rest),
      clear: (account) => rests().clear(account),
    },
    accounts: {
      labelOf: (account: string) => providerNamingNow(workerDir()).labelOf(account),
      groups: () => readGroups(),
      // WHICH ACCOUNT A CONVERSATION IS ON, in the document's language: the failed
      // message cannot say it on a Roam (its provider is the provider TYPE, see
      // shared/providers.ts), so the adapter — the only side that knows its own
      // namings — names the conversation's model provider.
      accountOf: (model: ModelRefLike) =>
        typeof model?.provider === "string" && model.provider !== "" ? providerNamingNow(workerDir()).nameOf(model.provider) : undefined,
      // WHAT TO CONFIGURE FOR ONE OF THE DOCUMENT'S ACCOUNTS: the SAME model id on
      // the model provider that account is (an account switch, never a model one).
      // An account with no kept provider here is undefined: nothing is configured.
      modelFor: (account: string, modelId: string) => {
        const provider = providerNamingNow(workerDir()).idOf(account);
        return provider === undefined ? undefined : { provider, modelId };
      },
    },
    modelScope: (id: ConversationIdLike) => modelsOf(id),
    requestMarks: () => readMarks(),
    conversation: async (id: ConversationIdLike): Promise<ConversationHost | undefined> => {
      const open = harness.value;
      if (open === undefined || open === null || open.closing) return undefined;
      const conversation = await open.durable.conversation(Number(id), context);
      if (conversation === undefined) return undefined;
      return {
        entries: (query, limit = 50, cursor) =>
          conversation.entries(query ?? { order: "descending" }, limit, cursor, context),
        live: async () => {
          const live = await open.durable.snapshot(LiveDoc, conversation.id, context);
          return live === undefined ? undefined : { run: live.run, runFailure: live.runFailure, attempt: live.generation?.attempt };
        },
        model: async () => {
          const agent = await open.durable.snapshot(AgentDoc, conversation.id, context);
          return agent?.model;
        },
        // THE MODEL MOVES THROUGH THE SESSION'S OWN DOOR, NOT DURABLE'S.
        // A conversation's model written straight into Durable stands only until
        // the harness walks the session's row again (p4's KnownSettings says so:
        // "the harness overwrites a change made in Durable directly when it walks
        // the entry next"), and the other account's model is never DEFINED for the
        // session — the run then ends "no_model". Measured in a throwaway sandbox
        // on 2026-12-23: the configured chat showed the next account in the
        // composer and failed every message after it, and the next person's
        // message put the chat back on the account that had run out.
        // The session's agent thing is where a person's own model pick goes: its
        // setModel writes the session's row, the providers fetch the model's
        // definition, and the conversation follows it.
        configure: async (change) => {
          const agent = heldThings?.value?.agent;
          if (agent !== undefined && agent !== null && typeof agent.setModel === "function") {
            const conversationId = conversation.id;
            await switchModel(
              {
                setModel: (model) => agent.setModel({ conversation: String(conversationId), model }, context),
                read: async () => {
                  const doc = await open.durable.snapshot(AgentDoc, conversationId, context);
                  return doc?.model === undefined
                    ? undefined
                    : { provider: doc.model.provider, modelId: doc.model.modelId, thinking: doc.thinkingLevel };
                },
              },
              change.model.provider,
              change.model.modelId,
              undefined,
              undefined,
              change.thinking,
            );
            return;
          }
          await conversation.configure(
            { model: change.model, ...(change.thinking === undefined ? {} : { thinkingLevel: change.thinking }) },
            context,
          );
        },
        continue: async (requestId) => {
          try {
            await conversation.submit({ type: "continue", requestId }, context);
            return "placed";
          } catch (error) {
            if (error instanceof ConversationBusy || (error as any)?.constructor?.name === "ConversationBusy") {
              return "busy";
            }
            throw error;
          }
        },
        line: async (line) => {
          await conversation.submit(
            { type: "write", requestId: line.requestId, entry: { kind: line.kind, data: line.data } },
            context,
          );
        },
      };
    },
    retrying: (id, line) => {
      const conversation = String(id);
      if (line === undefined || line === "") stopWatching(conversation);
      else watchAnswer(conversation);
      tell({ conversation, text: line ?? "" }).catch((error) =>
        reportError("pc.fallback-accounts: the status is not shown", error, context),
      );
    },
    log: (message) => {
      try {
        reportError("pc.fallback-accounts: " + message, new Error(message), context);
      } catch {
        // A log line never stops a switch.
      }
    },
  };
}

export default defineFacet((host) => {
  host.serve(RetryLines, (_params, self) => {
    const lines = self.writable<readonly RetryLine[]>([]);
    return {
      lines: self.derive([lines], ([value]) => [...value]),
      tell: async (line) => {
        const others = lines.value.filter(({ conversation }) => conversation !== line.conversation);
        lines.set(line.text === "" ? others : [...others, line]);
        return null;
      },
    };
  });
  host.serve(
    Retrying,
    ({ conversation }, _principal, _admitted, self) => {
      const { lines } = self.get(RetryLines, {});
      return { text: () => self.derive([lines], ([value]) => value.find((line) => line.conversation === conversation)?.text ?? "") };
    },
    { admit: admitBySessionAccess(Retrying) },
  );
  contribute(host, fallbackAccountsPlugin.id("accounts"), (self) => {
    const harness = self.registry(SessionHarness);
    const settings = self.registry(SessionSettings);
    // The session's own objects (its agent thing, its workspace): where a model
    // switch is written so the chat follows it (see configure in roamHost).
    const runtime = self.registry(WorkerRuntime);
    const lines = self.get(RetryLines, {});
    const adapter = roamHost(harness, () => runtime.value.dir, self.registry(HeldThings), (line) => lines.tell(line, BACKGROUND_CONTEXT));
    self.contribute(HarnessPlugins, [createAccountsExtension(adapter)]);

    // A crash between a failed run's end and the continue leaves pi.live.runFailure
    // = model_error with no live run; recover() resumes that switch idempotently.
    const recoverKnown = async (open: any, known: any, context: any): Promise<void> => {
      if (open === undefined || open === null || open.closing) return;
      const ids = new Set<number>();
      try {
        const root = await open.durable.root(context);
        ids.add(Number(root.id));
      } catch {
        // A storage that cannot answer root has nothing to recover here.
      }
      if (known?.known === true) {
        ids.add(Number(known.main));
        for (const key of known.conversations.keys()) ids.add(Number(key));
      }
      const list = [...ids].filter((id) => Number.isFinite(id));
      await recover(adapter, list, known?.known === true);
    };
    self.on(harness, async ({ value }, context) => {
      if (value === undefined) return;
      await recoverKnown(value, settings.value, context);
    });
    self.on(settings, async ({ value }, context) => {
      if (harness.value === undefined) return;
      await recoverKnown(harness.value, value, context);
    });
  });
});
