import { describe, expect, it, vi } from "vitest";

import type { AuthInteraction, AuthPrompt, AuthType, LoginOptions } from "@earendil-works/pi-ai";

import {
  ADD_NEW_OPTION_ID,
  ADD_NEW_OPTION_LABEL,
  MAX_INPUT_ATTEMPTS,
  NICKNAME_PLACEHOLDER,
  PICKER_MESSAGE,
  accountIdFor,
  accountNumberOf,
  buildAccountSelectPrompt,
  chooseAccount,
  collectSlots,
  enabledModelsHint,
  enabledModelsModelRef,
  installLoginPicker,
  nextFreeNumber,
  parseAccountInput,
  parseNicknameInput,
  planLogin,
  shouldTakeOverPicker,
  usedAccountNumbers,
} from "./login-picker";
import type { LoginPickerDeps } from "./login-picker";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** AuthInteraction whose prompt replies are scripted; an Error reply rejects. */
function scripted(replies: Array<string | Error>): {
  prompts: AuthPrompt[];
  interaction: AuthInteraction;
} {
  const prompts: AuthPrompt[] = [];
  const queue = [...replies];
  const interaction = {
    prompt: async (prompt: AuthPrompt): Promise<string> => {
      prompts.push(prompt);
      if (queue.length === 0) throw new Error("scripted interaction ran out of replies");
      const next = queue.shift() as string | Error;
      if (next instanceof Error) throw next;
      return next;
    },
    notify: () => {},
  } as unknown as AuthInteraction;
  return { prompts, interaction };
}

interface LoginCall {
  providerId: string;
  type: AuthType;
  interaction: AuthInteraction;
  options?: LoginOptions;
}

/** The object the picker patches: a stand-in for pi's ModelRuntime. */
function fakeRuntime(credential: unknown = { type: "api_key", key: "stored" }) {
  const calls: LoginCall[] = [];
  const login = async (
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions,
  ): Promise<unknown> => {
    calls.push({ providerId, type, interaction, ...(options === undefined ? {} : { options }) });
    return credential;
  };
  return { runtime: { login }, calls, credential };
}

function fakeDeps(over: Partial<LoginPickerDeps> = {}) {
  const deps = {
    readAuthKeys: vi.fn<() => readonly string[]>(() => ["anthropic", "anthropic-2"]),
    readAuthTypes: vi.fn<() => Record<string, string>>(() => ({ anthropic: "api_key", "anthropic-2": "api_key" })),
    baseProviderKnown: vi.fn<(providerId: string) => boolean | undefined>(() => true),
    ensureAliasRegistered: vi.fn<(aliasId: string, base: string, type: string) => boolean>(() => false),
    unregisterAlias: vi.fn<(aliasId: string) => void>(),
    afterLoginSuccess: vi.fn<LoginPickerDeps["afterLoginSuccess"]>(),
    warn: vi.fn<(message: string) => void>(),
    debug: vi.fn<(message: string) => void>(),
  };
  // Assign, don't spread: `{ ...deps, ...over }` widens every field to the
  // union with `Partial`, which erases the Mock type the tests assert on.
  for (const [key, value] of Object.entries(over)) {
    if (value !== undefined) (deps as Record<string, unknown>)[key] = value;
  }
  return deps;
}

const CANCEL = () => new Error("Login cancelled");

/** Install the patch on a fresh fake runtime (the object pi's ModelRuntime is). */
function patched(deps: LoginPickerDeps, credential?: unknown) {
  const fake = fakeRuntime(credential);
  expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");
  return fake;
}

// ---------------------------------------------------------------------------
// Slots
// ---------------------------------------------------------------------------

