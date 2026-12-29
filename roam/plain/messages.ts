// What people read on the plugin's page. The sentences about an account (at its limit, out of credit) are the shared
// ones (classify.ts), the same as in the chat and in the pi CLI.
import { fallbackAccountsPlugin } from "./plugin.ts";

export const messages = fallbackAccountsPlugin.messages({
  en: {
    title: "Fallback accounts",
    tickRead: "Read",
    tickUse: "Use",
    tickEdit: "Edit",
    intro:
      "When an account can't answer, for example because its limit is reached, a chat goes on with the next account of the same provider that is switched on. Nothing is switched on until you do it.",
    onlyAccount: "Only the account changes. The chat keeps its model and stays on the new account. It stops when no account of that provider is left.",
    subscription: "Signed in with a subscription or an account",
    apiKey: "API key: the provider bills you for what a chat uses",
    signInAgain: "Its sign-in no longer works: sign in again",
    resting: (words: string) => `This account ${words}.`,
    triedAgain: (until: string) => `Tried again from ${until}.`,
    none: "You need two sign-ins of the same provider for this. Add the second one under Model providers.",
    notListed:
      "The sign-ins of a project aren't listed here, and a chat that uses one stays on it. Endpoints you added by their address aren't listed either.",
    actions: (name: string) => `Actions for ${name}`,
    moveUp: "Move up",
    moveDown: "Move down",
    useAgain: "Use it again now",
  },
});
