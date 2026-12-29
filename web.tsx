// The line under the message box while a chat's model keeps failing, as in the CLI's footer: which model is next.
import { defineFacet, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { useHeld } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { Retrying } from "./contract.ts";
import styles from "./retrying.module.css";

const TEXT = ["text"] as const;

export function RetryingPart({ where: { session, conversation } }: ComposerButtonProps) {
  if (session === undefined || conversation === undefined) return null;
  return <Line conversation={conversation} session={session} />;
}

function Line(props: { readonly session: SessionId; readonly conversation: ConversationKey }) {
  const hold = useHeld(Retrying, props, TEXT);
  const text = hold.kind === "ready" ? hold.held.data.text : "";
  return text === "" ? null : (
    <p className={styles.line} data-pc-retrying="" role="status">
      {text}
    </p>
  );
}

export default defineFacet((_host, self) => {
  composerPart(self, { slot: "below", part: "retrying", component: RetryingPart });
});
