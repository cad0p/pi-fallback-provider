// THE MODEL PROVIDERS OF A PI ROAM, in both namings.
//
// A kept models.json entry becomes a model provider THING, and every model
// reference in the harness names the thing's id (a UUIDv5). The account document
// (/etc/pi/accounts.json) names accounts the way the relay does ("anthropic-2"),
// and the composed pi-ai model names neither: its provider is the provider TYPE
// ("compatible", "mistral"). So the Roam adapter is the one side that can put the
// thing and the account together.
//
// BY THE ID, NEVER BY THE NAME. The thing's name is what a person reads in the
// picker: a built-in provider's label ("Mistral") or whatever the file calls the
// entry. The id says exactly which entry made it: Pi derives it from its own id,
// the provider's kind and the entry's key in the file (p4 src/things/keyed-make.ts,
// `derivedId`; checked against a real sandbox's store on build 202612210324), and
// a slice's file keys an account's entry by the account id, or by `pc-relay-<id>`
// when it is no built-in provider's. Matching by name worked only in the sandbox,
// whose hand-written file spells the two alike.
//
// WHY THE STORE AND NOT A PLATFORM CALL: this build's plugin format carries one
// durable (worker) half and no server facet, and the only list of providers a
// worker may hold (SessionModels.list) is keyed by a workspace id a worker
// cannot see. The reads below are a few SELECTs, read-only, of columns the Pi keeps
// for its own settings page. If a build ever hands a worker the provider rows,
// this file is what it replaces.
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { MISTRAL_PLAN_ROW } from "../billing.ts";

/** One kept model provider, as the Pi's things table holds it; `name` is what a person reads in the picker and under the composer. */
export type ProviderThing = { readonly thing: string; readonly kind: string; readonly name?: string };

/** The kept model providers the models.json entries made, each with the place it is in, archived ones left out
 * (an entry removed while its thing still stands). */
export const PROVIDER_ROWS_SQL =
  "select thing, kind, name, (select workspace from \"pi.things.store:pi.things.places\" p where p.thing = t.thing) as place " +
  "from \"pi.things.store:pi.things.things\" t where keptFile = 'models.json' and kind like 'pi.providers.%' and archivedAt = 0";

/** A place's path: its own id and those above it, each followed by a slash. */
const PATH_SQL = "select pathText from \"pi.things.store:pi.things.workspaces\" where workspace = ?";

/** What a shared chat's place says of the project it was made from (piercloud's patch 0181 of Pi Roam). */
const MADE_FROM = "thing/project:";
const MADE_FROM_SQL = "select itemKey from \"pi.things.store:pi.things.switches\" where workspace = ? and shown = 1 and itemKey like 'thing/project:%'";

/** The Pi's own id: its root workspace's, the namespace of every kept thing's id. */
export const PI_ID_SQL = "select workspace as pi from \"pi.things.store:pi.things.workspaces\" where kind = 'pi.things.pi'";

/**
 * The Pi's own store, from a session worker's private directory (`WorkerRuntime.dir`,
 * `<pi>/workers/<session>`).
 *
 * FROM THE WORKER, NEVER FROM THE HOME: a Pi may serve any folder (`server --dir`),
 * and a slice's serves /var/lib/pc-roam/pi-4. Looking under ~/.local/share/pi/pis
 * found a store only for a Pi started without --dir, so on a slice no account was
 * ever named and no switch was ever made (seen in a sandbox on the released build,
 * 2026-12-23: "the chat moved since this run failed" on a chat nobody had touched).
 */
export function piStoreFile(workerDir: string): string {
  return join(workerDir, "..", "..", "server", "store.sqlite");
}

/** What a slice's file puts before the id of a row that is no built-in provider's. */
const RELAY_PREFIX = "pc-relay-";

/**
 * A model choice as p4's `setModel` takes it (`ModelChoice`): the model provider's
 * id, the model id there, and the thinking level the conversation has now.
 */
export type ModelChoice = { readonly provider: string; readonly model: string; readonly thinking: string };

/** The choice a switch writes for `account`'s provider on `modelId`. */
export function modelChoiceOf(provider: string, modelId: string, thinking: string | undefined): ModelChoice {
  return { provider, model: modelId, thinking: thinking === undefined || thinking === "" ? "medium" : thinking };
}

/** What the Roam adapter translates between (see the file's head). */
export type ProviderNaming = {
  /** The thing's id for one account of the document. */
  idOf(account: string): string | undefined;
  /** The account one thing id is. */
  nameOf(thing: string): string | undefined;
  /** What the Pi calls an account to a person ("Anthropic 4"); undefined for a name two accounts share. */
  labelOf(account: string): string | undefined;
};

