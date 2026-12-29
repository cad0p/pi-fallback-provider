import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import createAccountsExtension, { GOES_ON, recover, type AccountsHost, type EntryLike, type GoesOn, type LiveLike } from "./durable/index";

/** What a provider answers, by the case it plays. */
const ERRORS: Record<string, string> = {
  "402": '402: {"message":"Insufficient credits. Add more to continue."}',
  "429": '429: {"message":"Rate limit exceeded"}',
  "400": "400: Invalid request: bad parameter",
  net: "fetch failed",
  missing: "404: The model does not exist or you do not have access to it.",
};
const LIST = ["mistral*/deepseek-v4-1-flash-1017:max", "openai*/gpt-6-luna:max"];
const ROWS: Record<string, string[]> = {
  "opencode-go": ["opencode-go", "opencode-go-2"],
  mistral: ["mistral", "mistral-2"],
  openai: ["openai"],
};

type Play = {
  /** The list, or the list as run number `runs` finds it. */
  order?: readonly string[] | ((runs: number) => readonly string[]);
  /** A person's list: each entry once between two answers. */
  once?: boolean;
  /** What the person wrote, when nothing of it can be used. */
  unusable?: readonly string[];
  /** The list is there and can't be read. */
  unreadable?: boolean;
  lacks?: readonly string[];
  unservable?: readonly string[];
  max?: number;
  stopAt?: number;
  /** The host tells of each end itself as well, before or after the hook. */
  told?: "before" | "after";
  /** Something that happens 300 ms after run number `at` failed. */
  meanwhile?: { at: number; do: (chat: { entries: EntryLike[]; pick: (provider: string, modelId: string) => void }) => void };
};

/** One agent on opencode-go/deepseek-v4.1-flash with a list of its own; every run ends as `answers` says for its account. */
async function play(answers: Record<string, string>, { order = LIST, once = false, unusable, unreadable = false, lacks = [], unservable = [], max = 9, stopAt, told, meanwhile }: Play = {}) {
  let model = { provider: "opencode-go", modelId: "deepseek-v4.1-flash" };
  let level: string | undefined;
  let runs = 0;
  let live: LiveLike = {};
  /** Pi's hook after an answer runs: the run is still there. */
  let answering = false;
  const started = Date.now();
  const tries: string[] = [];
  const at: number[] = [];
  const asked: boolean[] = [];
  const lines: string[] = [];
  /** How long each wait the chat was told of takes. */
  const waited: number[] = [];
  const entries: EntryLike[] = [{ id: "u", kind: "pi.user" }];
  const rests: Record<string, unknown> = {};
  let finish: (how: string) => void = () => {};
  const over = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const goesOn = (): GoesOn => (globalThis as unknown as Record<symbol, GoesOn>)[GOES_ON]!;
  let tell: (end: unknown) => unknown = () => {};
  const host = {
    on: (_event: string, handler: typeof tell) => void (tell = handler),
    accounts: { groups: () => Object.entries(ROWS).map(([base, ids]) => ({ base, order: ids, auto: true, accounts: ids.map((id) => ({ id, servable: !unservable.includes(id) })) })) },
    modelScope: () => {
      if (unreadable) throw new Error("EACCES");
      return { order: typeof order === "function" ? order(runs) : order, auto: true, own: true, once, unusable };
    },
    resting: { load: () => ({ ...rests }), save: (now: Record<string, unknown>) => void Object.assign(rests, now) },
    log: () => {},
    conversation: () => ({
      entries: async (_query: unknown, limit = 50, cursor = 0) => {
        const all = [...entries].reverse();
        const end = cursor + limit;
        return { items: all.slice(cursor, end), next: end < all.length ? end : undefined };
      },
      live: async () => (answering ? { run: {}, attempt: 1 } : live),
      model: async () => model,
      configure: async (change: { model: typeof model; thinking?: string }) => {
        model = change.model;
        level = change.thinking ?? level;
      },
      continue: async () => {
        setTimeout(run, 1);
        return "placed" as const;
      },
      line: async (line: { text: string; data: { until?: number } }) => {
        if (line.data.until !== undefined) waited.push(line.data.until - Date.now());
        else if (line.text !== "") lines.push(line.text);
      },
    }),
  } as unknown as AccountsHost;
  const hook = (createAccountsExtension(host) as any).hooks[0].handlers;
  const api = { conversationId: "5", models: { getModel: (provider: string) => (lacks.includes(provider) ? undefined : {}) } };
  async function run(): Promise<void> {
    const taskId = ++runs;
    const now = runs;
    const answer = answers[model.provider] ?? "ok";
    tries.push(`${model.provider}/${model.modelId}${level === undefined ? "" : `:${level}`}`);
    at.push(Date.now() - started);
    if (answer === "ok") {
      live = {};
      void hook.onRunEnd({ kind: "answered", taskId }, api).then(() => finish("answered"));
      return;
    }
    if (runs >= max) return finish("still going");
    if (answer === "net" && once) {
      const ending = { conversationId: "5", taskId, settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1, maxAgentDelayMs: 1 } } };
      answering = true;
      await hook.afterResponse({ stopReason: "error", errorMessage: ERRORS.net }, ending);
      answering = false;
      if (ending.settings.retry.maxRetries === Infinity) return finish("waits in its run");
    }
    entries.push({
      id: `e${runs}`,
      kind: "pi.assistant",
      model: [{ role: "assistant", stopReason: "error", provider: model.provider, model: model.modelId, errorMessage: ERRORS[answer], timestamp: Date.now() }],
    });
    live = { runFailure: { reason: "model_error", taskId } } as unknown as LiveLike;
    const end = { conversationId: "5", kind: "unanswered", reason: "model_error", taskId: String(taskId) };
    const before = told === "before" ? tell(end) : undefined;
    const hooked = hook.onRunEnd({ kind: "unanswered", reason: "model_error", taskId }, api);
    const ended = Promise.all([before, hooked, told === "after" ? tell(end) : undefined]);
    asked.push(goesOn().asks("5"));
    if (meanwhile?.at === runs)
      setTimeout(() => meanwhile.do({ entries, pick: (provider, modelId) => void (model = { provider, modelId }) }), 300);
    if (stopAt === runs) setTimeout(() => goesOn().stop("5"), 300);
    void ended.then(() => setTimeout(() => runs === now && finish("ended"), 30));
  }
  void run();
  await vi.runAllTimersAsync();
  return { how: await over, tries, at, asked, lines, waited, goesOn: goesOn().asks("5") };
}

