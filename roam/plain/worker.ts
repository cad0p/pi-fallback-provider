// The plugin's half in a session's worker, in a Pi Roam from npm: roam-host.ts with Pi Roam's own model providers as the
// accounts. Everything comes from Pi Roam's public interfaces: the sign-ins the session's agents may use (what they are,
// never their keys: `authorize` isn't called), the list of models, and the person's order (contract.ts).
import { BACKGROUND_CONTEXT, type Context, defineFacet, type EpochMs, type Reference, reportError, until, withTicks } from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { hold } from "@earendil-works/pi-roam/v1/worker";
import { type HeldThing, type InterfaceHeld, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { accountsWorker } from "../../roam-host.ts";
import { FallbackOrder } from "./contract.ts";
import { providerOf } from "./providers.ts";
import { plainSource } from "./source.ts";

type Held = InterfaceHeld<typeof ModelProvider>;

export default defineFacet((host, self) => {
  let signIns: readonly Held[] = [];
  let order: HeldThing<typeof FallbackOrder> | undefined;
  let models: { readonly ref: Reference<typeof SessionModels>; readonly context: Context } | undefined;

  let signInsGiven = (): void => {};
  let orderGiven = (): void => {};
  let modelsGiven = (): void => {};
  const offered = new Promise<void>((resolve) => {
    modelsGiven = resolve;
  });
  const given = Promise.all([
    new Promise<void>((resolve) => {
      signInsGiven = resolve;
    }),
    new Promise<void>((resolve) => {
      orderGiven = resolve;
    }),
  ]);

  thingHarness(self, ModelProvider, (things, objects) => {
    signIns = things;
    signInsGiven();
    return {
      // Pi Roam runs this once per session, and ends `context` when it gives the session's objects anew.
      effect: async (_harness, context) => {
        const ref = hold(SessionModels, { workspace: objects.here.info.value.workspace, agents: "own" }, context);
        models = { ref, context };
        // Not awaited: the session's start doesn't wait for this plugin. It ends with `context`, then the next one gives it.
        void until(ref.state, ({ kind }) => kind === "live", context)
          .then(() => until(ref.complete, (complete) => complete, context))
          .then(modelsGiven, () => {});
      },
    };
  });
  thingHarness(self, FallbackOrder, (things) => {
    order = things.at(-1);
    // Also without one: where the list is hidden there is nothing to wait for.
    orderGiven();
    return {};
  });

  /** The list, as this session's agents may use it. */
  const list = () => (order === undefined ? undefined : withTicks(order.ref, "use"));

  accountsWorker(host, () =>
    plainSource({
      given,
      offered,
      signIns: () =>
        signIns.map(({ thing, kind, depth, granted, ref }) => ({
          thing,
          provider: granted.has("use") ? providerOf(kind) : undefined,
          // A sign-in of a project is nearer than the list, which stands where Pi Roam's own Settings are.
          listed: depth === order?.depth,
          ready: ref.state.value.kind !== "live" || ref.info.value.status === "signedIn",
        })),
      rows: () => list()?.accounts.value ?? [],
      rests: () => list()?.rests.value ?? [],
      models: async () => {
        if (models === undefined || models.context.abortSignal?.aborted === true) throw new Error("the list of models isn't there yet");
        const use = withTicks(models.ref, "worker");
        if (use === undefined) throw new Error("the list of models isn't given to this session");
        return use.list({}, BACKGROUND_CONTEXT);
      },
      rest: async ({ account, until, why, reset }) => {
        await list()?.rest(
          {
            account: account as ProviderId,
            until: Math.round(until) as EpochMs,
            ...(why === undefined ? {} : { why }),
            ...(reset === undefined ? {} : { reset: Math.round(reset) as EpochMs }),
          },
          BACKGROUND_CONTEXT,
        );
      },
      wake: async (account) => {
        await list()?.wake({ account: account as ProviderId }, BACKGROUND_CONTEXT);
      },
      log: (message, error) => reportError(`pc.fallback-accounts: ${message}`, error as Error, BACKGROUND_CONTEXT),
    }),
  );
});
