// The person's order of accounts and their rests, as rows: what the server keeps, the worker reads and the page shows.
// Framework-free, so the tests run without Pi Roam. What counts as used up, how long an account rests and which one is
// next are the shared rules' (classify.ts, policy.ts, durable/index.ts), never this file's.
import { clampedUntil, type RestWhy } from "../../classify.ts";
import type { AccountGroup } from "../../durable/index.ts";
import { clearResting, markResting, pruneResting, restEntry, type RestingStored } from "../../policy.ts";

/** One sign-in the person arranged: its place is its place in the list. One that isn't in the list is off. */
export type AccountRow = { readonly account: string; readonly on: boolean };

/** One sign-in that rests, and why. */
export type RestRow = { readonly account: string; readonly until: number; readonly why?: RestWhy; readonly reset?: number };

/** A sign-in of Pi Roam's own: its thing's id, its provider (pi's id of it) and the name people gave it. */
export type SignIn = { readonly thing: string; readonly providerType: string; readonly name: string };

/** `signIns` as the person ordered them, then those they never touched, the oldest first (the ids are in order of time). */
export function inOrder<S extends { readonly thing: string }>(signIns: readonly S[], rows: readonly AccountRow[]): S[] {
  const at = new Map(rows.map(({ account }, index) => [account, index]));
  const place = ({ thing }: S): number => at.get(thing) ?? rows.length;
  return [...signIns].sort((a, b) => place(a) - place(b) || (a.thing < b.thing ? -1 : a.thing > b.thing ? 1 : 0));
}

/**
 * What to call each sign-in, by its id: its name, and a number where two of one provider have the same. The number goes
 * by age, never by place: moving an account must not rename it.
 */
export function labelsOf(signIns: readonly SignIn[]): Map<string, string> {
  const same = new Map<string, SignIn[]>();
  for (const signIn of inOrder(signIns, [])) {
    const key = `${signIn.providerType}\n${signIn.name}`;
    same.set(key, [...(same.get(key) ?? []), signIn]);
  }
  const labels = new Map<string, string>();
  for (const group of same.values()) {
    group.forEach(({ thing, name }, index) => labels.set(thing, group.length === 1 ? name : `${name} (${index + 1})`));
  }
  return labels;
}

/**
 * The id the shared rules know a sign-in by. It has the form of the CLI's ids (`<provider>-<number>…`, accounts.ts), so
 * they read its provider from it; no built-in provider's id has a dash before a digit.
 */
export function accountIdOf({ thing, providerType }: Pick<SignIn, "thing" | "providerType">): string {
  return `${providerType}-0${thing.replaceAll("-", "")}`;
}

/** The accounts a chat may go on with, one group per provider: only those the person switched on, in their order. */
export function groupsOf(signIns: readonly (SignIn & { readonly ready: boolean })[], rows: readonly AccountRow[]): AccountGroup[] {
  const on = new Set(rows.filter((row) => row.on).map(({ account }) => account));
  const groups = new Map<string, { id: string; servable: boolean }[]>();
  for (const signIn of inOrder(signIns, rows)) {
    if (!on.has(signIn.thing)) continue;
    const accounts = groups.get(signIn.providerType) ?? [];
    accounts.push({ id: accountIdOf(signIn), servable: signIn.ready });
    groups.set(signIn.providerType, accounts);
  }
  return [...groups].map(([base, accounts]) => ({ base, order: accounts.map(({ id }) => id), auto: true, accounts }));
}

/**
 * `rows` with `account` switched on or off. `shown` is the provider's sign-ins as the person saw them: those without a
 * row get one, off, so a switch never moves an account on the page. Rows that are there keep their place and their switch.
 */
export function switched(rows: readonly AccountRow[], change: { readonly account: string; readonly on: boolean; readonly shown: readonly string[] }): AccountRow[] {
  const known = new Set(rows.map(({ account }) => account));
  const added = [...new Set([...change.shown, change.account])].filter((account) => !known.has(account));
  return [...rows, ...added.map((account) => ({ account, on: false }))].map((row) =>
    row.account === change.account ? { account: row.account, on: change.on } : row,
  );
}

/** `rows` with the sign-ins of one provider in the order `shown`, each as switched on or off as it was. */
export function arranged(rows: readonly AccountRow[], shown: readonly string[]): AccountRow[] {
  const order = [...new Set(shown)];
  const on = new Map(rows.map((row) => [row.account, row.on]));
  return [...rows.filter(({ account }) => !order.includes(account)), ...order.map((account) => ({ account, on: on.get(account) ?? false }))];
}

const asMap = (rests: readonly RestRow[]): Record<string, RestingStored> =>
  Object.fromEntries(rests.map(({ account, ...rest }) => [account, rest]));

function asRows(resting: Record<string, RestingStored>): RestRow[] {
  return Object.keys(resting).flatMap((account) => {
    const entry = restEntry(resting, account);
    return entry === undefined ? [] : [{ account, ...entry }];
  });
}

/** `rests` with one more, by the shared rules: the later of two times stays, none is longer than the longest allowed. */
export function rested(rests: readonly RestRow[], rest: RestRow, now: number): RestRow[] {
  const resting = asMap(rests);
  pruneResting(resting, now);
  const until = clampedUntil(rest.until, now);
  if (until !== undefined) markResting(resting, rest.account, until, now, rest.why, rest.reset);
  return asRows(resting);
}

/** `rests` without `account`'s. */
export function awake(rests: readonly RestRow[], account: string, now: number): RestRow[] {
  const resting = asMap(rests);
  pruneResting(resting, now);
  clearResting(resting, account);
  return asRows(resting);
}