const FIRST = "opencode-go/deepseek-v4.1-flash";
const MISTRAL = "mistral/deepseek-v4-1-flash-1017:max";
const MISTRAL_2 = "mistral-2/deepseek-v4-1-flash-1017:max";
const LUNA = "openai/gpt-6-luna:max";

describe("an agent whose file lists its models goes on as in the CLI", () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 12) }));
  afterEach(() => void vi.useRealTimers());

  it.each(["402", "429", "missing", "400"])("%s: the next entry of the list, not the provider's other account", async (error) => {
    const { how, tries, lines } = await play({ "opencode-go": error });

    expect(tries).toEqual([FIRST, MISTRAL]);
    expect(how).toBe("answered");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("from opencode-go/deepseek-v4.1-flash to mistral/deepseek-v4-1-flash-1017");
  });

  it("takes every account an entry names before the next entry", async () => {
    const { tries } = await play({ "opencode-go": "402", mistral: "402", "mistral-2": "402" });

    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA]);
  });

  it("ends when the whole list has no credit, and only then is the agent done", async () => {
    const { how, tries, asked, goesOn, lines } = await play({ "opencode-go": "402", mistral: "402", "mistral-2": "402", openai: "402" });

    expect(how).toBe("ended");
    expect(lines[1]).toMatch(/^Switched from mistral to mistral-2: /);
    // The row's other account isn't in the list and may be free: the sentence is about the list.
    expect(lines.at(-1)).toMatch(/^Every account in the model list is resting; stopped\. mistral is /);
    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA]);
    expect(asked.slice(0, 3)).toEqual([true, true, true]);
    expect(goesOn).toBe(false);
  });

  it("goes round the list again, waiting longer each time, when no account is at fault", async () => {
    const { how, tries, at, waited } = await play({ "opencode-go": "400", mistral: "400", "mistral-2": "400", openai: "400" }, { max: 7 });

    expect(how).toBe("still going");
    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA, MISTRAL, MISTRAL_2, LUNA]);
    const waits = at.slice(1).map((time, index) => time - at[index]!);
    expect(waits.at(-1)!).toBeGreaterThan(waits[0]!);
    // Each is told before it begins, and never when there is none.
    const long = waits.filter((ms) => ms >= 1_000);
    expect(waited).toHaveLength(long.length);
    for (const [index, ms] of waited.entries()) expect(Math.abs(ms - long[index]!)).toBeLessThan(100);
  });

  it("goes on after the entry it was on, by name, when the list changes on the way", async () => {
    const three = ["mistral/m", "mistral-2/m", "openai/gpt-6-luna"];
    const { tries } = await play({ "opencode-go": "400", mistral: "400", "mistral-2": "400" }, { order: (runs) => (runs < 2 ? three : ["opencode-go-2/m", ...three]) });

    expect(tries).toEqual([FIRST, "mistral/m", "mistral-2/m", "openai/gpt-6-luna"]);
  });

  it("names the models when the same model goes on with another provider", async () => {
    const { lines } = await play({ "opencode-go": "402" }, { order: ["openai/deepseek-v4.1-flash"] });

    expect(lines[0]).toMatch(/^Switched model from opencode-go\/deepseek-v4\.1-flash to openai\/deepseek-v4\.1-flash: /);
  });

  it("tries each entry of a person's list once, without a wait, and says why every one failed", async () => {
    const all = { "opencode-go": "400", mistral: "400", "mistral-2": "400", openai: "400" };
    const { how, tries, waited, lines, goesOn } = await play(all, { once: true });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA]);
    expect(waited).toEqual([]);
    // The chat began outside the list: the sentence names the list's accounts.
    expect(lines.at(-1)).toMatch(/^No model in your list could answer\. mistral failed \(400: Invalid request: bad parameter\); mistral-2 failed \(/);
    expect(goesOn).toBe(false);
  });

  it("says so too when a person's list has one entry, and it fails", async () => {
    const { how, lines } = await play({ "opencode-go": "400" }, { once: true, order: [FIRST] });

    expect(how).toBe("ended");
    expect(lines).toEqual(["No model in your list could answer. opencode-go failed (400: Invalid request: bad parameter)."]);
  });

  it("tries no entry of a long list twice", async () => {
    const order = Array.from({ length: 40 }, (_, index) => `openai/m${index}`);
    const { how, tries } = await play({ "opencode-go": "400", openai: "400" }, { once: true, order, max: 60 });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST, ...order]);
  });

  it("asks one other endpoint of a person's list when nothing answers, then waits inside the run", async () => {
    const out = { "opencode-go": "net", mistral: "net", "mistral-2": "net", openai: "net" };
    const { how, tries, waited, lines } = await play(out, { once: true });
    const one = await play({ ...out, openai: "ok" }, { once: true, order: ["opencode-go-2/m", "openai/m"] });

    expect(how).toBe("waits in its run");
    expect(tries).toEqual([FIRST, MISTRAL]);
    expect(waited).toEqual([]);
    expect(lines.at(-1)).toBe("You're offline. Waiting for the network.");
    expect(one.tries).toEqual([FIRST, "openai/m"]);
    expect(one.how).toBe("answered");
  });

  it("skips an entry whose model this Pi does not have", async () => {
    const { tries } = await play({ "opencode-go": "402" }, { lacks: ["mistral", "mistral-2"] });

    expect(tries).toEqual([FIRST, LUNA]);
  });

  it.each(["before", "after"] as const)("goes on once when the host tells of the end itself, %s the hook", async (told) => {
    const { how, tries, lines } = await play({ "opencode-go": "402", mistral: "402" }, { told, lacks: ["mistral-2"] });

    expect(how).toBe("answered");
    expect(tries).toEqual([FIRST, MISTRAL, LUNA]);
    expect(lines).toHaveLength(2);
  });

  it("goes on with nothing when its list is empty", async () => {
    const { how, tries, goesOn } = await play({ "opencode-go": "402" }, { order: [] });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST]);
    expect(goesOn).toBe(false);
  });

  it("tries no more once it is stopped while it waits", async () => {
    const { how, tries, goesOn } = await play({ "opencode-go": "400", mistral: "400", "mistral-2": "400", openai: "400" }, { stopAt: 4 });

    expect(how).toBe("ended");
    expect(tries).toHaveLength(4);
    expect(goesOn).toBe(false);
  });

  const FAILING = { "opencode-go": "400", mistral: "400", "mistral-2": "400", openai: "400" };

  it("leaves an agent alone that answered a message while it waited", async () => {
    const { how, tries } = await play(FAILING, {
      meanwhile: { at: 4, do: ({ entries }) => void entries.push({ id: "u2", kind: "pi.user" }, { id: "a2", kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop" }] }) },
    });

    expect(how).toBe("ended");
    expect(tries).toHaveLength(4);
  });

  it("leaves an agent on the model it was given while it waited", async () => {
    const { how, tries } = await play(FAILING, { meanwhile: { at: 4, do: ({ pick }) => pick("mistral", "codestral-latest") } });

    expect(how).toBe("ended");
    expect(tries).toHaveLength(4);
  });

  it("passes over an account that can't be used, unless no other is left", async () => {
    const one = await play({ "opencode-go": "402" }, { unservable: ["mistral"] });
    const all = await play({ "opencode-go": "402" }, { unservable: ["mistral", "mistral-2", "openai"] });

    expect(one.tries).toEqual([FIRST, MISTRAL_2]);
    expect(all.tries).toEqual([FIRST, MISTRAL]);
  });

  it("says so when its list names no model of the person's accounts", async () => {
    const { how, lines } = await play({ "opencode-go": "402" }, { order: ["anthropic/claude-*", "gpt-6-luna"] });

    expect(how).toBe("ended");
    expect(lines).toEqual(["No model to go on with: anthropic/claude-*, gpt-6-luna can't be used now."]);
  });

  it("keeps a person's chat off every account outside the list, also when nothing in it can be used", async () => {
    const { how, tries, lines } = await play({ "opencode-go": "402" }, { once: true, order: [], unusable: ["openai*/gpt-6-luna:max"] });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST]);
    expect(lines).toEqual(["No model to go on with: openai*/gpt-6-luna:max can't be used now."]);
  });

  it("goes on with no account when the list can't be read", async () => {
    const { how, tries, lines } = await play({ "opencode-go": "402" }, { once: true, unreadable: true });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST]);
    expect(lines).toEqual(["No model to go on with: the list of models can't be read now."]);
  });

  it("reads a dot in a provider's name as a dot", async () => {
    const { how, tries } = await play({ "opencode-go": "402" }, { order: ["m.stral*/deepseek-v4-1-flash-1017", "openai/gpt-6-luna"] });

    expect(how).toBe("answered");
    expect(tries).toEqual([FIRST, "openai/gpt-6-luna"]);
  });
});

