// The plugin on the page: its list in Settings, the status under a failing chat (../../web.tsx, the piercloud's too), and
// the line a switch leaves in the chat.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { KeyIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { composerPart, entryRenderer, type EntryRendererProps } from "@earendil-works/pi-roam/v1/web/transcript";
import type { Entry } from "@earendil-works/pi-durable";
import { RetryingPart } from "../../web.tsx";
import { localTimes } from "./clock.ts";
import { FallbackOrder } from "./contract.ts";
import styles from "./line.module.css";
import { messages } from "./messages.ts";
import { FALLBACK_READ, FallbackAccounts } from "./settings.tsx";

/** The lines durable/index.ts writes, by its own names. A test holds the two together. */
export const LINE_KINDS = [
  "fallback.account-switch",
  "fallback.model-switch",
  "fallback.accounts-resting",
  "fallback.accounts-exhausted",
  "fallback.provider-unreachable",
  "fallback.accounts-auto-off",
  "fallback.outside-list",
] as const;

type LineData = { readonly text: string };

/** The sentence as it was written, its times in the reader's own zone. The model never sees it. */
function Line({ entry }: EntryRendererProps<LineData>) {
  const text = typeof entry.data?.text === "string" ? entry.data.text : "";
  return text === "" ? null : <p className={styles.line}>{localTimes(text)}</p>;
}

export default defineFacet((_host, self) => {
  composerPart(self, { slot: "below", part: "retrying", component: RetryingPart });
  for (const kind of LINE_KINDS) entryRenderer(self, { kind } as unknown as Entry<LineData>, Line);
  thingPage(self, FallbackOrder, {
    title: messages.message("title"),
    icon: KeyIcon,
    views: [],
    configuration: true,
    settings: { component: FallbackAccounts, read: FALLBACK_READ },
  });
  self.contribute(Translations, messages.translations);
});
