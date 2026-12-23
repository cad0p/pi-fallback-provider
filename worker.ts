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

import { BACKGROUND_CONTEXT, contribute, defineFacet, reportError } from "@earendil-works/p4/v1";
import { AgentDoc, ConversationBusy, LiveDoc } from "@earendil-works/p4/v1/worker";
import { HarnessPlugins, SessionHarness, SessionSettings } from "@earendil-works/p4/v1/worker/harness";
import createAccountsExtension, {
  recover,
  type AccountsHost,
  type ConversationHost,
  type ConversationIdLike,
} from "./durable/index.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";
import { accountsFilePath, parseAccountsJson, parseModelScope } from "./shared/pi.ts";

function readGroups(): ReturnType<typeof parseAccountsJson> {
  try {
    return parseAccountsJson(readFileSync(accountsFilePath(), "utf8"));
  } catch {
    return [];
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

/** The host contract over Durable's harness; reads the current harness at each call. */
function roamHost(harness: { value: any }): AccountsHost {
  const context = BACKGROUND_CONTEXT;
  return {
    accounts: { groups: () => readGroups() },
    modelScope: () => readModels(),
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
          return live === undefined ? undefined : { run: live.run, runFailure: live.runFailure };
        },
        model: async () => {
          const agent = await open.durable.snapshot(AgentDoc, conversation.id, context);
          return agent?.model;
        },
        configure: (change) => conversation.configure({ model: change.model }, context),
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
  contribute(host, fallbackAccountsPlugin.id("accounts"), (self) => {
    const harness = self.registry(SessionHarness);
    const settings = self.registry(SessionSettings);
    const adapter = roamHost(harness);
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
      if (list.length > 0) await recover(adapter, list);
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
