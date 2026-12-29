/**
 * A host whose providers are THINGS, not rows: Pi Roam.
 *
 * Measured in a throwaway sandbox on 2026-12-23 (pinned build 202612210324):
 * Roam composes each kept models.json entry into a pi-ai model whose `provider`
 * is the provider TYPE ("compatible"), while the conversation's configured model
 * names the model provider's own thing id (a UUIDv5). The account document, in
 * turn, names providers the way the person knows them ("fake", "fake-2") — the
 * models.json entry names.
 *
 * So on Roam the failed assistant message cannot say WHICH account failed, and
 * `configure()` cannot be given an account id: the host has to translate, and
 * these tests pin that translation.
 */
import { describe, expect, it } from "vitest";

import createAccountsExtension, {
  SWITCH_LINE_KIND,
  type AccountGroup,
  type AccountsHost,
  type ChatLine,
  type ConversationHost,
  type EntryLike,
  type LiveLike,
  type RunEndSignal,
} from "./durable/index";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MODEL_ID = "sandbox-fake";
/** The pi-ai provider TYPE every kept compatible entry's models carry on Roam. */
const TYPE = "compatible";
/** The model provider things' ids, as the sandbox's Pi made them (uuidV5). */
const IDS: Record<string, string> = {
  fake: "f691b9ac-1c52-59be-b30b-ca389fd2c632",
  "fake-2": "25da1001-ceb5-558a-899c-fb1954f0e303",
};
const NAMES: Record<string, string> = Object.fromEntries(Object.entries(IDS).map(([name, id]) => [id, name]));
const QUOTA = '402: {"type":"insufficient_quota","message":"usage limit reached · resets 5pm (UTC)"}';

class RoamConversation implements ConversationHost {
  entriesList: EntryLike[] = [{ id: "user-1", kind: "pi.user", model: [{ role: "user", content: "hello" }] }];
  liveState: LiveLike = {};
  /** The conversation's configured model: a model provider THING, with the model id. */
  modelRef = { provider: IDS.fake!, modelId: MODEL_ID };
  lines: ChatLine[] = [];
  configured: Array<{ provider: string; modelId: string }> = [];
  continues: string[] = [];
  private nextId = 1;

  async entries(query?: { order?: "ascending" | "descending" }, limit = 50): Promise<{ items: readonly EntryLike[] }> {
    const ordered = query?.order === "descending" ? [...this.entriesList].reverse() : [...this.entriesList];
    return { items: ordered.slice(0, limit) };
  }
  async live(): Promise<LiveLike> {
    return this.liveState;
  }
  async model(): Promise<{ provider: string; modelId: string }> {
    return { ...this.modelRef };
  }
  async configure(change: { model: { provider: string; modelId: string } }): Promise<void> {
    this.configured.push({ ...change.model });
    this.modelRef = { ...change.model };
  }
  async continue(requestId: string): Promise<"placed"> {
    this.continues.push(requestId);
    this.liveState = { run: { taskId: "run-" + requestId } };
    return "placed";
  }
  async line(line: ChatLine): Promise<void> {
    this.lines.push(line);
    this.entriesList.push({ id: "line-" + this.nextId++, kind: line.kind, data: line.data });
  }

  /** A run that ended in model_error, exactly as Roam writes it: the message names the TYPE. */
  failRun(providerId: string, errorMessage: string, taskId: string, modelId = MODEL_ID, type = TYPE): RunEndSignal {
    const entry: EntryLike = {
      id: "assistant-" + taskId,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          provider: type,
          api: "openai-completions",
          model: modelId,
          stopReason: "error",
          timestamp: NOW,
          errorMessage,
          content: [],
        },
      ],
    };
    this.entriesList.push(entry);
    this.liveState = { runFailure: { taskId, reason: "model_error", detail: errorMessage, first: "user-1" } };
    this.modelRef = { provider: providerId, modelId };
    return { conversationId: "c1", kind: "unanswered", reason: "model_error", detail: errorMessage, taskId, last: entry.id };
  }
}

class RoamHost implements AccountsHost {
  groups: AccountGroup[] = [
    {
      base: "fake",
      order: ["fake", "fake-2"],
      auto: true,
      accounts: [{ id: "fake" }, { id: "fake-2" }],
    },
  ];
  conversationState = new RoamConversation();
  restingStore: Record<string, number> = {};
  logs: string[] = [];
  /** The host's translation, which is what Roam can do and a row-keyed host cannot: */
  readonly accounts = {
    groups: () => this.groups,
    /** The account a conversation's configured model belongs to, by the thing's name. */
    accountOf: (model: { provider?: string }) => (model.provider === undefined ? undefined : NAMES[model.provider]),
    /** The model to configure for one of the document's accounts. */
    modelFor: (account: string, modelId: string) =>
      IDS[account] === undefined ? undefined : { provider: IDS[account]!, modelId },
  };
  readonly resting = {
    load: () => ({ ...this.restingStore }),
    save: (resting: Record<string, number>) => {
      this.restingStore = { ...resting };
    },
  };
  readonly now = () => NOW;
  conversation(): RoamConversation {
    return this.conversationState;
  }
  log(message: string): void {
    this.logs.push(message);
  }
}

function hookOf(extension: { hooks?: ReadonlyArray<{ handlers: Record<string, unknown> }> }): (
  end: Record<string, unknown>,
  api: { conversationId: string },
  context?: unknown,
) => Promise<void> {
  const hook = extension.hooks?.[0]?.handlers?.onRunEnd;
  if (typeof hook !== "function") throw new Error("extension has no onRunEnd hook");
  return hook as never;
}

