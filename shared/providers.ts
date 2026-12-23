// THE MODEL PROVIDERS OF A PI ROAM, in both namings.
//
// A kept models.json entry becomes a model provider THING: the person knows it by
// the entry's name ("anthropic-2", what the picker shows), while every model
// reference in the harness names the thing's id (a UUIDv5). The account document
// speaks the person's names — it is written by the relay, which knows nothing of
// a Pi's ids — so the Roam adapter is the one side that can put the two together.
//
// MEASURED in a throwaway sandbox (pinned build 202612210324, 2026-12-23): the
// things table holds one row per kept provider with the file's own name:
//
//   thing                                  kind                      name      keptFile
//   f691b9ac-1c52-59be-b30b-ca389fd2c632   pi.providers.compatible   fake      models.json
//   25da1001-ceb5-558a-899c-fb1954f0e303   pi.providers.compatible   fake-2    models.json
//
// and the composed pi-ai model of EITHER of them carries provider "compatible" —
// the type, never the id — which is why the failed message cannot say which
// account ran.
//
// WHY THE STORE AND NOT A PLATFORM CALL: this build's plugin format carries one
// durable (worker) half and no server facet, and the only list of providers a
// worker may hold (SessionModels.list) is keyed by a workspace id a worker
// cannot see. The read below is one SELECT, read-only, of two columns the Pi
// keeps for its own settings page. If a build ever hands a worker the provider
// rows, this file is what it replaces.

/** One kept model provider, as the Pi's things table holds it. */
export type ProviderThing = { readonly thing: string; readonly name: string };

/**
 * The kept model providers a models.json entry made: the person's name and the
 * thing's id, with an archived provider left out (a models.json entry removed
 * while its thing still stands).
 */
export const PROVIDER_ROWS_SQL =
  "select thing, name from \"pi.things.store:pi.things.things\" where keptFile = 'models.json' and kind like 'pi.providers.%' and archivedAt = 0";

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
  /** The thing's id for one of the person's names. */
  idOf(name: string): string | undefined;
  /** The person's name for one thing id. */
  nameOf(thing: string): string | undefined;
};

/**
 * The two directions of one read. A row without a name or an id is dropped: a
 * provider the person cannot name is one no /etc/pi/accounts.json row can mean,
 * and an id nobody has is no provider of this Pi.
 */
export function providerNaming(rows: readonly ProviderThing[]): ProviderNaming {
  const byName = new Map<string, string>();
  const byThing = new Map<string, string>();
  for (const row of rows) {
    const thing = typeof row?.thing === "string" ? row.thing.trim() : "";
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    if (thing === "" || name === "") continue;
    if (!byName.has(name)) byName.set(name, thing);
    if (!byThing.has(thing)) byThing.set(thing, name);
  }
  return {
    idOf: (name) => byName.get(name),
    nameOf: (thing) => byThing.get(thing),
  };
}
