// The plugin's Settings: each provider with two sign-ins or more, its accounts in the order a chat takes them, a switch
// on each. What a rest says is the shared sentence (classify.ts).
import { Stack } from "@earendil-works/elanor-react";
import { idOf, PI_WORKSPACE } from "@earendil-works/pi-roam/v1";
import { builtInKindOf, ModelProvider, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import {
  ActionRow,
  ArrowDownwardIcon,
  ArrowUpwardIcon,
  ErrorLine,
  KeyIcon,
  NotAvailable,
  RefreshIcon,
  RowHeading,
  RowList,
  RowNote,
  RowSheet,
  SwitchRow,
  type ThingSettingsProps,
  useAction,
  useMessages,
  useNames,
  useThing,
  useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { type Rest, restingWords } from "../../classify.ts";
import { localTimes } from "./clock.ts";
import type { FallbackOrder } from "./contract.ts";
import { messages } from "./messages.ts";
import { inOrder, labelsOf, type RestRow } from "./order.ts";
import { providerOf } from "./providers.ts";

/** Whether what a resting account says names the time it is tried again: the provider's own, unless that is too far off. */
const saysWhen = (rest: Rest, now: number): boolean =>
  rest.reset === rest.until && restingWords(rest, now) !== restingWords({ until: rest.until, why: rest.why }, now);

export const FALLBACK_READ = ["accounts", "rests"] as const;

type Props = ThingSettingsProps<typeof FallbackOrder, typeof FALLBACK_READ>;

export function FallbackAccounts({ held, readOnly }: Props) {
  const { accounts, rests } = held.data;
  const edit = readOnly ? undefined : held.can.edit;
  const action = useAction(held);
  const names = useNames();
  const { t } = useMessages(messages);
  const things = useThings(PI_WORKSPACE, { kind: ModelProvider, from: "here" });
  if (things.kind === "loading") return null;
  if (things.kind === "unavailable") return <NotAvailable />;
  if (things.kind === "failed") return <ErrorLine text={things.error} />;

  const signIns = things.rows.flatMap((row) => {
    const provider = providerOf(row.kind);
    if (provider === undefined) return [];
    return [{ thing: row.thing as string, providerType: provider.providerType, provider: provider.name, name: names.thing(row.kind, row.name || undefined), row }];
  });
  const labels = labelsOf(signIns);
  const groups = new Map<string, typeof signIns>();
  for (const signIn of inOrder(signIns, accounts)) groups.set(signIn.providerType, [...(groups.get(signIn.providerType) ?? []), signIn]);
  const several = [...groups.values()].filter((group) => group.length > 1).sort(([a], [b]) => a!.provider.localeCompare(b!.provider));

  return (
    <Stack aria-busy={action.pending} data-pc-fallback-accounts="" gap="small">
      <RowNote>{t("intro")}</RowNote>
      <RowNote>{t("onlyAccount")}</RowNote>
      {several.length === 0 ? <RowNote>{t("none")}</RowNote> : null}
      {several.map((group) => {
        const shown = group.map(({ thing }) => thing as ProviderId);
        return (
          <div key={group[0]!.providerType}>
            <RowHeading>{group[0]!.provider}</RowHeading>
            <RowList>
              {group.map(({ thing, providerType, row }, at) => {
                const account = thing as ProviderId;
                const to = (place: number) => {
                  const next = shown.filter((other) => other !== account);
                  next.splice(place, 0, account);
                  return next;
                };
                return (
                  <SignInRow
                    key={thing}
                    id={idOf(builtInKindOf(providerType)!, row)}
                    label={labels.get(thing) ?? row.name}
                    on={accounts.some((entry) => entry.account === thing && entry.on)}
                    pending={action.pending}
                    providerType={providerType}
                    rest={rests.find((entry) => entry.account === thing)}
                    acts={
                      edit === undefined
                        ? undefined
                        : {
                            onSwitch: (on) => void action.run((ctx) => edit.switchAccount({ account, on, shown }, ctx)),
                            onUp: at === 0 ? undefined : () => void action.run((ctx) => edit.arrange({ shown: to(at - 1) }, ctx)),
                            onDown: at === group.length - 1 ? undefined : () => void action.run((ctx) => edit.arrange({ shown: to(at + 1) }, ctx)),
                            onUseAgain: () => void action.run((ctx) => edit.useAgain({ account }, ctx)),
                          }
                    }
                  />
                );
              })}
            </RowList>
          </div>
        );
      })}
      <ErrorLine text={action.error} />
      <RowNote>{t("notListed")}</RowNote>
    </Stack>
  );
}

type Kind = NonNullable<ReturnType<typeof builtInKindOf>>;

type SignInRowProps = {
  readonly id: Parameters<typeof useThing<Kind>>[2];
  readonly providerType: string;
  readonly label: string;
  readonly on: boolean;
  readonly pending: boolean;
  readonly rest: RestRow | undefined;
  /** What the person may do; undefined for one who may only read. */
  readonly acts:
    | { onSwitch(on: boolean): void; readonly onUp: (() => void) | undefined; readonly onDown: (() => void) | undefined; onUseAgain(): void }
    | undefined;
};

const INFO = ["info"] as const;

/** One sign-in: how it signs in, whether it rests, its switch, and behind the dots its place in the order. */
function SignInRow({ id, providerType, label, on, pending, rest, acts }: SignInRowProps) {
  const { t } = useMessages(messages);
  const hold = useThing(builtInKindOf(providerType)!, PI_WORKSPACE, id, INFO);
  const info = hold.kind === "ready" ? hold.held.data.info : undefined;
  const [open, setOpen] = useState(false);
  const now = Date.now();
  const resting: Rest | undefined = rest !== undefined && rest.until > now ? { ...rest, why: rest.why ?? "error" } : undefined;
  const description = [
    info === undefined ? undefined : t(info.method === "oauth" ? "subscription" : "apiKey"),
    info?.status === "signInAgain" ? t("signInAgain") : undefined,
    resting === undefined ? undefined : t("resting", localTimes(restingWords(resting, now), now)),
    resting === undefined || saysWhen(resting, now)
      ? undefined
      : t("triedAgain", new Date(resting.until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })),
  ].filter((line) => line !== undefined);
  const lines = description.map((line) => <div key={line}>{line}</div>);
  const act = (run: () => void, close: () => void) => () => {
    run();
    close();
  };
  return (
    <>
      <SwitchRow
        checked={on}
        data={{ "data-pc-fallback-account": id }}
        description={lines}
        disabled={pending}
        label={label}
        {...(acts === undefined ? {} : { onChange: acts.onSwitch, more: { label: t("actions", label), onChoose: () => setOpen(true) } })}
      />
      {open && acts !== undefined ? (
        <RowSheet Icon={KeyIcon} line={lines} onClose={() => setOpen(false)} title={label}>
          {({ close }) => (
            <RowList>
              {acts.onUp === undefined ? null : <ActionRow Icon={ArrowUpwardIcon} label={t("moveUp")} onChoose={act(acts.onUp, close)} plain />}
              {acts.onDown === undefined ? null : <ActionRow Icon={ArrowDownwardIcon} label={t("moveDown")} onChoose={act(acts.onDown, close)} plain />}
              {resting === undefined ? null : <ActionRow Icon={RefreshIcon} label={t("useAgain")} onChoose={act(acts.onUseAgain, close)} plain />}
            </RowList>
          )}
        </RowSheet>
      ) : null}
    </>
  );
}
