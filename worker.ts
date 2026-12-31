// The piercloud's half in a session's worker: roam-host.ts with the accounts of a piercloud.
//
// The accounts and their order/auto come from the root-owned
// /etc/pi/accounts.json (empty until the relay generator's follow-up writes it;
// until then no switch happens, never a wrong one). A Pi Roam from npm has no such file: roam/plain/worker.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { BACKGROUND_CONTEXT, defineFacet, reportError } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { parseMarks, type RequestMark } from "./billing.ts";
import type { ConversationIdLike, ModelRefLike, ModelScopeLike } from "./durable/index.ts";
import { createRestStore, restsDir, type RestStore } from "./rests.ts";
import { type AccountsSource, accountsWorker } from "./roam-host.ts";
import { accountsFilePath, parseAccountsJson, parseModelScope, readModelList, withOwn } from "./shared/pi.ts";
import { providerNaming, readProviderNaming, type ProviderNaming } from "./shared/providers.ts";
import { readUsedUp } from "./used-up.ts";

function readGroups(): ReturnType<typeof parseAccountsJson> {
  try {
    return parseAccountsJson(readFileSync(accountsFilePath(), "utf8"));
  } catch {
    return [];
  }
}

/** The person's own scoped models (the pi CLI's enabledModels, /scoped-models), resolved by whoever set this Pi up. They
 * are walked in the CLI's order, each entry once, so a chat here goes on where the same chat in the terminal would. Read
 * at each call, as the accounts are; one that can't be read throws, and the chat then goes nowhere. */
function readList(): ModelScopeLike | undefined {
  const list = readModelList();
  return list === undefined ? undefined : { ...list, auto: true, own: true, once: true };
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
/** The same for a person's chat that runs as an agent profile with a list. */
const CHAT_MODELS = Symbol.for("pi.chat-models");
type OwnModels = (conversation: string) => Promise<readonly string[] | undefined>;

/** The list one conversation goes on with: a helper's own (its file wrote it, so it is on), else its profile's, else the
 * person's scoped models, else the list the accounts document carries. A chat walks each entry once, a helper goes round. */
async function modelsOf(conversation: ConversationIdLike): Promise<ModelScopeLike | undefined> {
  const ask = (whose: symbol) => (globalThis as { [whose: symbol]: OwnModels | undefined })[whose]?.(String(conversation));
  const helper = await ask(HELPER_MODELS);
  if (helper !== undefined) return { order: helper, auto: true, own: true };
  const chat = await ask(CHAT_MODELS);
  return chat === undefined ? (readList() ?? readModels()) : { order: chat, auto: true, own: true, once: true };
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
    const accounts = readGroups().flatMap((group) => [...group.order, ...group.accounts.map((account) => account.id), ...(group.own ?? [])]);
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

/** A piercloud's accounts: its files, and the Pi's own store for which provider is which account. */
function piercloudSource(workerDir: () => string): AccountsSource {
  const context = BACKGROUND_CONTEXT;
  // THE RESTS EVERY CHAT OF THIS PI READS, in the CLI's own files (rests.ts): a
  // worker is one session, so a rest kept in its memory made every new chat ask
  // the spent account again. They lie in the Pi's own folder, beside the store.
  const agentDir = (): string => join(workerDir(), "..", "..");
  let opened: RestStore | undefined;
  const rests = (): RestStore => {
    if (opened === undefined) {
      opened = createRestStore(restsDir(agentDir()), (message) => {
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
    usedUp: (now) => readUsedUp(agentDir(), now),
    accounts: {
      labelOf: (account: string) => providerNamingNow(workerDir()).labelOf(account),
      groups: () => withOwn(readGroups(), (account) => providerNamingNow(workerDir()).idOf(account) !== undefined),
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
  };
}

export default defineFacet((host) => {
  accountsWorker(host, (self) => {
    const runtime = self.registry(WorkerRuntime);
    return piercloudSource(() => runtime.value.dir);
  });
});
