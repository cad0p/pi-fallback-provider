/**
 * THE ONE SENTENCE A PERSON READS WHEN EVERY ACCOUNT OF A ROW IS OUT.
 *
 * It lived in the durable half (durable/index.ts) until 2026-12-28. The owner
 * chose "yes C" for point 37 of where-piercloud-differs: the pi CLI says the
 * same sentence as Pi Roam and bb, from shared code. Both halves load this
 * file; no copy of these words lives in either half.
 *
 * Framework-free: no pi and no Node imports.
 */

import { restingWords, type RestWhy } from "../classify.ts";
import { restEntry, type RestingUntil } from "../policy.ts";

/**
 * One account that rests, as the sentence says it: the account id, when our
 * pause ends, why it rests, the provider's own clock when it named one, and
 * whether the store actually recorded the reason (false for a rest an older
 * store wrote as a bare time: said as a reason nobody recorded, never guessed
 * as a limit).
 */
export type RestingCause = {
  readonly account: string;
  readonly until: number;
  readonly why: RestWhy;
  readonly reset?: number;
  readonly recorded: boolean;
};

/**
 * The accounts of `order` that rest at `now`, in the person's own order.
 * `from` is appended only when the order does not carry it: it is the account
 * whose failure ended this run, and a row whose order was edited (or whose
 * account is only in the file's list) must not lose the one account the person
 * is looking at.
 */
export function restingCauses(input: {
  readonly order: readonly string[];
  readonly resting: RestingUntil | undefined;
  readonly from?: string;
  readonly now: number;
}): RestingCause[] {
  const causes: RestingCause[] = [];
  const accounts = input.from === undefined ? [...input.order] : [...input.order, input.from];
  for (const account of accounts) {
    if (causes.some((entry) => entry.account === account)) continue;
    const entry = restEntry(input.resting, account);
    if (entry === undefined || entry.until <= input.now) continue;
    causes.push({
      account,
      until: entry.until,
      why: entry.why ?? "error",
      recorded: entry.why !== undefined,
      ...(entry.reset === undefined ? {} : { reset: entry.reset }),
    });
  }
  return causes;
}

/**
 * The sentence every surface says when every account of a row is resting:
 *
 *   "Every fake account is resting; stopped. fake is at its limit until
 *    17:00 UTC; fake-2 is out of credit. Add credit with the provider, or add
 *    another account."
 *
 * Without `base` the accounts are those of a list of models: "Every account in the model list is resting; stopped. …".
 * An account outside the list can be free, so the row isn't named then.
 *
 * `labelOf` maps an account id to the host's own name for it (the id when the
 * host has none); `now` is the host clock a reset is stated against; `spent`
 * says a person's model list was walked too and nothing in it could be taken.
 * THE ADVICE IS THE ACT THAT ENDS THE CAUSE, and only for the causes a person
 * can (a top-up, a sign-in): "add credit" over a signed-out account sends them
 * to a page that will not help.
 */
export function restingSentence(input: {
  readonly base?: string;
  readonly causes: readonly RestingCause[];
  readonly now: number;
  readonly labelOf?: (account: string) => string;
  readonly spent?: boolean;
}): string {
  const label = input.labelOf ?? ((account: string) => account);
  const said = input.causes
    .map((entry) =>
      entry.recorded
        ? `${label(entry.account)} ${restingWords(entry, input.now)}`
        : `${label(entry.account)} is resting, and this piercloud did not record why`,
    )
    .join("; ");
  const needsCredit = input.causes.some((entry) => entry.why === "credit");
  const needsSignIn = input.causes.some((entry) => entry.why === "signed-out");
  const advice = [
    needsCredit ? " Add credit with the provider, or add another account." : "",
    needsSignIn ? " Sign in again, or add another account." : "",
  ].join("");
  const spent = input.spent === true ? " Nothing in your model list could be taken either." : "";
  const every = input.base === undefined ? "Every account in the model list" : `Every ${input.base} account`;
  return `${every} is resting; stopped.${said === "" ? "" : ` ${said}.`}${advice}${spent}`;
}
