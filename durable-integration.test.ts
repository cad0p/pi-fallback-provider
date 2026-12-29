import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import createAccountsExtension, {
  MODEL_SWITCH_LINE_KIND,
  recover,
  RESTING_LINE_KIND,
  SWITCH_LINE_KIND,
  UNREACHABLE_LINE_KIND,
} from "./durable/index";

const require = createRequire(process.cwd() + "/package.json");

let piDurable: any;
let piAi: any;
let piAiRoot: any;
let chord: any;
let transformMessages: any;

async function loadPiAi110(): Promise<{ models: any; root: any; transform: any; chord: any }> {
  const durableEntry = require.resolve("@earendil-works/pi-durable");
  const ns = join(dirname(durableEntry), "..", "..");
  const models = await import(pathToFileURL(join(ns, "pi-ai", "dist", "models.js")).href);
  const root = await import(pathToFileURL(join(ns, "pi-ai", "dist", "index.js")).href);
  const transform = await import(pathToFileURL(join(ns, "pi-ai", "dist", "api", "transform-messages.js")).href);
  const chordContext = await import(pathToFileURL(join(ns, "chord", "dist", "context", "index.js")).href);
  return { models, root, transform, chord: chordContext };
}

const MODEL_ID = "claude-sonnet-4";
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const CTX = { get context() { return chord.BACKGROUND_CONTEXT; } };

beforeAll(async () => {
  piDurable = await import("@earendil-works/pi-durable");
  const loaded = await loadPiAi110();
  piAi = loaded.models;
  piAiRoot = loaded.root;
  transformMessages = loaded.transform.transformMessages;
  chord = loaded.chord;
});

afterAll(() => {
  // nothing to tear down
});

function modelFor(provider: string, id: string = MODEL_ID): any {
  return {
    id,
    name: id,
    provider,
    api: "anthropic-messages",
    baseUrl: "http://localhost:1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1000,
  };
}

function assistantMessage(provider: string, stopReason: string, errorMessage?: string, text?: string): any {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "anthropic-messages",
    provider,
    model: MODEL_ID,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: Date.now(),
  };
}

type FakeCall = { provider: string; messages: any[]; model: any };
type Reply = { stopReason: "stop" | "error" | "aborted"; errorMessage?: string; text?: string } | "pending";

function fakeProvider(
  provider: string,
  calls: FakeCall[],
  reply: (callIndex: number) => Reply,
  modelId: string = MODEL_ID,
): any {
  const model = modelFor(provider, modelId);
  let callIndex = 0;
  const stream = (requestModel: any, context: any, options: any) => {
    const index = callIndex++;
    calls.push({ provider, messages: context.messages, model: requestModel });
    const eventStream = piAiRoot.createAssistantMessageEventStream();
    const respond = (value: Reply) => {
      if (value === "pending") return;
      const message =
        value.stopReason === "stop"
          ? assistantMessage(provider, "stop", undefined, value.text ?? "done")
          : assistantMessage(provider, value.stopReason, value.errorMessage ?? "error");
      if (value.stopReason === "stop") eventStream.push({ type: "done", reason: "stop", message });
      else eventStream.push({ type: "error", reason: value.stopReason, error: message });
      eventStream.end(message);
    };
    const value = reply(index);
    if (value === "pending") {
      const abort = () => {
        const message = assistantMessage(provider, "aborted");
        eventStream.push({ type: "error", reason: "aborted", error: message });
        eventStream.end(message);
      };
      if (options?.signal?.aborted) abort();
      else options?.signal?.addEventListener("abort", abort, { once: true });
    } else {
      queueMicrotask(() => respond(value));
    }
    return eventStream;
  };
  return {
    id: provider,
    name: provider,
    baseUrl: "http://localhost:1",
    auth: {
      apiKey: {
        name: provider + " key",
        resolve: async () => ({ auth: { apiKey: "test-key" } }),
      },
    },
    getModels: () => [model],
    stream,
    streamSimple: stream,
  };
}

type ProviderReply = (callIndex: number) => Reply;

