// What a chat says while its model keeps failing: the CLI's footer line ("⚠ error — next: <model> if retries fail"),
// which a page reads from the session's worker. Pi Roam only; no other host loads this file.
import { arr, method, obj, Session, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { fallbackAccountsPlugin } from "./plugin.ts";

const RetryLine = obj({ conversation: str(), text: str() });
export type RetryLine = Static<typeof RetryLine>;

/** The worker's lines by conversation; one with none isn't in it. In memory only: a retry doesn't outlive the worker. */
export const RetryLines = fallbackAccountsPlugin.local("retry-lines", {
  version: 1,
  params: {},
  members: { lines: arr(RetryLine), tell: method(RetryLine) },
});

/** One conversation's line, empty while its model answers. For whoever may read the session. */
export const Retrying = fallbackAccountsPlugin.remote("retrying", {
  version: 1,
  params: { session: SessionId, conversation: ConversationKey },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  state: { text: str() },
  ticks: { read: { gives: ["text"] } },
});
