import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import createAccountsExtension, { GOES_ON, type AccountsHost, type EntryLike, type GoesOn, type LiveLike } from "./durable/index";

/** What a provider answers, by the case it plays. */
const ERRORS: Record<string, string> = {
  "402": '402: {"message":"Insufficient credits. Add more to continue."}',
  "429": '429: {"message":"Rate limit exceeded"}',
  "400": "400: Invalid request: bad parameter",
  missing: "404: The model does not exist or you do not have access to it.",
};
const LIST = ["mistral*/deepseek-v4-1-flash-1017:max", "openai*/gpt-6-luna:max"];
const ROWS: Record<string, string[]> = {
  "opencode-go": ["opencode-go", "opencode-go-2"],
  mistral: ["mistral", "mistral-2"],
  openai: ["openai"],
};

type Play = { order?: readonly string[]; lacks?: readonly string[]; max?: number; stopAt?: number };

/** One agent on opencode-go/deepseek-v4.1-flash with a list of its own; every run ends as `answers` says for its account. */
async function play(answers: Record<string, string>, { order = LIST, lacks = [], max = 9, stopAt }: Play = {}) {
  let model = { provider: "opencode-go", modelId: "deepseek-v4.1-flash" };
  let level: string | undefined;
  let runs = 0;
  let live: LiveLike = {};
  const started = Date.now();
  const tries: string[] = [];
  const at: number[] = [];
  const asked: boolean[] = [];
  const lines: string[] = [];
  const entries: EntryLike[] = [{ id: "u", kind: "pi.user" }];
  const rests: Record<string, unknown> = {};
  let finish: (how: string) => void = () => {};
  const over = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const goesOn = (): GoesOn => (globalThis as unknown as Record<symbol, GoesOn>)[GOES_ON]!;
  const host = {
    accounts: { groups: () => Object.entries(ROWS).map(([base, ids]) => ({ base, order: ids, auto: true, accounts: ids.map((id) => ({ id })) })) },
    modelScope: () => ({ order, auto: true, own: true }),
    resting: { load: () => ({ ...rests }), save: (now: Record<string, unknown>) => void Object.assign(rests, now) },
    log: () => {},
    conversation: () => ({
      entries: async () => ({ items: [...entries].reverse() }),
      live: async () => live,
      model: async () => model,
      configure: async (change: { model: typeof model; thinking?: string }) => {
        model = change.model;
        level = change.thinking ?? level;
      },
      continue: async () => {
        setTimeout(run, 1);
        return "placed" as const;
      },
      line: async (line: { text: string }) => void lines.push(line.text),
    }),
  } as unknown as AccountsHost;
  const hook = (createAccountsExtension(host) as any).hooks[0].handlers;
  const api = { conversationId: "5", models: { getModel: (provider: string) => (lacks.includes(provider) ? undefined : {}) } };
  function run(): void {
    const taskId = `t${++runs}`;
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
    entries.push({
      id: `e${runs}`,
      kind: "pi.assistant",
      model: [{ role: "assistant", stopReason: "error", provider: model.provider, model: model.modelId, errorMessage: ERRORS[answer], timestamp: Date.now() }],
    });
    live = { runFailure: { reason: "model_error", taskId } } as LiveLike;
    const ended = hook.onRunEnd({ kind: "unanswered", reason: "model_error", taskId }, api);
    asked.push(goesOn().asks("5"));
    if (stopAt === runs) setTimeout(() => goesOn().stop("5"), 300);
    void ended.then(() => setTimeout(() => runs === now && finish("ended"), 30));
  }
  run();
  await vi.runAllTimersAsync();
  return { how: await over, tries, at, asked, lines, goesOn: goesOn().asks("5") };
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
    const { how, tries, asked, goesOn } = await play({ "opencode-go": "402", mistral: "402", "mistral-2": "402", openai: "402" });

    expect(how).toBe("ended");
    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA]);
    expect(asked.slice(0, 3)).toEqual([true, true, true]);
    expect(goesOn).toBe(false);
  });

  it("goes round the list again, waiting longer each time, when no account is at fault", async () => {
    const { how, tries, at } = await play({ "opencode-go": "400", mistral: "400", "mistral-2": "400", openai: "400" }, { max: 7 });

    expect(how).toBe("still going");
    expect(tries).toEqual([FIRST, MISTRAL, MISTRAL_2, LUNA, MISTRAL, MISTRAL_2, LUNA]);
    const waits = at.slice(1).map((time, index) => time - at[index]!);
    expect(waits.at(-1)!).toBeGreaterThan(waits[0]!);
  });

  it("skips an entry whose model this Pi does not have", async () => {
    const { tries } = await play({ "opencode-go": "402" }, { lacks: ["mistral", "mistral-2"] });

    expect(tries).toEqual([FIRST, LUNA]);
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
});