describe("collectSlots", () => {
  const authKeys = [
    "anthropic",
    "anthropic-2",
    "anthropic-2-work",
    "anthropic-1-api",
    "anthropic-personal",
    "opencode-2",
  ];
  const authTypes: Record<string, string> = {
    anthropic: "oauth",
    "anthropic-2": "oauth",
    "anthropic-2-work": "api_key",
    "anthropic-1-api": "api_key",
    "anthropic-personal": "api_key",
    "opencode-2": "oauth",
  };

  it("lists only the slots of that base with the requested credential type", () => {
    expect(collectSlots({ base: "anthropic", type: "oauth", authKeys, authTypes })).toEqual([
      { id: "anthropic", account: "1", number: 1 },
      { id: "anthropic-2", account: "2", number: 2 },
    ]);
    expect(collectSlots({ base: "anthropic", type: "api_key", authKeys, authTypes })).toEqual([
      { id: "anthropic-1-api", account: "1-api", number: 1 },
      { id: "anthropic-2-work", account: "2-work", number: 2 },
    ]);
  });

  it("never mixes bases or non-alias suffixes", () => {
    const ids = collectSlots({ base: "anthropic", type: "api_key", authKeys, authTypes }).map((s) => s.id);
    expect(ids).not.toContain("opencode-2");
    expect(ids).not.toContain("anthropic-personal");
  });

  it("skips entries without a stored credential type", () => {
    expect(collectSlots({ base: "anthropic", type: "api_key", authKeys: ["anthropic"], authTypes: {} })).toEqual([]);
  });
});

describe("buildAccountSelectPrompt", () => {
  it("offers one Replace per slot, labelled by account, plus Add new account", () => {
    const prompt = buildAccountSelectPrompt("anthropic", [
      { id: "anthropic", account: "1", number: 1 },
      { id: "anthropic-2", account: "2", number: 2 },
      { id: "anthropic-2-work", account: "2-work", number: 2 },
    ]);
    expect(prompt.type).toBe("select");
    expect(prompt.message).toBe(PICKER_MESSAGE);
    if (prompt.type !== "select") throw new Error("unreachable");
    expect(prompt.options.map((option) => option.label)).toEqual([
      "Replace 1",
      "Replace 2",
      "Replace 2-work",
      ADD_NEW_OPTION_LABEL,
    ]);
    expect(prompt.options.map((option) => option.id)).toEqual([
      "anthropic",
      "anthropic-2",
      "anthropic-2-work",
      ADD_NEW_OPTION_ID,
    ]);
  });
});

describe("accountNumber + nextFreeNumber", () => {
  it("counts the bare base id as account 1", () => {
    expect(accountNumberOf("anthropic", "anthropic")).toBe(1);
    expect(accountNumberOf("anthropic-2-work", "anthropic")).toBe(2);
    expect(accountNumberOf("opencode-2", "anthropic")).toBeUndefined();
    expect(accountNumberOf("anthropic-personal", "anthropic")).toBeUndefined();
  });

  it("offers the lowest free number, base id included", () => {
    expect(nextFreeNumber("anthropic", ["anthropic"])).toBe(2);
    expect(nextFreeNumber("anthropic", ["anthropic-2"])).toBe(1);
    expect(nextFreeNumber("anthropic", ["anthropic", "anthropic-2", "anthropic-3"])).toBe(4);
    expect(nextFreeNumber("anthropic", ["anthropic", "anthropic-3"])).toBe(2);
    expect(nextFreeNumber("anthropic", [])).toBe(1);
  });

  it("counts slots of every credential type as used numbers", () => {
    expect(usedAccountNumbers("anthropic", ["anthropic", "anthropic-2"])).toEqual([1, 2]);
  });
});