/** A MemoryStorage that survives close, so one test can reopen the same storage as a restart. */
function reopenable(storage: any): any {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === "close") return async () => {};
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type WorldOptions = {
  providers: Record<string, ProviderReply>;
  settings?: any;
  installExtension?: boolean;
  storage?: any;
  groups?: any[];
  now?: () => number;
  restingStore?: Record<string, number>;
  /** The person's ordered model scope, as the host reads it (absent = off). */
  modelsOrder?: { order: readonly string[]; auto?: boolean };
  /** The model id each fake provider serves (default MODEL_ID). */
  modelIds?: Record<string, string>;
};

type World = {
  harness: any;
  storage: any;
  registry: any;
  root: any;
  calls: FakeCall[];
  host: any;
  restingStore: Record<string, number>;
  logs: string[];
  entries(): Promise<any[]>;
  live(): Promise<any>;
  agentModel(): Promise<any>;
  waitFor(check: () => boolean | Promise<boolean>, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

async function openWorld(options: WorldOptions): Promise<World> {
  const calls: FakeCall[] = [];
  const models = piAi.createModels();
  for (const [provider, reply] of Object.entries(options.providers)) {
    models.setProvider(fakeProvider(provider, calls, reply, options.modelIds?.[provider] ?? MODEL_ID));
  }
  const registry = piDurable.createRegistry();
  const storage = options.storage ?? new piDurable.MemoryStorage();
  const restingStore: Record<string, number> = options.restingStore ?? {};
  const logs: string[] = [];
  const groups = options.groups ?? [
    {
      base: "anthropic",
      order: ["anthropic", "anthropic-2"],
      auto: true,
      accounts: [{ id: "anthropic" }, { id: "anthropic-2" }],
    },
  ];
  let harness: any;
  const host: any = {
    accounts: { groups: () => groups },
    modelScope: () => options.modelsOrder,
    conversation: async (id: any) => {
      const conversation = await harness.conversation(Number(id), chord.BACKGROUND_CONTEXT);
      if (!conversation) return undefined;
      return {
        entries: (query: any, limit = 50, cursor: any) =>
          conversation.entries(query ?? { order: "descending" }, limit, cursor, chord.BACKGROUND_CONTEXT),
        live: async () => {
          const live = await harness.snapshot(piDurable.LiveDoc, conversation.id, chord.BACKGROUND_CONTEXT);
          return live ? { run: live.run, runFailure: live.runFailure, attempt: live.generation?.attempt } : undefined;
        },
        model: async () => {
          const agent = await harness.snapshot(piDurable.AgentDoc, conversation.id, chord.BACKGROUND_CONTEXT);
          return agent?.model;
        },
        configure: (change: any) =>
          conversation.configure({ model: change.model }, chord.BACKGROUND_CONTEXT),
        continue: async (requestId: string) => {
          try {
            await conversation.submit({ type: "continue", requestId }, chord.BACKGROUND_CONTEXT);
            return "placed";
          } catch (error: any) {
            if (error?.constructor?.name === "ConversationBusy" || error?.name === "ConversationBusy") return "busy";
            throw error;
          }
        },
        line: async (line: any) => {
          await conversation.submit(
            { type: "write", requestId: line.requestId, entry: { kind: line.kind, data: line.data } },
            chord.BACKGROUND_CONTEXT,
          );
        },
      };
    },
    resting: {
      load: () => ({ ...restingStore }),
      save: (resting: Record<string, number>) => {
        for (const key of Object.keys(restingStore)) delete restingStore[key];
        Object.assign(restingStore, resting);
      },
    },
    now: options.now ?? (() => NOW),
    log: (message: string) => logs.push(message),
  };
  const extension = createAccountsExtension(host);
  if (options.installExtension !== false) registry.install(extension);
  harness = await piDurable.Harness.open(
    storage,
    {
      models,
      registry,
      onReport: (report: any) => logs.push("report: " + JSON.stringify(report).slice(0, 800)),
      ...(options.settings ? { settings: options.settings } : {}),
    },
    chord.BACKGROUND_CONTEXT,
  );
  const root = await harness.root(chord.BACKGROUND_CONTEXT, {
    agent: { model: { provider: "anthropic", modelId: MODEL_ID } },
  });
  const world: World = {
    harness,
    storage,
    registry,
    root,
    calls,
    host,
    restingStore,
    logs,
    entries: async () => {
      const page = await root.entries({ order: "ascending" }, 200, undefined, chord.BACKGROUND_CONTEXT);
      return page.items;
    },
    live: async () => harness.snapshot(piDurable.LiveDoc, root.id, chord.BACKGROUND_CONTEXT),
    agentModel: async () => {
      const agent = await harness.snapshot(piDurable.AgentDoc, root.id, chord.BACKGROUND_CONTEXT);
      return agent?.model;
    },
    waitFor: async (check, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await check()) return;
        if (Date.now() > deadline) throw new Error("timed out waiting for condition; logs=" + logs.join(" | "));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    close: async () => {
      await harness.close(chord.BACKGROUND_CONTEXT);
    },
  };
  return world;
}

function lineEntries(entries: any[], kind: string): any[] {
  return entries.filter((entry) => entry.kind === kind);
}

describe("durable account switching against real pi-durable and a fake provider", () => {
  it("switches on a limit error, continues, answers, and keeps the failed attempt out of model context", async () => {
    const world = await openWorld({
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "You've hit your limit · resets 5pm (UTC)" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.status).toBe("unanswered");
      expect(settled.reason).toBe("model_error");

      await world.waitFor(async () => {
        const entries = await world.entries();
        return entries.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "stop");
      });

      const entries = await world.entries();
      expect(entries.map((entry) => entry.kind)).toEqual([
        "pi.user",
        "pi.assistant",
        SWITCH_LINE_KIND,
        "pi.assistant",
      ]);
      const switchLines = lineEntries(entries, SWITCH_LINE_KIND);
      expect(switchLines).toHaveLength(1);
      expect(switchLines[0].data).toMatchObject({
        from: "anthropic",
        to: "anthropic-2",
        why: "limit",
      });
      expect(switchLines[0].data.text).toContain("from anthropic to anthropic-2");
      expect(switchLines[0].data.text).toContain("reached its usage limit");
      expect(switchLines[0].model).toBeUndefined();
      expect((await world.agentModel())?.provider).toBe("anthropic-2");
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic-2"]);

      // The next request's transcript carries the user message only: pi-ai's
      // transformMessages drops the failed error attempt, and continue injects
      // no user message.
      const second = world.calls[1];
      expect(second.messages.filter((message) => message.role === "user")).toHaveLength(1);
      const transformed = transformMessages(second.messages, second.model);
      expect(transformed.some((message: any) => message.role === "assistant" && message.stopReason === "error")).toBe(false);
      expect(transformed.map((message: any) => message.role)).toEqual(["user"]);
      // The rest carries why it happened (2026-12-23): a panel and this half
      // after a restart say the reason without the error text in hand.
      expect(world.restingStore["anthropic"]).toMatchObject({ until: Date.UTC(2026, 11, 22, 17, 0, 0), why: "limit" });
    } finally {
      await world.close();
    }
  });

  it("lets pi-durable retry a transient error before any switch", async () => {
    const world = await openWorld({
      providers: {
        anthropic: (callIndex) =>
          callIndex === 0
            ? { stopReason: "error", errorMessage: "429 Too Many Requests: rate limit reached" }
            : { stopReason: "stop", text: "answered after retry" },
        "anthropic-2": () => ({ stopReason: "stop", text: "wrong account" }),
      },
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 } },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.status).toBe("done");
      const entries = await world.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(0);
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic"]);
      expect((await world.agentModel())?.provider).toBe("anthropic");
    } finally {
      await world.close();
    }
  });

  it("switches after pi-durable exhausts its retries on a limit error", async () => {
    const world = await openWorld({
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "429 Too Many Requests: rate limit reached" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 } },
    });
    try {
      await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      await world.waitFor(async () => {
        const entries = await world.entries();
        return entries.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "stop");
      });
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic", "anthropic-2"]);
      const entries = await world.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(1);
      expect(lineEntries(entries, SWITCH_LINE_KIND)[0].data).toMatchObject({ why: "limit" });
    } finally {
      await world.close();
    }
  });

  it("a person's stop (abort) never triggers a switch", async () => {
    const world = await openWorld({
      providers: {
        anthropic: () => "pending",
        "anthropic-2": () => ({ stopReason: "stop", text: "wrong account" }),
      },
    });
    try {
      await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      await world.waitFor(async () => {
        const live = await world.live();
        return live?.run !== undefined && world.calls.length > 0;
      });
      await world.root.abort(chord.BACKGROUND_CONTEXT);
      await world.root.waitForIdle(chord.BACKGROUND_CONTEXT);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const entries = await world.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(0);
      expect(lineEntries(entries, RESTING_LINE_KIND)).toHaveLength(0);
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic"]);
      expect((await world.agentModel())?.provider).toBe("anthropic");
      expect((await world.live())?.runFailure?.reason).toBe("aborted");
    } finally {
      await world.close();
    }
  });

  it("switches on a bad request or the provider's own 502, once, and says it as a provider error", async () => {
    // NOT a bare network failure: that is transport and holds (owner ruling
    // 2026-12-23). A provider that ANSWERS 502 is answering, so it switches.
    // The CLI's rule (owner ruling 2026-12-22): any error pi settles on moves the
    // run. The one-round limit is what stops a repeated error: anthropic-2 is the
    // only other account, it is tried once, and the turn ends there.
    // A NETWORK failure is no longer in this list: it holds when every account is
    // behind the endpoint that did not answer (owner ruling 2026-12-23), which is
    // this row, and "a provider that cannot be reached" covers it.
    for (const errorMessage of [
      "400 invalid_request_error: messages: text content blocks must be non-empty",
      "502 Bad Gateway",
    ]) {
      const world = await openWorld({
        providers: {
          anthropic: () => ({ stopReason: "error", errorMessage }),
          "anthropic-2": () => ({ stopReason: "error", errorMessage }),
        },
        settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
      });
      try {
        const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
        const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
        expect(settled.reason).toBe("model_error");
        await new Promise((resolve) => setTimeout(resolve, 120));
        const entries = await world.entries();
        expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(1);
        expect(lineEntries(entries, SWITCH_LINE_KIND)[0].data.text).toContain("a provider error");
        expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic-2"]);
        expect((await world.agentModel())?.provider).toBe("anthropic-2");
      } finally {
        await world.close();
      }
    }
  });

  it("waits inside the same run when the provider cannot be reached, says so once, and goes on by itself", async () => {
    // The relay's own reachability sentence (pc-tenant #5118), behind pi's status
    // prefix. A dead endpoint is nobody's account: no rest, no switch, one line.
    const world = await openWorld({
      providers: {
        anthropic: (index) =>
          index < 4
            ? {
                stopReason: "error",
                errorMessage: "502 Couldn't reach Anthropic: no answer after 5 seconds. Pick another model, or try again later.",
              }
            : { stopReason: "stop", text: "back" },
        "anthropic-2": () => ({ stopReason: "stop", text: "should never be asked" }),
      },
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      // pi's own retry is spent: the run still lives, asleep in pi-durable's retry.
      await world.waitFor(async () => lineEntries(await world.entries(), UNREACHABLE_LINE_KIND).length === 1);
      expect((await world.live())?.run).toBeDefined();
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.status).toBe("done");
      const entries = await world.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(0);
      expect(lineEntries(entries, UNREACHABLE_LINE_KIND)).toHaveLength(1);
      expect(lineEntries(entries, UNREACHABLE_LINE_KIND)[0]!.data).toMatchObject({ waiting: true });
      expect(world.calls.map((call) => call.provider)).toEqual(Array(5).fill("anthropic"));
      expect((await world.agentModel())?.provider).toBe("anthropic");
      expect(world.restingStore).toEqual({});
    } finally {
      await world.close();
    }
  }, 30_000);

  it("gives a hiccup after an outage pi's own retries, and no more than those", async () => {
    const world = await openWorld({
      providers: {
        anthropic: (index) => ({
          stopReason: "error",
          errorMessage: index < 3 ? "502 Couldn't reach Anthropic: the connection could not be opened." : "529 overloaded",
        }),
      },
      groups: [{ base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] }],
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.reason).toBe("model_error");
      // Three tries of the outage, the hiccup, and its one retry.
      expect(world.calls).toHaveLength(5);
    } finally {
      await world.close();
    }
  }, 30_000);

  it("ends the run when the provider refuses after an outage", async () => {
    const world = await openWorld({
      providers: {
        anthropic: (index) => ({
          stopReason: "error",
          errorMessage: index === 0 ? "502 Couldn't reach Anthropic: the connection could not be opened." : "401 invalid x-api-key",
        }),
      },
      groups: [{ base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] }],
      settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.reason).toBe("model_error");
      expect(world.calls).toHaveLength(2);
    } finally {
      await world.close();
    }
  }, 30_000);

  it("stops with a clear line when every account is resting and does not loop", async () => {
    const world = await openWorld({
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "You've hit your limit · resets 5pm (UTC)" }),
        "anthropic-2": () => ({ stopReason: "error", errorMessage: "You've hit your limit · resets 5pm (UTC)" }),
      },
      settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      await submission.wait(chord.BACKGROUND_CONTEXT);
      await world.waitFor(async () => {
        const entries = await world.entries();
        return lineEntries(entries, RESTING_LINE_KIND).length === 1;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const entries = await world.entries();
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic-2"]);
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(1);
      const resting = lineEntries(entries, RESTING_LINE_KIND);
      expect(resting).toHaveLength(1);
      expect(resting[0].data.base).toBe("anthropic");
      expect(resting[0].data.accounts.map((entry: any) => entry.account).sort()).toEqual(["anthropic", "anthropic-2"]);
      expect((await world.agentModel())?.provider).toBe("anthropic-2");
      // No further run was started after the all-resting stop.
      expect((await world.live())?.run).toBeUndefined();
    } finally {
      await world.close();
    }
  });

  it("a restart does not lose the switch when the crash happened before the hook ran", async () => {
    const storage = reopenable(new piDurable.MemoryStorage());
    // First process: the extension is not installed, so the run fails and no continue is submitted.
    const first = await openWorld({
      storage,
      installExtension: false,
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "quota exceeded" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
      settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
    });
    let rootId: number;
    try {
      const submission = await first.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.reason).toBe("model_error");
      rootId = first.root.id;
      expect(lineEntries(await first.entries(), SWITCH_LINE_KIND)).toHaveLength(0);
    } finally {
      await first.close();
    }

    // Second process: same storage, extension installed; recover finds the committed model_error.
    const second = await openWorld({
      storage,
      // The clock the failed message was written by: a failure dated days from now is an old one.
      now: () => Date.now(),
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "quota exceeded" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
      settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
    });
    try {
      await recover(second.host, [rootId]);
      await second.waitFor(async () => {
        const entries = await second.entries();
        return entries.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "stop");
      });
      const entries = await second.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(1);
      expect(second.calls.map((call) => call.provider)).toEqual(["anthropic-2"]);
      expect((await second.agentModel())?.provider).toBe("anthropic-2");
    } finally {
      await second.close();
    }
  });

  it("a restart does not double the continue or the line after a switch", async () => {
    const storage = reopenable(new piDurable.MemoryStorage());
    const first = await openWorld({
      storage,
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "quota exceeded" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
      settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
    });
    let rootId: number;
    try {
      await first.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      await first.waitFor(async () => {
        const entries = await first.entries();
        return entries.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "stop");
      });
      rootId = first.root.id;
    } finally {
      await first.close();
    }

    const second = await openWorld({
      storage,
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: "quota exceeded" }),
        "anthropic-2": () => ({ stopReason: "stop", text: "hello from account 2" }),
      },
      settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
    });
    try {
      await recover(second.host, [rootId]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const entries = await second.entries();
      expect(lineEntries(entries, SWITCH_LINE_KIND)).toHaveLength(1);
      expect(second.calls).toHaveLength(0);
      // Submitting the same continue request id again returns the original submission, never a second run.
      const conversation = await second.harness.conversation(rootId, chord.BACKGROUND_CONTEXT);
      const switchLine = lineEntries(entries, SWITCH_LINE_KIND)[0];
      const failedTaskId = switchLine.data.taskId;
      expect(typeof failedTaskId).toBe("string");
      await conversation.submit(
        { type: "continue", requestId: "fallback-continue:" + failedTaskId },
        chord.BACKGROUND_CONTEXT,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(second.calls).toHaveLength(0);
    } finally {
      await second.close();
    }
  });
});

