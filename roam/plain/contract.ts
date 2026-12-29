// The accounts a chat may go on with, their order and their rests: one list for the whole Pi Roam, which its people see
// and change in Settings, and which every session's worker reads. It holds the sign-ins' ids, never a key.
import { arr, bool, editor, EpochMs, type IdOf, method, obj, oneOf, opt, str, viewer } from "@earendil-works/pi-roam/v1";
import { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { fallbackAccountsPlugin } from "./plugin.ts";

/** Why an account rests (classify.ts, RestWhy). */
const Why = oneOf("limit", "credit", "signed-out", "refused", "error");

/** One sign-in the person arranged, in their order; one without a row is off. */
export const Account = obj({ account: ProviderId, on: bool() });

/** One sign-in that rests: until when this plugin leaves it alone, why, and when the provider said it is back. */
export const Rest = obj({ account: ProviderId, until: EpochMs, why: opt(Why), reset: opt(EpochMs) });

const Shown = arr(ProviderId, { max: 500 });

/** The list: one, made when the plugin is installed. Nothing is on until a person switches it on. */
export const FallbackOrder = fallbackAccountsPlugin.thing("order", {
  version: 1,
  state: { accounts: arr(Account), rests: arr(Rest) },
  // Each changes one thing in the store's commit, so the changes of two people, or of two chats, both hold.
  methods: {
    switchAccount: method(obj({ account: ProviderId, on: bool(), shown: Shown })),
    arrange: method(obj({ shown: Shown })),
    useAgain: method(obj({ account: ProviderId })),
    rest: method(Rest),
    wake: method(obj({ account: ProviderId })),
  },
  ticks: {
    read: { label: messages.message("tickRead"), gives: ["accounts", "rests"], atLeast: viewer },
    // A session's worker writes down which account is used up. It can't switch one on.
    use: { label: messages.message("tickUse"), for: "agents", gives: ["read", "rest", "wake"], atLeast: viewer },
    edit: { label: messages.message("tickEdit"), for: "people", gives: ["read", "switchAccount", "arrange", "useAgain"], atLeast: editor },
  },
  seed: { name: "Fallback accounts", input: {} },
});

export type FallbackOrderId = IdOf<typeof FallbackOrder>;
export const FallbackOrderId = str<FallbackOrderId>();