describe("a process that just started", () => {
  const failed = (id: string): EntryLike => ({
    id,
    kind: "pi.assistant",
    model: [{ role: "assistant", stopReason: "error", provider: "opencode-go", model: "deepseek-v4.1-flash", errorMessage: ERRORS["402"], timestamp: Date.now() }],
  });
  /** Agents "1" and "2" failed before the restart, "3" answered. */
  const start = (written: Record<string, EntryLike[]> = {}) => {
    const went: string[] = [];
    const host = {
      accounts: { groups: () => Object.entries(ROWS).map(([base, ids]) => ({ base, order: ids, auto: true, accounts: ids.map((id) => ({ id })) })) },
      modelScope: () => ({ order: LIST, auto: true, own: true }),
      log: () => {},
      conversation: (id: string) => {
        let model = { provider: "opencode-go", modelId: "deepseek-v4.1-flash" };
        return {
          entries: async () => ({ items: [...(written[id] ?? []), ...(id === "3" ? [] : [failed(`e${id}`)])] }),
          live: async () => (id === "3" ? {} : { runFailure: { reason: "model_error", taskId: `t${id}` } }),
          model: async () => model,
          configure: async (change: { model: typeof model }) => void (model = change.model),
          continue: async () => {
            went.push(id);
            return "placed" as const;
          },
          line: async ({ kind, data }: { kind: string; data: unknown }) => void (written[id] ??= []).unshift({ id: kind, kind, data }),
        };
      },
    } as unknown as AccountsHost;
    createAccountsExtension(host);
    return { host, went, goesOn: (globalThis as unknown as Record<symbol, GoesOn>)[GOES_ON]! };
  };

  it("says that an agent may go on until it has looked at every one", async () => {
    const { host, went, goesOn } = start();
    expect(goesOn.asks("1")).toBe(true);

    await recover(host, ["3"], false);
    expect(goesOn.asks("2")).toBe(true);

    await recover(host, ["1", "2", "3"]);
    expect(went.sort()).toEqual(["1", "2"]);
    expect(["1", "2", "3"].map((id) => goesOn.asks(id))).toEqual([false, false, false]);
  });

  it("does not go on with an agent stopped before it looked", async () => {
    const { host, went, goesOn } = start();
    goesOn.stop("1");
    expect(goesOn.asks("1")).toBe(false);

    await recover(host, ["1", "2", "3"]);
    expect(went).toEqual(["2"]);
  });

  it("does not start an agent again that was stopped, or whose list was used up, before the restart", async () => {
    const written: Record<string, EntryLike[]> = { "2": [{ id: "x", kind: "fallback.accounts-exhausted", data: { text: "All fallback models exhausted." } }] };
    start(written).goesOn.stop("1");
    await vi.waitFor(() => expect(written["1"]).toHaveLength(1));

    const next = start(written);
    await recover(next.host, ["1", "2", "3"]);
    expect(next.went).toEqual([]);
  });
});