describe("durable model fallback against real pi-durable", () => {
  const LIMIT = "You've hit your limit · resets 5pm (UTC)";
  const ROWS = [
    {
      base: "anthropic",
      order: ["anthropic", "anthropic-2"],
      auto: true,
      accounts: [{ id: "anthropic" }, { id: "anthropic-2" }],
    },
    { base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] },
  ];

  it("goes on with the next model of the person's list, says which model and why, and leaves a new chat on the default", async () => {
    const world = await openWorld({
      providers: {
        anthropic: () => ({ stopReason: "error", errorMessage: LIMIT }),
        "anthropic-2": () => ({ stopReason: "error", errorMessage: LIMIT }),
        "openai-codex": () => ({ stopReason: "stop", text: "hello from the next model" }),
      },
      modelIds: { "openai-codex": "gpt-5.1-codex" },
      groups: ROWS,
      modelsOrder: { order: ["anthropic/" + MODEL_ID, "openai-codex/gpt-5.1-codex"], auto: true },
    });
    try {
      const submission = await world.root.submit({ type: "input", content: "hi" }, chord.BACKGROUND_CONTEXT);
      const settled = await submission.wait(chord.BACKGROUND_CONTEXT);
      expect(settled.status).toBe("unanswered");

      await world.waitFor(async () => {
        const entries = await world.entries();
        return entries.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "stop");
      });

      const entries = await world.entries();
      expect(entries.map((entry) => entry.kind)).toEqual([
        "pi.user",
        "pi.assistant",
        SWITCH_LINE_KIND,
        "pi.assistant",
        MODEL_SWITCH_LINE_KIND,
        "pi.assistant",
      ]);
      const modelLines = lineEntries(entries, MODEL_SWITCH_LINE_KIND);
      expect(modelLines).toHaveLength(1);
      expect(modelLines[0].data).toMatchObject({
        from: "anthropic/" + MODEL_ID,
        to: "openai-codex/gpt-5.1-codex",
        toProvider: "openai-codex",
        why: "limit",
      });
      expect(modelLines[0].data.text).toContain("Switched model from anthropic/" + MODEL_ID + " to openai-codex/gpt-5.1-codex");
      expect(modelLines[0].model).toBeUndefined();
      // WHAT THE COMPOSER READS: the conversation's own agent model is the one the run went on with.
      expect(await world.agentModel()).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
      // And the run really went there: the last request was made for that model.
      expect(world.calls.map((call) => call.provider)).toEqual(["anthropic", "anthropic-2", "openai-codex"]);
      expect(world.calls.at(-1)!.model.id).toBe("gpt-5.1-codex");

      // A new chat is NOT moved: the switch configured this conversation and nothing else.
      const fresh = await world.harness.createConversation({ ownership: "session" as any }, chord.BACKGROUND_CONTEXT);
      const freshAgent = await world.harness.snapshot(piDurable.AgentDoc, fresh.id, chord.BACKGROUND_CONTEXT);
      expect(freshAgent?.model).not.toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
    } finally {
      await world.close();
    }
  });
});

