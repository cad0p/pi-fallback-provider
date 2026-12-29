// The list on the server: one row of the plugin's own table, and each change in one commit. The rules are order.ts's.
import {
  arr,
  bool,
  type Ctx,
  defineFacet,
  eq,
  json,
  method,
  obj,
  type PiRoamPrincipal,
  queries,
  query,
  type Static,
} from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { Account, FallbackOrder, FallbackOrderId, Rest } from "./contract.ts";
import { arranged, awake, rested, switched } from "./order.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";

const Accounts = arr(Account);
const Rests = arr(Rest);
type Kept = { readonly accounts: Static<typeof Accounts>; readonly rests: Static<typeof Rests> };

const Rows = fallbackAccountsPlugin.table("order", {
  version: 1,
  columns: { order: FallbackOrderId, accounts: json(Accounts, { version: 1 }), rests: json(Rests, { version: 1 }) },
  key: ["order"],
});

/** The list's row and its writes, for this plugin's server code only: it checks no caller. */
const OrderStore = fallbackAccountsPlugin.local("order-store", {
  version: 1,
  params: {},
  members: {
    rows: queries(obj({ accounts: Accounts, rests: Rests }), { of: obj({ order: FallbackOrderId }) }),
    switchAccount: method(obj({ order: FallbackOrderId, account: ProviderId, on: bool(), shown: arr(ProviderId) })),
    arrange: method(obj({ order: FallbackOrderId, shown: arr(ProviderId) })),
    rest: method(obj({ order: FallbackOrderId, rest: Rest })),
    wake: method(obj({ order: FallbackOrderId, account: ProviderId })),
    remove: method(obj({ order: FallbackOrderId })),
  },
});

const NONE: Kept = { accounts: [], rests: [] };

export default defineFacet((host) => {
  host.serve(OrderStore, (_params, self) => {
    const rows = self.table(Rows);
    /** Changes the row as it is in the commit, so of two changes at once neither undoes the other. */
    const change = (order: FallbackOrderId, next: (kept: Kept) => Partial<Kept>, ctx: Ctx<PiRoamPrincipal>) =>
      self.tx(async (tx) => {
        const row = await tx.get(rows, { order });
        const kept: Kept = row === undefined ? NONE : { accounts: row.accounts, rests: row.rests };
        tx.put(rows, { order, ...kept, ...next(kept) });
        return null;
      }, ctx);
    return {
      rows: self.queries(
        rows,
        { map: ({ accounts, rests }) => ({ accounts, rests }), reads: ["accounts", "rests"] },
        { of: ({ order }: { order: FallbackOrderId }) => query(Rows).where((row) => eq(row.order, order)) },
      ),
      switchAccount: ({ order, ...flip }, ctx) =>
        change(order, ({ accounts }) => ({ accounts: switched(accounts, flip) as Kept["accounts"] }), ctx),
      arrange: ({ order, shown }, ctx) => change(order, ({ accounts }) => ({ accounts: arranged(accounts, shown) as Kept["accounts"] }), ctx),
      rest: ({ order, rest }, ctx) => change(order, ({ rests }) => ({ rests: rested(rests, rest, Date.now()) as Kept["rests"] }), ctx),
      wake: ({ order, account }, ctx) => change(order, ({ rests }) => ({ rests: awake(rests, account, Date.now()) as Kept["rests"] }), ctx),
      remove: ({ order }, ctx) =>
        self.tx(async (tx) => {
          tx.delete(rows, { order });
          return null;
        }, ctx),
    };
  });
  thingServer(host, FallbackOrder, {
    implement: ({ thing: order, self }) => {
      const store = self.get(OrderStore, {});
      const kept = () => self.liveQuery(store.rows.of, { order }, { first: 1 });
      return {
        accounts: () => self.derive([kept()], ([{ rows }]) => rows[0]?.accounts ?? NONE.accounts),
        rests: () => self.derive([kept()], ([{ rows }]) => rows[0]?.rests ?? NONE.rests),
        switchAccount: (change, ctx) => store.switchAccount({ order, ...change }, ctx),
        arrange: ({ shown }, ctx) => store.arrange({ order, shown }, ctx),
        useAgain: ({ account }, ctx) => store.wake({ order, account }, ctx),
        rest: (rest, ctx) => store.rest({ order, rest }, ctx),
        wake: ({ account }, ctx) => store.wake({ order, account }, ctx),
      };
    },
    deleted: async (order, ctx) => {
      await (await ctx.get(OrderStore, {})).remove({ order }, ctx);
    },
  });
});