describe("accountIdFor", () => {
  it("number 1 without a nickname is pi's own entry", () => {
    expect(accountIdFor("anthropic", 1)).toBe("anthropic");
    expect(accountIdFor("anthropic", 1, "")).toBe("anthropic");
  });

  it("otherwise joins base, number and optional nickname", () => {
    expect(accountIdFor("anthropic", 2)).toBe("anthropic-2");
    expect(accountIdFor("anthropic", 2, "api")).toBe("anthropic-2-api");
    expect(accountIdFor("anthropic", 1, "work")).toBe("anthropic-1-work");
  });

  it("never invents a suffix of its own", () => {
    expect(accountIdFor("opencode", 3, undefined)).toBe("opencode-3");
    expect(accountIdFor("opencode", 3, "personal")).toBe("opencode-3-personal");
  });
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe("parseAccountInput", () => {
  it("accepts the placeholder on an empty reply", () => {
    expect(parseAccountInput("")).toEqual({ ok: true, value: undefined });
    expect(parseAccountInput("   ")).toEqual({ ok: true, value: undefined });
  });

  it("accepts a positive whole number", () => {
    expect(parseAccountInput("2")).toEqual({ ok: true, value: 2 });
    expect(parseAccountInput(" 12 ")).toEqual({ ok: true, value: 12 });
  });

  it("rejects everything else with a reason", () => {
    for (const raw of ["0", "-1", "2.5", "two", "1e3", "+2"]) {
      const parsed = parseAccountInput(raw);
      expect(parsed.ok, raw).toBe(false);
      if (!parsed.ok) expect(parsed.reason.length).toBeGreaterThan(0);
    }
  });
});

describe("parseNicknameInput", () => {
  it("treats an empty reply as no nickname", () => {
    expect(parseNicknameInput("")).toEqual({ ok: true, value: undefined });
  });

  it("lowercases valid nicknames", () => {
    expect(parseNicknameInput("Work")).toEqual({ ok: true, value: "work" });
    expect(parseNicknameInput(" team-2 ")).toEqual({ ok: true, value: "team-2" });
  });

  it("rejects characters outside [a-z0-9-]", () => {
    for (const raw of ["work!", "second account", "work_api", "übung"]) {
      const parsed = parseNicknameInput(raw);
      expect(parsed.ok, raw).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// planLogin
// ---------------------------------------------------------------------------

describe("planLogin", () => {
  const known = (ids: string[]) => (providerId: string) => ids.includes(providerId);

  it("refuses a login aimed at an account that stores the other credential type (#39)", () => {
    const plan = planLogin({
      providerId: "anthropic-1-api",
      type: "oauth",
      authKeys: ["anthropic", "anthropic-1-api"],
      authTypes: { anthropic: "oauth", "anthropic-1-api": "api_key" },
      baseProviderKnown: known(["anthropic", "anthropic-1-api"]),
    });
    expect(plan).toMatchObject({ kind: "refuse" });
    expect(plan.kind === "refuse" && plan.message).toContain("Add new account");
  });

  it("passes through for an alias target the caller already chose", () => {
    expect(
      planLogin({
        providerId: "anthropic-2",
        type: "oauth",
        authKeys: ["anthropic", "anthropic-2"],
        authTypes: { anthropic: "oauth", "anthropic-2": "oauth" },
        baseProviderKnown: known(["anthropic", "anthropic-2"]),
      }),
    ).toEqual({ kind: "passthrough", reason: "alias-target" });
  });

  it("passes through for a provider pi does not know", () => {
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: ["anthropic"],
        authTypes: { anthropic: "api_key" },
        baseProviderKnown: () => false,
      }),
    ).toEqual({ kind: "passthrough", reason: "unknown-provider" });
  });

  it("passes through when pi's own entry is empty and no slot stores that credential type", () => {
    // First login of an account: pi must create its own entry, unasked.
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: [],
        authTypes: {},
        baseProviderKnown: known(["anthropic"]),
      }),
    ).toEqual({ kind: "passthrough", reason: "no-matching-slot" });
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: ["anthropic-2"],
        authTypes: { "anthropic-2": "oauth" },
        baseProviderKnown: known(["anthropic"]),
      }),
    ).toEqual({ kind: "passthrough", reason: "no-matching-slot" });
  });

  it("still asks when pi's own entry holds the OTHER credential type (no silent overwrite)", () => {
    // A subscription in "anthropic" + an API-key login: passing through would
    // replace the subscription, since pi keeps one credential per id.
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: ["anthropic"],
        authTypes: { anthropic: "oauth" },
        baseProviderKnown: known(["anthropic"]),
      }),
    ).toEqual({ kind: "pick", base: "anthropic", slots: [], authTypes: { anthropic: "oauth" } });
  });

  it("asks when pi's own entry exists with no readable credential type", () => {
    // An older auth.json, a hand edit, or a credential kind pi grew later:
    // readAuthEntryTypes() copies only string `type` fields, so the key is
    // present but unknown. The id still holds SOMETHING — passing through
    // would overwrite it blind.
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: ["anthropic"],
        authTypes: {},
        baseProviderKnown: known(["anthropic"]),
      }),
    ).toEqual({ kind: "pick", base: "anthropic", slots: [], authTypes: {} });
  });

  it("asks once a slot of that base and type exists", () => {
    const plan = planLogin({
      providerId: "anthropic",
      type: "api_key",
      authKeys: ["anthropic", "anthropic-2-api"],
      authTypes: { anthropic: "api_key", "anthropic-2-api": "api_key" },
      baseProviderKnown: known(["anthropic"]),
    });
    expect(plan).toEqual({
      kind: "pick",
      base: "anthropic",
      slots: [
        { id: "anthropic", account: "1", number: 1 },
        { id: "anthropic-2-api", account: "2-api", number: 2 },
      ],
      authTypes: { anthropic: "api_key", "anthropic-2-api": "api_key" },
    });
  });
});