async function fire(host: RoamHost, extension: ReturnType<typeof createAccountsExtension>, signal: RunEndSignal): Promise<void> {
  const end =
    signal.kind === "answered"
      ? { kind: "answered", reason: signal.reason, taskId: signal.taskId, last: signal.last }
      : { kind: "unanswered", reason: signal.reason, detail: signal.detail, taskId: signal.taskId, last: signal.last };
  await hookOf(extension)(end, { conversationId: String(signal.conversationId) }, {});
}

function setup(): { host: RoamHost; conv: RoamConversation; ext: ReturnType<typeof createAccountsExtension> } {
  const host = new RoamHost();
  return { host, conv: host.conversationState, ext: createAccountsExtension(host) };
}

describe("a host whose providers are things (Pi Roam)", () => {
  it("moves the chat to the next account of the same model, by the host's translation", async () => {
    const { host, conv, ext } = setup();

    await fire(host, ext, conv.failRun(IDS.fake!, QUOTA, "t1"));

    // The model id is the failed one, unchanged: no model was crossed.
    expect(conv.configured).toEqual([{ provider: IDS["fake-2"]!, modelId: MODEL_ID }]);
    expect(conv.continues).toEqual(["fallback-continue:t1"]);
    expect(conv.lines).toHaveLength(1);
    const line = conv.lines[0]!;
    expect(line.kind).toBe(SWITCH_LINE_KIND);
    // The line names what the PERSON sees, never a thing id.
    expect(line.data).toMatchObject({ from: "fake", to: "fake-2", why: "credit" });
    expect(line.text).toContain("fake-2");
    expect(line.text).not.toContain(IDS["fake-2"]!);
    // The failed account rests, so the next failure of this turn is not asked of
    // it — and the rest carries its reason, because a chat line and a panel have
    // to say WHY without the error text (2026-12-23).
    expect(host.restingStore.fake).toMatchObject({ why: "credit" });
    expect((host.restingStore.fake as unknown as { until: number }).until).toBeGreaterThan(NOW);
  });

  it("leaves the chat alone when the person picked another model after the failure", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun(IDS.fake!, QUOTA, "t1");
    // The person's pick, in the window before the hook acts: another model id.
    conv.modelRef = { provider: IDS["fake-2"]!, modelId: "another-model" };

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
  });

  it("says nothing and moves nothing when the host cannot translate an account", async () => {
    const { host, conv, ext } = setup();
    host.groups = [
      { base: "fake", order: ["fake", "ghost"], auto: true, accounts: [{ id: "fake" }, { id: "ghost" }] },
    ];

    await fire(host, ext, conv.failRun(IDS.fake!, QUOTA, "t1"));

    // "ghost" is no model provider of this Pi: configuring it would configure
    // nothing, so the walk stops without configuring, continuing or claiming a
    // switch (the person still has the failed turn's own error — that is the
    // half's rule for "no candidate could be configured"), and the log says why.
    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
    expect(host.logs.join("\n")).toContain("ghost is no model provider here");
  });

  it("asks the first account when the second runs out and the type spells the first", async () => {
    // A built-in provider's type is its first account's id: "anthropic-2" ran out,
    // its message said "anthropic", and the half closed the turn with "Every
    // anthropic account failed" (measured in a sandbox, 2026-12-23).
    const { host, conv, ext } = setup();

    await fire(host, ext, conv.failRun(IDS["fake-2"]!, "400 bad request", "t1", MODEL_ID, "fake"));

    expect(conv.configured).toEqual([{ provider: IDS.fake!, modelId: MODEL_ID }]);
    expect(conv.lines.map((line) => line.kind)).toEqual([SWITCH_LINE_KIND]);

    // Then the first fails as well: each is named with its own answer, and it ends.
    await fire(host, ext, conv.failRun(IDS.fake!, "400 other request", "t2", MODEL_ID, "fake"));

    expect(conv.configured).toHaveLength(1);
    expect(conv.lines).toHaveLength(2);
    expect(conv.lines[1]!.data).toMatchObject({
      accounts: [
        { account: "fake", reason: "400 other request" },
        { account: "fake-2", reason: "400 bad request" },
      ],
    });
  });

  it("submits no continue on an account the chat did not take, and says no switch", async () => {
    const { host, conv, ext } = setup();
    conv.configure = () => Promise.reject(new Error("the chat did not take the model within 10 s"));

    await fire(host, ext, conv.failRun(IDS.fake!, QUOTA, "t1"));

    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
  });

  it("ends the rest of an account that answered, by its account and not its thing id", async () => {
    const { host, conv, ext } = setup();
    host.restingStore = { fake: NOW + 60_000, "fake-2": NOW + 60_000 };
    conv.modelRef = { provider: IDS["fake-2"]!, modelId: MODEL_ID };

    await fire(host, ext, { conversationId: "c1", kind: "answered", reason: "stop", taskId: "t1" });

    expect(Object.keys(host.restingStore)).toEqual(["fake"]);
  });

  it("keeps the type-named message from being read as an account (the sandbox's failure)", async () => {
    // Red before the fix: with no translation the half took message.provider
    // ("compatible") for the account, found no row for it and did nothing.
    const { host, conv, ext } = setup();
    const signal = conv.failRun(IDS.fake!, QUOTA, "t1");
    expect((signal as { detail?: string }).detail).toBe(QUOTA);

    await fire(host, ext, signal);

    expect(conv.configured.every((change) => change.provider !== TYPE)).toBe(true);
  });
});
