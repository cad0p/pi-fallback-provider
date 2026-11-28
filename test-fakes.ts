/**
 * Fixtures shared by the tests: a complete `Model` (pi's type needs every
 * field, the tests only care about provider/id) and the scoped entries built
 * from it.
 */

import type { Api, Model, ModelThinkingLevel, Provider } from "@earendil-works/pi-ai";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";

/** A minimal but complete model for fixtures. */
export function fakeModel(provider: string, id: string): Model<"openai-completions"> {
  return {
    id,
    name: id,
    provider,
    api: "openai-completions",
    baseUrl: "http://localhost:1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000,
    maxTokens: 100,
  };
}

/** `"provider/id"` -> the scoped entry pi holds (`--models` / `enabledModels`). */
export function scopedEntry(reference: string, thinkingLevel?: ModelThinkingLevel): ScopedModel {
  const slash = reference.indexOf("/");
  const entry: ScopedModel = { model: fakeModel(reference.slice(0, slash), reference.slice(slash + 1)) };
  if (thinkingLevel) entry.thinkingLevel = thinkingLevel;
  return entry;
}

/** `["a/m1", "b/m2"]` -> the scoped list pi would hold. */
export function scopedEntries(references: readonly string[]): ScopedModel[] {
  return references.map((reference) => scopedEntry(reference));
}

/**
 * A minimal native pi `Provider` fixture (what the composed
 * `ctx.modelRegistry.getProvider(base)` returns at runtime: a plain
 * object). `getModels` closes over the caller's `catalog` array, so a
 * test can push later and observe the live-following behavior of clones.
 * Always carries `refreshModels`/`refreshModelsAuth` so clone tests
 * pinning their removal are not vacuous; `getAllModels` only on request.
 * No real streaming/auth behavior — never called in unit tests.
 */
export function fakeNativeProvider(
  id: string,
  catalog: Array<Model<Api>>,
  opts?: { getAllModels?: boolean },
): Provider {
  const provider = {
    id,
    name: `${id} display`,
    baseUrl: "http://localhost:1",
    auth: {
      apiKey: {
        name: `${id} API key`,
        resolve: async () => undefined,
      },
    },
    getModels: () => catalog,
    ...(opts?.getAllModels ? { getAllModels: () => catalog } : {}),
    refreshModels: async () => {},
    // Not in the pi-ai version typed here; newer pi adds it. Injected so the
    // clone test can pin its removal.
    refreshModelsAuth: "credential",
    stream: () => {
      throw new Error("stream not implemented in fake");
    },
    streamSimple: () => {
      throw new Error("streamSimple not implemented in fake");
    },
  };
  return provider as unknown as Provider;
}
