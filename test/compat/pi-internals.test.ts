/**
 * pi-internals compatibility row.
 *
 * The /login account picker reaches into pi state that is deliberately
 * undocumented: `ModelRegistry`'s TS-private `runtime` field, the
 * `ModelRuntime.login` signature, `getProvider`, the native
 * `registerProvider(provider)` overload, and the `select`/`text` prompts
 * pi's own login dialog renders. This row pins every one of them, so an
 * upstream refactor shows up here (and in the daily upstream probe) instead
 * of on a user's /login.
 *
 * Both halves matter: the `satisfies`/`extends` assertions are checked by
 * `tsc --noEmit` (types), the `it` bodies run under vitest (values).
 */

import { describe, expect, it } from "vitest";

import type {
  AuthInteraction,
  AuthPrompt,
  AuthType,
  Credential,
  LoginOptions,
  Provider,
} from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { LoginFn } from "../../login-picker";

// ---------------------------------------------------------------------------
// Type-level contract (compiled, not executed)
// ---------------------------------------------------------------------------

/** The runtime object ModelRegistry wraps — what index.ts patches. */
type RegistryRuntime = ConstructorParameters<typeof ModelRegistry>[0];
type RuntimeLogin = RegistryRuntime["login"];

/** The call the picker wraps, spelled out independently of pi's type. */
type LoginCallSignature = (
  providerId: string,
  type: AuthType,
  interaction: AuthInteraction,
  options?: LoginOptions,
) => Promise<unknown>;

/**
 * Signature pins (never used): a parameter change in EITHER direction, or a
 * narrower return type, fails tsc. `RuntimeLogin` is pi's real type, so this
 * is not the tautology of comparing a hand-written alias with itself:
 * `LoginCallSignature` is an independent spelling of the call the picker makes.
 */
const runtimeLoginFitsPickerCall: LoginCallSignature = null as unknown as RuntimeLogin;
const pickerParamsFitRuntimeParams: Parameters<RuntimeLogin> = null as unknown as Parameters<LoginFn>;
const runtimeParamsFitPickerParams: Parameters<LoginFn> = null as unknown as Parameters<RuntimeLogin>;
/** pi's `Promise<Credential>` is what the picker hands back untouched. */
const runtimeReturnFitsPickerReturn: ReturnType<LoginFn> = null as unknown as ReturnType<RuntimeLogin>;

/** pi must still accept a native Provider object on registerProvider. */
const nativeRegistrationFits: Parameters<RegistryRuntime["registerNativeProvider"]>[0] =
  null as unknown as Provider;

/** AuthPrompt must still carry a select variant with {id,label} options. */
const selectPrompt = {
  type: "select",
  message: "Which account is this login for?",
  options: [{ id: "anthropic-2", label: "Replace 2" }],
} satisfies AuthPrompt;
const textPrompt = { type: "text", message: "Account number", placeholder: "2" } satisfies AuthPrompt;

describe("pi internals the /login account picker depends on", () => {
  it("keeps the shared ModelRuntime in ModelRegistry's private runtime field", () => {
    // index.ts reads `(ctx.modelRegistry as any).runtime` and patches
    // `.login`; interactive /login calls `session.modelRuntime.login`, which
    // agent-session.ts builds the registry from. Same object or the picker
    // is dead code.
    const runtime = fakeRuntime();
    const registry = new ModelRegistry(runtime as unknown as RegistryRuntime);
    expect((registry as unknown as { runtime: unknown }).runtime).toBe(runtime);
    expect(typeof (registry as unknown as { runtime: { login: unknown } }).runtime.login).toBe("function");
  });

  it("exposes getProvider, delegating to the runtime", () => {
    const provider = fakeProvider("anthropic");
    const runtime = fakeRuntime({ anthropic: provider });
    const registry = new ModelRegistry(runtime as unknown as RegistryRuntime);
    expect(typeof registry.getProvider).toBe("function");
    expect(registry.getProvider("anthropic")).toBe(provider);
    expect(registry.getProvider("nope")).toBeUndefined();
  });

  it("routes registerProvider(provider) to registerNativeProvider unchanged", () => {
    const runtime = fakeRuntime();
    const registry = new ModelRegistry(runtime as unknown as RegistryRuntime);
    const provider = fakeProvider("anthropic-2");
    registry.registerProvider(provider);
    expect(runtime.nativeCalls).toEqual([provider]);
    expect(runtime.configCalls).toEqual([]);
  });

  it("still routes registerProvider(name, config) to the config path", () => {
    const runtime = fakeRuntime();
    const registry = new ModelRegistry(runtime as unknown as RegistryRuntime);
    registry.registerProvider("anthropic-3", { name: "anthropic (3)" });
    expect(runtime.configCalls).toEqual([{ providerId: "anthropic-3", config: { name: "anthropic (3)" } }]);
    expect(runtime.nativeCalls).toEqual([]);
  });

  it("supports the select and text prompts the picker asks for", () => {
    const prompts: AuthPrompt[] = [selectPrompt, textPrompt];
    expect(prompts.map((prompt) => prompt.type)).toEqual(["select", "text"]);
    if (selectPrompt.type !== "select") throw new Error("AuthPrompt lost its select variant");
    expect(selectPrompt.options[0]).toEqual({ id: "anthropic-2", label: "Replace 2" });
    if (textPrompt.type !== "text") throw new Error("AuthPrompt lost its text variant");
    expect(textPrompt.placeholder).toBe("2");
  });

  it("uses one vocabulary for stored credential types and login auth types", () => {
    // The picker filters slots by `auth.json[entry].type === type`, where
    // `type` is the AuthType the caller passed to login. If pi ever splits
    // those vocabularies, every oauth slot silently stops being offered.
    const stored: Array<Credential["type"]> = ["api_key", "oauth"];
    const login: Array<AuthType> = ["api_key", "oauth"];
    expect(stored).toEqual(login);
  });
});

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeProvider(id: string): Provider {
  return {
    id,
    name: id,
    baseUrl: "http://localhost:1",
    auth: {},
    getModels: () => [],
    stream: () => {
      throw new Error("not used in the compat row");
    },
    streamSimple: () => {
      throw new Error("not used in the compat row");
    },
  } as unknown as Provider;
}

function fakeRuntime(providers: Record<string, Provider> = {}) {
  const nativeCalls: Provider[] = [];
  const configCalls: Array<{ providerId: string; config: unknown }> = [];
  return {
    nativeCalls,
    configCalls,
    login: async () => ({ type: "api_key", key: "x" }),
    getProvider: (id: string) => providers[id],
    registerProvider: (providerId: string, config: unknown) => {
      configCalls.push({ providerId, config });
    },
    registerNativeProvider: (provider: Provider) => {
      nativeCalls.push(provider);
    },
  };
}

// The values above exist only so tsc checks the assignments; keep the linter
// (and a reader) from thinking they are live code.
void runtimeLoginFitsPickerCall;
void pickerParamsFitRuntimeParams;
void runtimeParamsFitPickerParams;
void runtimeReturnFitsPickerReturn;
void nativeRegistrationFits;