/** The id of the thing of `kind` kept under `key` in the Pi `pi`: RFC 9562's UUIDv5, as p4 derives it. */
export function keptThingId(pi: string, kind: string, key: string): string {
  const hash = createHash("sha1")
    .update(Buffer.from(pi.replaceAll("-", ""), "hex"))
    .update(`${kind}\n${key}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/**
 * The two directions, for the Pi `pi` that keeps `rows` and the `accounts` the
 * document lists. A row's own kind and the plan row are looked for too, so a row
 * the document does not list still has its name. A thing none of them made is no
 * account here, and an account with no thing is no provider of this Pi: both are
 * undefined, never a guess.
 */
export function providerNaming(pi: string | undefined, rows: readonly ProviderThing[], accounts: readonly string[]): ProviderNaming {
  const byAccount = new Map<string, string>();
  const byThing = new Map<string, string>();
  const labels = new Map<string, string>();
  for (const { thing, kind, name } of pi === undefined ? [] : rows) {
    for (const account of [...accounts, MISTRAL_PLAN_ROW, kind.slice("pi.providers.".length)]) {
      if (keptThingId(pi!, kind, account) !== thing && keptThingId(pi!, kind, RELAY_PREFIX + account) !== thing) continue;
      byThing.set(thing, account);
      if (!byAccount.has(account)) byAccount.set(account, thing);
      if (name !== undefined && name.trim() !== "" && !labels.has(account)) labels.set(account, name.trim());
      break;
    }
  }
  return {
    idOf: (account) => byAccount.get(account),
    nameOf: (thing) => byThing.get(thing),
    labelOf: (account) => {
      const label = labels.get(account);
      return [...labels.values()].filter((each) => each === label).length === 1 ? label : undefined;
    },
  };
}

/**
 * The places whose things one session can use: those above it, and for a shared chat the project it was made from, whose
 * accounts it has too. A provider kept in another project is not the session's: Pi Roam refuses it, and the turn is lost.
 */
function placesOf(db: DatabaseSync, session: string): Set<string> {
  const path = (place: string): string[] =>
    ((db.prepare(PATH_SQL).get(place) as { readonly pathText: string } | undefined)?.pathText ?? "").split("/").filter((id) => id !== "");
  const above = path(session);
  const from = above.flatMap((place) => (db.prepare(MADE_FROM_SQL).all(place) as { readonly itemKey: string }[]).map((row) => row.itemKey.slice(MADE_FROM.length)));
  return new Set([...above, ...from.flatMap(path)]);
}

/**
 * The naming of the Pi whose session worker runs in `workerDir`, with the providers
 * that session can use, read from its store, read-only. Throws when the store cannot be read: the caller reports it and
 * then names nothing.
 */
export function readProviderNaming(workerDir: string, accounts: readonly string[]): ProviderNaming {
  const db = new DatabaseSync(piStoreFile(workerDir), { readOnly: true });
  try {
    const root = db.prepare(PI_ID_SQL).get() as { readonly pi: string } | undefined;
    const places = placesOf(db, basename(workerDir)).add(root?.pi ?? "");
    const rows = db.prepare(PROVIDER_ROWS_SQL).all() as (ProviderThing & { readonly place: string | null })[];
    return providerNaming(root?.pi, rows.filter(({ place }) => place !== null && places.has(place)), accounts);
  } finally {
    db.close();
  }
}

/** A conversation's model as Durable holds it. */
type AppliedModel = { readonly provider?: string; readonly modelId?: string };

/** What a switch needs of a session: write a model choice, read the model in use and the thinking level. */
export type ModelDoor = {
  readonly setModel: (choice: ModelChoice) => Promise<unknown>;
  readonly read: () => Promise<(AppliedModel & { readonly thinking?: string }) | undefined>;
};

/**
 * Moves a conversation to `provider`'s `modelId` and resolves once it is really
 * there, so a continue placed next runs on it. Writing and waiting are ONE act: a
 * caller cannot do the first without the second.
 *
 * WHY (measured in a sandbox, 2026-12-23, three runs of three): the session's
 * setModel writes the session's ROW, and the harness brings Durable to it on a
 * later pass. A continue submitted in between runs on the OLD account: the chat
 * said "Switched from fake to fake-2", the next request went to fake again, its
 * failure was put down to fake-2, and the chat stopped with every account resting
 * and fake-2 never asked.
 *
 * When the harness does not take it in time this rejects, and puts the row back
 * first: a row left behind would move the chat later, with no line saying so.
 */
export async function switchModel(
  door: ModelDoor,
  provider: string,
  modelId: string,
  timeoutMs = 10_000,
  stepMs = 25,
  /** The thinking level to run at; left out, the conversation keeps its own. */
  thinking?: string,
): Promise<void> {
  const before = await door.read();
  await door.setModel(modelChoiceOf(provider, modelId, thinking ?? before?.thinking));
  try {
    await modelApplied(door.read, provider, modelId, timeoutMs, stepMs);
  } catch (error) {
    if (before?.provider !== undefined && before.modelId !== undefined) {
      await door.setModel(modelChoiceOf(before.provider, before.modelId, before.thinking)).catch(() => {});
    }
    throw error;
  }
}

/**
 * Resolves once `read` answers `provider`'s `modelId`; rejects after `timeoutMs`.
 */
async function modelApplied(
  read: () => Promise<AppliedModel | undefined>,
  provider: string,
  modelId: string,
  timeoutMs = 10_000,
  stepMs = 25,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const now = await read();
    if (now?.provider === provider && now.modelId === modelId) return;
    if (Date.now() >= end) throw new Error(`the chat did not take the model within ${timeoutMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}
