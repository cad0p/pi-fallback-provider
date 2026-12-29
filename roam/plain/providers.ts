// Pi Roam's built-in model providers by their kinds' names, for the worker and the page alike.
import { BUILT_IN_PROVIDERS, ModelProvider } from "@earendil-works/pi-roam/v1/providers";

/** The plugin that owns the kinds: `pi.providers.` */
const OWNER = ModelProvider.name.slice(0, ModelProvider.name.lastIndexOf(".") + 1);

const BY_KIND: ReadonlyMap<string, { readonly providerType: string; readonly name: string }> = new Map(
  BUILT_IN_PROVIDERS.map(({ providerType, name }) => [OWNER + providerType, { providerType, name }]),
);

/**
 * The provider a sign-in of kind `kind` is for. Undefined for an endpoint added by its address (Pi Roam doesn't say
 * whose it is) and for another plugin's kind (a page can't read one).
 */
export const providerOf = (kind: string) => BY_KIND.get(kind);
