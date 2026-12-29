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
  /** Settles once the list of models is whole: a crashed run's recovery asks before it is. */
  readonly offered: Promise<unknown>;
  models(): Promise<readonly ModelRows[]>;
  rest(rest: RestRow): Promise<unknown>;
  wake(account: string): Promise<unknown>;
  log(message: string, error: unknown): void;
};

/** How long the first question waits for {@link PlainHost.given}, and the first about models for `offered`. */
const GIVEN_MS = 10_000;

/** How long one answer of the list of models stands: a run's end asks once per account. */
const MODELS_MS = 2_000;

/** How long a rest this session wrote counts before the server's own list has to show it. */
const WRITTEN_MS = 5_000;

/** How long a rest the server didn't confirm counts here: it may have it all the same, and a person may end it there. */
const REFUSED_MS = 5 * 60_000;

export function plainSource(host: PlainHost, now: () => number = Date.now): Pick<AccountsHost, "accounts" | "resting"> {
  /** Waits for `thing` once, and no longer than GIVEN_MS. */
  const waitFor = (thing: Promise<unknown>) => {
    let waited: Promise<unknown> | undefined;
    return (): Promise<unknown> => {
      if (waited === undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise((resolve) => {
          timer = setTimeout(resolve, GIVEN_MS);
        });
        waited = Promise.race([thing, late]).finally(() => clearTimeout(timer));
      }
      return waited;
    };
  };
  const start = waitFor(host.given);
  const offered = waitFor(host.offered);

  let names: ReadonlyMap<string, string> = new Map();
  let asked: { readonly at: number; readonly rows: Promise<readonly ModelRows[]> } | undefined;
  const models = (): Promise<readonly ModelRows[]> => {
    if (asked === undefined || now() - asked.at >= MODELS_MS) {
      const rows = offered().then(() => host.models()).then((found) => {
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

  // What this session wrote and the server's list may not show yet. `entry` undefined is a rest it ended, the one until
  // `ended`: a later one is another chat's. `refused`: the server didn't confirm the rest.
  type Written = { readonly at: number; readonly entry: RestingEntry | undefined; readonly ended: number; refused: boolean };
  const written = new Map<string, Written>();
  const untilOf = (stored: RestingStored | undefined): number => (typeof stored === "number" ? stored : (stored?.until ?? 0));

  return {
    accounts: {
      groups: async () => {
        await start();
        // Nothing is on: nothing to wait for either.
        if (groupsOf(known(), host.rows()).length === 0) return [];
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
      providerLabelOf: (base) => host.signIns().find(({ provider }) => provider?.providerType === base)?.provider?.name,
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
        for (const [account, { at, entry, ended, refused }] of written) {
          if (now() >= at + (refused ? REFUSED_MS : WRITTEN_MS)) written.delete(account);
          else if (entry !== undefined) {
            if (untilOf(entry) > untilOf(resting[account])) resting[account] = entry;
          } else if (untilOf(resting[account]) <= ended) delete resting[account];
        }
        return resting;
      },
      // Not called while mark and clear are here: another chat's rest would be lost.
      save: () => {},
      mark: async (account, entry) => {
        const thing = byAccount(account)?.thing;
        if (thing === undefined) return;
        const mine: Written = { at: now(), entry, ended: 0, refused: false };
        written.set(account, mine);
        try {
          await host.rest({ account: thing, ...entry });
        } catch (error) {
          mine.refused = true;
          throw error;
        }
      },
      clear: async (account) => {
        const thing = byAccount(account)?.thing;
        if (thing === undefined) return;
        const ended = host.rests().find((rest) => rest.account === thing)?.until ?? 0;
        written.set(account, { at: now(), entry: undefined, ended: Math.max(ended, untilOf(written.get(account)?.entry)), refused: false });
        await host.wake(thing);
      },
    },
  };
}