// ---------------------------------------------------------------------------
// chooseAccount
// ---------------------------------------------------------------------------

const SLOTS = [
  { id: "anthropic", account: "1", number: 1 },
  { id: "anthropic-2", account: "2", number: 2 },
];

describe("chooseAccount", () => {
  it("returns the slot the user picked, without asking anything else", async () => {
    const { prompts, interaction } = scripted(["anthropic-2"]);
    const deps = fakeDeps();
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-2");
    expect(prompts).toHaveLength(1);
    expect(deps.readAuthKeys).not.toHaveBeenCalled();
  });

  it("adds a new account from number + nickname, lowercasing the nickname", async () => {
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "2", "API"]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic"] });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-2-api");
    expect(prompts[1]).toMatchObject({ type: "text", message: expect.stringContaining("Account number"), placeholder: "2" });
    expect(prompts[2]).toMatchObject({ type: "text", placeholder: NICKNAME_PLACEHOLDER });
  });

  it("treats an empty number as the suggested free number and an empty nickname as none", async () => {
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "", ""]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic"] });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-2");
  });

  it("number 1 with no nickname lands on pi's own entry", async () => {
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "", ""]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic-2"] });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic");
  });

  it("reuses a used number when the nickname differs", async () => {
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic", "anthropic-2"] });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-2-api");
  });

  it("re-asks an invalid number, then an invalid nickname", async () => {
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "two", "3", "bad nick", "work"]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic"] });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-3-work");
    expect(prompts).toHaveLength(5);
    expect(prompts[2]).toMatchObject({ message: expect.stringContaining("whole number") });
  });

  it("gives up on an invalid reply with a clear error", async () => {
    const replies = [ADD_NEW_OPTION_ID, ...Array.from({ length: MAX_INPUT_ATTEMPTS }, () => "nope")];
    const { interaction } = scripted(replies);
    const deps = fakeDeps();
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).rejects.toThrow(
      /Could not read the account number: .*whole number/,
    );
  });

  it("propagates cancel unchanged", async () => {
    const { interaction } = scripted([CANCEL()]);
    const deps = fakeDeps();
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).rejects.toThrow("Login cancelled");
  });

  it("re-asks an Add that would overwrite an account of the other credential type", async () => {
    // API-key login; "1" (pi's own entry) holds the subscription.
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "1", "", "", ""]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic"] });
    await expect(
      chooseAccount(
        { base: "anthropic", slots: [], type: "api_key", authTypes: { anthropic: "oauth" } },
        interaction,
        deps,
      ),
    ).resolves.toBe("anthropic-2");
    expect(prompts[3]).toMatchObject({ message: expect.stringContaining("different kind of credential") });
  });

  it("lets an Add land on an existing same-type id (a Replace by name)", async () => {
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "2", ""]);
    const deps = fakeDeps({ readAuthKeys: () => ["anthropic", "anthropic-2"] });
    await expect(
      chooseAccount(
        { base: "anthropic", slots: SLOTS, type: "oauth", authTypes: { anthropic: "oauth", "anthropic-2": "oauth" } },
        interaction,
        deps,
      ),
    ).resolves.toBe("anthropic-2");
  });

  it("suggests a number above every known slot when auth.json is unreadable", async () => {
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "", ""]);
    const deps = fakeDeps({
      readAuthKeys: () => {
        throw new Error("ENOENT");
      },
    });
    await expect(chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, deps)).resolves.toBe("anthropic-3");
    expect(prompts[1]).toMatchObject({ placeholder: "3" });
  });
});

// ---------------------------------------------------------------------------
// The runtime patch
// ---------------------------------------------------------------------------

