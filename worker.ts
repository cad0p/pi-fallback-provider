// The Pi Roam adapter of the fallback-accounts durable half: the same
// `durable/index.ts` a durable host loads reaches every Roam conversation
// through `HarnessPlugins`, with this adapter supplying the host contract.
//
// The accounts and their order/auto come from the root-owned
// /etc/pi/accounts.json (empty until the relay generator's follow-up writes it;
// until then no switch happens, never a wrong one). The conversation reads and
// mutations go through Durable: configure the next account's model, submit a
// continue with the deterministic request id, and write one passive chat line.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { BACKGROUND_CONTEXT, contribute, defineFacet, reportError } from "@earendil-works/p4/v1";
import { AgentDoc, ConversationBusy, LiveDoc } from "@earendil-works/p4/v1/worker";
import { HarnessPlugins, HeldThings, SessionHarness, SessionSettings } from "@earendil-works/p4/v1/worker/harness";
import createAccountsExtension, {
  recover,
  type AccountsHost,
  type ConversationHost,
  type ConversationIdLike,
  type ModelRefLike,
} from "./durable/index.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";
import { accountsFilePath, parseAccountsJson, parseModelScope } from "./shared/pi.ts";
import {
  PI_ID_SQL,
  PROVIDER_ROWS_SQL,
  modelApplied,
  modelChoiceOf,
  providerNaming,
  type ProviderNaming,
  type ProviderThing,
} from "./shared/providers.ts";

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

/** How long one read of the Pi's providers stands: a run end asks once for the
 * account that failed and once per candidate, and a person's settings change
 * needs no faster answer than the turn that follows it. */
const NAMING_MEMO_MS = 2_000;

/**
 * The Pi's own store, or undefined: <XDG_DATA_HOME|$HOME/.local/share>/pi/pis/<pi>/server/store.sqlite,
 * the pi named "default" first (that is every Pi made by the installer).
 */
function storeFile(): string | undefined {
  const data = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  const root = join(data, "pi", "pis");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  names.sort((a, b) => (a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b)));
  for (const name of names) {
    const file = join(root, name, "server", "store.sqlite");
    if (existsSync(file)) return file;
  }
  return undefined;
}

let namingMemo: { readonly at: number; readonly naming: ProviderNaming } | undefined;

/**
 * The Pi's model providers by both namings (see shared/providers.ts), read-only.
 * A store this cannot read is NO provider, never a wrong one: every translation
 * answers undefined, and the half then configures nothing and claims nothing.
 */
function providerNamingNow(): ProviderNaming {
  const now = Date.now();
  if (namingMemo !== undefined && now - namingMemo.at < NAMING_MEMO_MS) return namingMemo.naming;
  let naming = providerNaming(undefined, [], []);
  try {
    const file = storeFile();
    if (file !== undefined) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const root = db.prepare(PI_ID_SQL).get() as { readonly pi: string } | undefined;
        const accounts = readGroups().flatMap((group) => [...group.order, ...group.accounts.map((account) => account.id)]);
        naming = providerNaming(root?.pi, db.prepare(PROVIDER_ROWS_SQL).all() as ProviderThing[], accounts);
      } finally {
        db.close();
      }
    }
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

/** The thinking level the conversation has now, for the model choice a switch
 * writes (p4's ModelChoice carries one); "medium" when the agent doc is mute. */
async function thinkingOf(open: any, conversationId: number, context: any): Promise<string> {
  try {
    const agent = await open.durable.snapshot(AgentDoc, conversationId, context);
    const level = agent?.thinkingLevel;
    return typeof level === "string" ? level : "medium";
  } catch {
    return "medium";
  }
}

/** The host contract over Durable's harness; reads the current harness at each call. */
function roamHost(harness: { value: any }, heldThings?: { readonly value?: any }): AccountsHost {
  const context = BACKGROUND_CONTEXT;
  return {
    accounts: {
      groups: () => readGroups(),
      // WHICH ACCOUNT A CONVERSATION IS ON, in the document's language: the failed
      // message cannot say it on a Roam (its provider is the provider TYPE, see
      // shared/providers.ts), so the adapter — the only side that knows its own
      // namings — names the conversation's model provider.
      accountOf: (model: ModelRefLike) =>
        typeof model?.provider === "string" && model.provider !== "" ? providerNamingNow().nameOf(model.provider) : undefined,
      // WHAT TO CONFIGURE FOR ONE OF THE DOCUMENT'S ACCOUNTS: the SAME model id on
      // the model provider that account is (an account switch, never a model one).
      // An account with no kept provider here is undefined: nothing is configured.
      modelFor: (account: string, modelId: string) => {
        const provider = providerNamingNow().idOf(account);
        return provider === undefined ? undefined : { provider, modelId };
      },
    },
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
            const thinking = await thinkingOf(open, conversationId, context);
            await agent.setModel(
              { conversation: String(conversationId), model: modelChoiceOf(change.model.provider, change.model.modelId, thinking) },
              context,
            );
            // Durable takes the row's model on a later pass; the continue that follows must run on it (see modelApplied).
            await modelApplied(
              async () => (await open.durable.snapshot(AgentDoc, conversationId, context))?.model,
              change.model.provider,
              change.model.modelId,
            );
            return;
          }
          await conversation.configure({ model: change.model }, context);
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
    // The session's own objects (its agent thing, its workspace): where a model
    // switch is written so the chat follows it (see configure in roamHost).
    const adapter = roamHost(harness, self.registry(HeldThings));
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
