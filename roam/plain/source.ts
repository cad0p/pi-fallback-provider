// Where a Pi Roam without a piercloud has its accounts: its own model providers' sign-ins, in the order the person set on
// the plugin's page. Pi Roam is asked through what worker.ts gives (PlainHost); no key is asked for, here or there.
// Framework-free, so the tests run without Pi Roam.
import type { AccountsHost, ModelRefLike } from "../../durable/index.ts";
import type { RestingEntry, RestingStored } from "../../policy.ts";
import { accountIdOf, type AccountRow, groupsOf, labelsOf, type RestRow, type SignIn } from "./order.ts";

/** One sign-in the session's agents may use. */
export type HeldSignIn = {
  readonly thing: string;
  /** Its provider; undefined for one this plugin leaves alone (an endpoint added by its address, another plugin's). */
  readonly provider: { readonly providerType: string; readonly name: string } | undefined;
  /** Whether it stands where the plugin's page lists sign-ins, not in one project. */
  readonly listed: boolean;
  /** Whether its sign-in still works, as far as Pi Roam knows. */
  readonly ready: boolean;
};

/** One provider's row of Pi Roam's list of models. */
export type ModelRows = { readonly provider: string; readonly name: string; readonly models: readonly { readonly model: string }[] };

export type PlainHost = {
  /** Settles once Pi Roam said which sign-ins and which order there are. */
  readonly given: Promise<unknown>;
  signIns(): readonly HeldSignIn[];
  rows(): readonly AccountRow[];
  rests(): readonly RestRow[];
  models(): Promise<readonly ModelRows[]>;
  rest(rest: RestRow): Promise<unknown>;
  wake(account: string): Promise<unknown>;
  log(message: string, error: unknown): void;
};

/** How long the first question waits for {@link PlainHost.given}: a crashed run's recovery asks at the session's start. */
const GIVEN_MS = 10_000;

/** How long one answer of the list of models stands: a run's end asks once per account. */
const MODELS_MS = 2_000;

/** How long a rest this session wrote counts before the server's own list has to show it. */
const WRITTEN_MS = 5_000;

export function plainSource(host: PlainHost, now: () => number = Date.now): Pick<AccountsHost, "accounts" | "resting"> {
  let started: Promise<unknown> | undefined;
  const start = (): Promise<unknown> => {
    if (started === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, GIVEN_MS);
      });
      started = Promise.race([host.given, late]).finally(() => clearTimeout(timer));
    }
    return started;
  };

  let names: ReadonlyMap<string, string> = new Map();
  let asked: { readonly at: number; readonly rows: Promise<readonly ModelRows[]> } | undefined;
  const models = (): Promise<readonly ModelRows[]> => {
    if (asked === undefined || now() - asked.at >= MODELS_MS) {
      const rows = host.models().then((found) => {
        names = new Map(found.map(({ provider, name }) => [provider, name]));
        return found;
      });
      const mine = { at: now(), rows };
      asked = mine;
      // A failed answer isn't kept: the next question asks again.
      rows.catch(() => {
        if (asked === mine) asked = undefined;
      });
    }
    return asked.rows;
  };

  const known = (): (SignIn & { readonly ready: boolean })[] =>
    host.signIns().flatMap(({ thing, provider, listed, ready }) =>
      provider === undefined || !listed ? [] : [{ thing, providerType: provider.providerType, name: names.get(thing) || provider.name, ready }],
    );
  const byAccount = (account: string) => known().find((signIn) => accountIdOf(signIn) === account);
  const labelOf = (account: string): string | undefined => {
    const signIn = byAccount(account);
    return signIn === undefined ? undefined : labelsOf(known()).get(signIn.thing);
  };

  // What this session wrote and the server's list may not show yet: undefined is a rest it ended.
  const written = new Map<string, { readonly at: number; readonly entry: RestingEntry | undefined }>();

  return {
    accounts: {
      groups: async () => {
        await start();
        // The names are for the sentences; without them a sign-in is called by its provider.
        await models().catch((error: unknown) => host.log("the sign-ins' names are unreadable", error));
        return groupsOf(known(), host.rows());
      },
      // NEVER UNDEFINED: without an answer the rules take the message's own provider, which is the name of a group, and
      // would move a chat this plugin has to leave alone.
      accountOf: async ({ provider }: ModelRefLike) => {
        await start();
        const signIn = known().find(({ thing }) => thing === provider);
        return signIn === undefined ? `elsewhere/${provider}` : accountIdOf(signIn);
      },
      modelFor: async (account, modelId) => {
        const thing = byAccount(account)?.thing;
        const row = (await models()).find(({ provider }) => provider === thing);
        return thing !== undefined && row?.models.some(({ model }) => model === modelId) ? { provider: thing, modelId } : undefined;
      },
      labelOf,
      statusOf: (account, modelId) => `${labelOf(account) ?? account}/${modelId}`,
    },
    resting: {
      load: () => {
        const things = new Map(known().map((signIn) => [signIn.thing, accountIdOf(signIn)]));
        const resting: Record<string, RestingStored> = {};
        for (const { account, ...entry } of host.rests()) {
          const id = things.get(account);
          if (id !== undefined) resting[id] = entry;
        }
        for (const [account, { at, entry }] of written) {
          if (now() - at >= WRITTEN_MS) written.delete(account);
          else if (entry === undefined) delete resting[account];
          else resting[account] ??= entry;
        }
        return resting;
      },
      // Not called while mark and clear are here: another chat's rest would be lost.
      save: () => {},
      mark: async (account, entry) => {
        const thing = byAccount(account)?.thing;
        if (thing === undefined) return;
        written.set(account, { at: now(), entry });
        await host.rest({ account: thing, ...entry });
      },
      clear: async (account) => {
        const thing = byAccount(account)?.thing;
        if (thing === undefined) return;
        written.set(account, { at: now(), entry: undefined });
        await host.wake(thing);
      },
    },
  };
}