describe("installLoginPicker", () => {
  it("reports unsupported when there is no runtime or no login", () => {
    expect(installLoginPicker({ runtime: undefined, deps: fakeDeps() })).toBe("unsupported");
    expect(installLoginPicker({ runtime: null, deps: fakeDeps() })).toBe("unsupported");
    expect(installLoginPicker({ runtime: {}, deps: fakeDeps() })).toBe("unsupported");
    expect(installLoginPicker({ runtime: { login: "nope" }, deps: fakeDeps() })).toBe("unsupported");
  });

  it("patches once and refreshes the deps on later calls", async () => {
    const { runtime } = fakeRuntime();
    const first = fakeDeps({ readAuthKeys: vi.fn(() => []), readAuthTypes: vi.fn(() => ({})) });
    const second = fakeDeps();
    expect(installLoginPicker({ runtime, deps: first })).toBe("installed");
    const patched = runtime.login;

    // First deps: no stored slot → plain pi login, no question.
    const passthrough = scripted([]);
    await runtime.login("anthropic", "api_key", passthrough.interaction);
    expect(first.readAuthTypes).toHaveBeenCalledTimes(1);
    expect(passthrough.prompts).toHaveLength(0);

    // A later session_start swaps the deps on the SAME wrapper.
    expect(installLoginPicker({ runtime, deps: second })).toBe("refreshed");
    expect(runtime.login).toBe(patched);
    const asking = scripted(["anthropic"]);
    await runtime.login("anthropic", "api_key", asking.interaction);
    expect(second.readAuthTypes).toHaveBeenCalledTimes(1);
    expect(first.readAuthTypes).toHaveBeenCalledTimes(1);
    expect(asking.prompts).toHaveLength(1);
  });

  it("keeps the wrapper non-enumerable", () => {
    const { runtime } = fakeRuntime();
    installLoginPicker({ runtime, deps: fakeDeps() });
    expect(Object.keys(runtime)).not.toContain("login");
  });
});

