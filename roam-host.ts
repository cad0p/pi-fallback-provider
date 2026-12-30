// The Pi Roam adapter of the fallback-accounts durable half: the same
// `durable/index.ts` a durable host loads reaches every Roam conversation
// through `HarnessPlugins`, with this adapter supplying the host contract.
//
// Which accounts there are, their order and their rests come from the caller (AccountsSource): a piercloud's worker.ts
// reads the files its administrator wrote, roam/plain/worker.ts asks Pi Roam itself. The conversation reads and
// mutations go through Durable: configure the next account's model, submit a
// continue with the deterministic request id, and write one passive chat line.
import { BACKGROUND_CONTEXT, contribute, type FacetHost, type PiRoamPrincipal, reportError } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, AgentDoc, ConversationBusy, LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import createAccountsExtension, { recover, type AccountsHost, type ConversationHost, type ConversationIdLike } from "./durable/index.ts";
import { type RetryLine, RetryLines, Retrying } from "./contract.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";
import { hasAnswerPiece } from "./shared/answer.ts";
import { switchModel } from "./shared/providers.ts";

/** What the host contract doesn't get from Pi Roam's conversations: the accounts, their rests, the person's lists. */
export type AccountsSource = Pick<AccountsHost, "accounts" | "resting" | "usedUp" | "modelScope" | "requestMarks">;

/** The host contract over Durable's harness; reads the current harness at each call. */
function roamHost(harness: { value: any }, heldThings: { readonly value?: any }, tell: (line: RetryLine) => Promise<unknown>, source: AccountsSource): AccountsHost {
  const context = BACKGROUND_CONTEXT;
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
  return {
    ...source,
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

/**
 * The plugin's half in a session's worker, whoever knows the accounts: what a chat says while its model fails, the
 * switch, and the recovery after a crash. `sourceOf` is asked once, with the object the rest hangs on.
 */
export function accountsWorker(host: FacetHost<PiRoamPrincipal>, sourceOf: (self: any) => AccountsSource): void {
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
    const lines = self.get(RetryLines, {});
    // HeldThings: the session's own objects (its agent thing, its workspace), where a model
    // switch is written so the chat follows it (see configure in roamHost).
    const adapter = roamHost(harness, self.registry(HeldThings), (line) => lines.tell(line, BACKGROUND_CONTEXT), sourceOf(self));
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
}