describe("patched login", () => {
  it("refuses a cross-type login aimed straight at an alias and never calls pi's login (#39)", async () => {
    const deps = fakeDeps({
      readAuthKeys: () => ["anthropic", "anthropic-1-api"],
      readAuthTypes: () => ({ anthropic: "oauth", "anthropic-1-api": "api_key" }),
    });
    const { runtime, calls } = patched(deps);
    const { prompts, interaction } = scripted([]);
    await expect(runtime.login("anthropic-1-api", "oauth", interaction)).rejects.toThrow(/different kind of credential/);
    expect(calls).toEqual([]);
    expect(prompts).toEqual([]);
    expect(deps.afterLoginSuccess).not.toHaveBeenCalled();
  });

  it("retargets an Add-new login at the alias id and registers it first", async () => {
    const deps = fakeDeps();
    const { runtime, calls, credential } = patched(deps);
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    const order: string[] = [];
    deps.ensureAliasRegistered.mockImplementation((aliasId) => {
      order.push(`register:${aliasId}`);
      return true;
    });
    deps.afterLoginSuccess.mockImplementation((info) => order.push(`after:${String(info.aliasId)}`));

    await expect(runtime.login("anthropic", "api_key", interaction)).resolves.toBe(credential);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic-2-api"]);
    expect(calls[0].interaction).toBe(interaction);
    expect(order).toEqual(["register:anthropic-2-api", "after:anthropic-2-api"]);
    expect(deps.afterLoginSuccess).toHaveBeenCalledWith({ base: "anthropic", aliasId: "anthropic-2-api", type: "api_key" });
  });

  it("replaces the picked slot in place", async () => {
    const deps = fakeDeps();
    const { runtime, calls } = patched(deps, { type: "api_key", key: "second" });
    const { interaction } = scripted(["anthropic-2"]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic-2"]);
    // A non-bare target is ensured before the login; the hook is a no-op when
    // pi already knows the id (index.ts checks getProvider first).
    expect(deps.ensureAliasRegistered).toHaveBeenCalledWith("anthropic-2", "anthropic", "api_key");
    expect(deps.afterLoginSuccess).toHaveBeenCalledWith({ base: "anthropic", aliasId: "anthropic-2", type: "api_key" });
  });

  it("replacing pi's own entry needs no alias registration and still rewrites the cache", async () => {
    const deps = fakeDeps();
    const { runtime, calls } = patched(deps);
    const { interaction } = scripted(["anthropic"]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic"]);
    expect(deps.ensureAliasRegistered).not.toHaveBeenCalled();
    expect(deps.afterLoginSuccess).toHaveBeenCalledWith({ base: "anthropic", aliasId: undefined, type: "api_key" });
  });

  it("passes straight through when no slot matches, without prompting", async () => {
    const deps = fakeDeps({ readAuthKeys: () => [], readAuthTypes: () => ({}) });
    const { runtime, calls } = patched(deps);
    const { prompts, interaction } = scripted([]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(prompts).toHaveLength(0);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic"]);
    expect(deps.afterLoginSuccess).not.toHaveBeenCalled();
  });

  it("passes straight through for an alias provider id", async () => {
    const deps = fakeDeps({
      readAuthKeys: () => ["anthropic", "anthropic-2"],
      readAuthTypes: () => ({ anthropic: "api_key", "anthropic-2": "api_key" }),
    });
    const { runtime, calls } = patched(deps);
    const { prompts, interaction } = scripted([]);
    await runtime.login("anthropic-2", "api_key", interaction);
    expect(prompts).toHaveLength(0);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic-2"]);
  });

  it("passes straight through when the caller has no dialog", async () => {
    const deps = fakeDeps();
    const { runtime, calls } = patched(deps);
    await runtime.login("anthropic", "api_key", undefined as unknown as AuthInteraction);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic"]);
  });

  it("still refuses a cross-type alias login from a caller with no dialog (#39)", async () => {
    const deps = fakeDeps({
      readAuthKeys: () => ["anthropic", "anthropic-1-api"],
      readAuthTypes: () => ({ anthropic: "oauth", "anthropic-1-api": "api_key" }),
    });
    const { runtime, calls } = patched(deps);
    await expect(
      runtime.login("anthropic-1-api", "oauth", { notify: () => {} } as unknown as AuthInteraction),
    ).rejects.toThrow(/different kind of credential/);
    expect(calls).toEqual([]);
  });

  it("passes straight through when auth.json cannot be read at the plan step", async () => {
    const deps = fakeDeps({
      readAuthKeys: () => {
        throw new Error("EACCES");
      },
    });
    const { runtime, calls } = patched(deps);
    const { interaction } = scripted([]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic"]);
    expect(deps.debug).toHaveBeenCalledWith(expect.stringContaining("Account picker skipped"));
  });

  it("propagates cancel without calling pi's login", async () => {
    const deps = fakeDeps();
    const { runtime, calls } = patched(deps);
    const { interaction } = scripted([CANCEL()]);
    await expect(runtime.login("anthropic", "api_key", interaction)).rejects.toThrow("Login cancelled");
    expect(calls).toHaveLength(0);
    expect(deps.afterLoginSuccess).not.toHaveBeenCalled();
  });

  it("reports an alias that cannot be registered instead of calling pi's login", async () => {
    const deps = fakeDeps({
      ensureAliasRegistered: () => {
        throw new Error("unknown base provider \"anthropic\"");
      },
    });
    const { runtime, calls } = patched(deps);
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    await expect(runtime.login("anthropic", "api_key", interaction)).rejects.toThrow(
      /Could not prepare account "anthropic-2-api" for login: unknown base provider/,
    );
    expect(calls).toHaveLength(0);
  });

  it("keeps a successful login successful when the cache refresh throws", async () => {
    const deps = fakeDeps({
      afterLoginSuccess: () => {
        throw new Error("disk full");
      },
    });
    const { runtime } = patched(deps, { type: "api_key", key: "second" });
    const { interaction } = scripted(["anthropic-2"]);
    await expect(runtime.login("anthropic", "api_key", interaction)).resolves.toEqual({
      type: "api_key",
      key: "second",
    });
    expect(deps.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });

  it("does not refresh aliases when pi's login fails", async () => {
    const deps = fakeDeps();
    const fake = fakeRuntime();
    fake.runtime.login = async () => {
      throw new Error("invalid key");
    };
    expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");
    const { interaction } = scripted(["anthropic-2"]);
    await expect(fake.runtime.login("anthropic", "api_key", interaction)).rejects.toThrow("invalid key");
    expect(deps.afterLoginSuccess).not.toHaveBeenCalled();
  });

  it("unregisters a clone it just registered when the retargeted login fails", async () => {
    const deps = fakeDeps();
    deps.ensureAliasRegistered.mockReturnValue(true);
    const fake = fakeRuntime();
    fake.runtime.login = async () => {
      throw new Error("invalid key");
    };
    expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "3", ""]);
    await expect(fake.runtime.login("anthropic", "api_key", interaction)).rejects.toThrow("invalid key");
    expect(deps.unregisterAlias).toHaveBeenCalledWith("anthropic-3");
    expect(deps.afterLoginSuccess).not.toHaveBeenCalled();
  });

  it("leaves an account that already existed alone when its login fails", async () => {
    const deps = fakeDeps(); // ensureAliasRegistered → false: nothing new registered
    const fake = fakeRuntime();
    fake.runtime.login = async () => {
      throw new Error("invalid key");
    };
    expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");
    const { interaction } = scripted(["anthropic-2"]);
    await expect(fake.runtime.login("anthropic", "api_key", interaction)).rejects.toThrow("invalid key");
    expect(deps.unregisterAlias).not.toHaveBeenCalled();
  });

  it("unregisters the clone when the retargeted login is cancelled", async () => {
    const deps = fakeDeps();
    deps.ensureAliasRegistered.mockReturnValue(true);
    const fake = fakeRuntime();
    fake.runtime.login = async () => {
      throw new Error("Login cancelled");
    };
    expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "3", ""]);
    await expect(fake.runtime.login("anthropic", "api_key", interaction)).rejects.toThrow("Login cancelled");
    expect(deps.unregisterAlias).toHaveBeenCalledWith("anthropic-3");
  });
});

describe("fail-closed provider resolution", () => {
  // index.ts resolves providers through the ModelRuntime captured in the patch
  // (falling back to the live session's registry). A headless pi-subagents
  // child shares that runtime, and its session ends long before the parent's
  // /login, so the guard must not depend on a live session.

  function withRuntimeLookup(providers: Record<string, unknown>, session: { live: boolean }) {
    return fakeDeps({
      baseProviderKnown: (providerId) => {
        if (providers[providerId] !== undefined) return true;
        // The session fallback dies with its session; "cannot tell" is
        // undefined, never false.
        return session.live ? false : undefined;
      },
    });
  }

  it("still picks after the session that installed the deps is gone", async () => {
    const session = { live: true };
    const deps = withRuntimeLookup({ anthropic: {}, "anthropic-2": {} }, session);
    const { runtime, calls } = patched(deps);
    session.live = false;
    const { interaction } = scripted(["anthropic-2"]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic-2"]);
  });

  it("does not read 'cannot tell' as 'unknown provider'", () => {
    // The regression this guards: when the lookup went away, planLogin used to
    // pass through, so an API-key login overwrote a stored subscription.
    expect(
      planLogin({
        providerId: "anthropic",
        type: "api_key",
        authKeys: ["anthropic"],
        authTypes: { anthropic: "oauth" },
        baseProviderKnown: () => undefined,
      }),
    ).toMatchObject({ kind: "pick" });
  });

  it("treats any alias id as an alias target when the base cannot be resolved", () => {
    expect(
      planLogin({
        providerId: "anthropic-2",
        type: "api_key",
        authKeys: ["anthropic", "anthropic-2"],
        authTypes: { anthropic: "api_key", "anthropic-2": "api_key" },
        baseProviderKnown: () => undefined,
      }),
    ).toEqual({ kind: "passthrough", reason: "alias-target" });
  });

  it("fails loudly instead of overwriting when an Add cannot be prepared", async () => {
    const deps = fakeDeps({
      baseProviderKnown: () => undefined,
      ensureAliasRegistered: () => {
        throw new Error('cannot resolve base provider "anthropic" for the native clone');
      },
    });
    const { runtime, calls } = patched(deps);
    const { interaction } = scripted([ADD_NEW_OPTION_ID, "3", ""]);
    await expect(runtime.login("anthropic", "api_key", interaction)).rejects.toThrow(
      /Could not prepare account "anthropic-3" for login: cannot resolve base provider/,
    );
    expect(calls).toHaveLength(0);
  });

  it("still refuses to overwrite pi's own entry when only the picker survives", async () => {
    // No provider knowledge at all: the base slot's oauth type still forces a
    // question, and Replace 1 (an explicit choice) is the only way through.
    const deps = fakeDeps({ baseProviderKnown: () => undefined });
    const { runtime, calls } = patched(deps);
    const { prompts, interaction } = scripted(["anthropic"]);
    await runtime.login("anthropic", "api_key", interaction);
    expect(prompts).toHaveLength(1);
    expect(calls.map((call) => call.providerId)).toEqual(["anthropic"]);
  });
});


describe("abort propagation", () => {
  it("forwards the login signal onto every picker prompt", async () => {
    const controller = new AbortController();
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    const withSignal = { ...interaction, signal: controller.signal } as AuthInteraction;
    await chooseAccount({ base: "anthropic", slots: SLOTS }, withSignal, fakeDeps());
    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) expect(prompt.signal).toBe(controller.signal);
  });

  it("leaves prompts without a signal when the interaction has none", async () => {
    const { prompts, interaction } = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    await chooseAccount({ base: "anthropic", slots: SLOTS }, interaction, fakeDeps());
    for (const prompt of prompts) expect("signal" in prompt).toBe(false);
  });

  it("rejects when the login signal aborts a pending picker prompt", async () => {
    // pi's showAuthPrompt only races a prompt against an abort when the prompt
    // itself carries a signal; without one the login would hang forever and
    // loginProvider's finally would never clear the blocked state.
    const controller = new AbortController();
    const interaction = {
      signal: controller.signal,
      prompt: (prompt: AuthPrompt) =>
        new Promise<string>((_resolve, reject) => {
          if (!prompt.signal) {
            reject(new Error("picker prompt carried no signal"));
            return;
          }
          prompt.signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
        }),
      notify: () => {},
    } as unknown as AuthInteraction;
    const { runtime, calls } = patched(fakeDeps());
    const pending = runtime.login("anthropic", "api_key", interaction);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toThrow("Login cancelled");
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Credential hygiene
// ---------------------------------------------------------------------------

describe("credential hygiene", () => {
  it("only ever reads auth.json types, and logs no credential value", async () => {
    // Stand-in for auth.json: values are secrets, only "type" may be read.
    const authFile: Record<string, { type: string; key?: string; access?: string }> = {
      anthropic: { type: "api_key", key: "sk-ant-SECRET-1" },
      "anthropic-2": { type: "oauth", access: "sk-ant-SECRET-2", key: undefined },
    };
    const deps = fakeDeps({
      readAuthKeys: () => Object.keys(authFile),
      // The only thing a caller may derive from auth.json: entry id -> type.
      readAuthTypes: () =>
        Object.fromEntries(
          Object.entries(authFile).flatMap(([id, entry]) => (typeof entry.type === "string" ? [[id, entry.type]] : [])),
        ),
    });
    const fake = fakeRuntime({ type: "api_key", key: "fresh" });
    expect(installLoginPicker({ runtime: fake.runtime, deps })).toBe("installed");

    const replace = scripted(["anthropic"]);
    await fake.runtime.login("anthropic", "api_key", replace.interaction);
    const add = scripted([ADD_NEW_OPTION_ID, "2", "api"]);
    await fake.runtime.login("anthropic", "api_key", add.interaction);
    const oauth = scripted(["anthropic-2"]);
    await fake.runtime.login("anthropic", "oauth", oauth.interaction);

    const logged = [...deps.warn.mock.calls, ...deps.debug.mock.calls].flat().join(" ");
    expect(logged).not.toContain("SECRET-1");
    expect(logged).not.toContain("SECRET-2");
    for (const prompt of [...replace.prompts, ...add.prompts, ...oauth.prompts]) {
      expect(JSON.stringify(prompt)).not.toContain("SECRET");
    }
    // The credential pi produced is returned untouched, never inspected.
    expect(await fake.runtime.login("anthropic", "api_key", scripted(["anthropic"]).interaction)).toEqual({
      type: "api_key",
      key: "fresh",
    });
  });
});

// ---------------------------------------------------------------------------
// enabledModels hint
// ---------------------------------------------------------------------------

describe("shouldTakeOverPicker (§5b)", () => {
  it("lets the first session of any kind take the picker", () => {
    // A prompt-capable caller may have no UI session at all; the overwrite
    // guard has to be alive there too.
    expect(shouldTakeOverPicker({ hasUI: false }, false)).toBe(true);
    expect(shouldTakeOverPicker({ hasUI: true }, false)).toBe(true);
  });

  it("hands a live picker to a UI session only", () => {
    // A pi-subagents child shares the parent runtime but dies first, so its
    // deps would outlive it and leave the picker reporting to a dead ctx.
    expect(shouldTakeOverPicker({ hasUI: false }, true)).toBe(false);
    expect(shouldTakeOverPicker({ hasUI: true }, true)).toBe(true);
  });
});

describe("enabledModels hints", () => {
  it("names the account pattern and a concrete model entry", () => {
    expect(enabledModelsHint("anthropic-2")).toBe("anthropic-2/*");
    expect(enabledModelsHint("anthropic-2-api")).toBe("anthropic-2-api/*");
    expect(enabledModelsModelRef("anthropic-2", "claude-sonnet-4")).toBe("anthropic-2/claude-sonnet-4");
  });
});
