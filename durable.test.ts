import { describe, expect, it } from "vitest";

import createAccountsExtension, {
  AUTO_OFF_LINE_KIND,
  EXHAUSTED_LINE_KIND,
  MODEL_SWITCH_LINE_KIND,
  NAME,
  RESTING_LINE_KIND,
  SWITCH_LINE_KIND,
  UNREACHABLE_LINE_KIND,
  handleRunEnd,
  recover,
  saysModelMoved,
  type AccountGroup,
  type AccountsHost,
  type ChatLine,
  type ConversationHost,
  type EntryLike,
  type LiveLike,
  type RunEndSignal,
} from "./durable/index";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MODEL_ID = "claude-sonnet-4";

/** The time one account rests until, whichever shape the store keeps: a bare
 * epoch (a store written before the reason traveled with the rest) or the entry
 * that carries it. */
function restAt(host: { restingStore: Record<string, unknown> }, account: string): number | undefined {
  const stored = host.restingStore?.[account];
  if (typeof stored === "number") return stored;
  const until = (stored as { until?: unknown } | undefined)?.until;
  return typeof until === "number" ? until : undefined;
}

type AssistantLike = {
  role: "assistant";
  provider: string;
  model: string;
  stopReason: string;
  errorMessage?: string;
  timestamp?: number;
  content: Array<{ type: "text"; text: string }>;
};

function assistantMessage(provider: string, model: string, stopReason: string, errorMessage?: string): AssistantLike {
  const message: AssistantLike = {
    role: "assistant",
    provider,
    model,
    stopReason,
    timestamp: NOW,
    content: stopReason === "stop" ? [{ type: "text", text: "done" }] : [],
  };
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return message;
}

class FakeConversation implements ConversationHost {
  entriesList: EntryLike[] = [];
  liveState: LiveLike = {};
  modelRef: { provider: string; modelId: string } = { provider: "anthropic", modelId: MODEL_ID };
  lines: ChatLine[] = [];
  continues: Array<{ requestId: string; status: string }> = [];
  configured: Array<{ provider: string; modelId: string; thinking?: string }> = [];
  lineByRequest = new Map<string, ChatLine>();
  continueByRequest = new Map<string, string>();
  configureError: Error | undefined;
  private nextId = 1;

  constructor() {
    this.entriesList.push({
      id: "user-1",
      kind: "pi.user",
      model: [{ role: "user", content: "hello" }],
    });
  }

  async entries(query?: { order?: "ascending" | "descending" }, limit = 50): Promise<{ items: EntryLike[] }> {
    const ordered = query?.order === "descending" ? [...this.entriesList].reverse() : [...this.entriesList];
    return { items: ordered.slice(0, limit) };
  }

  async live(): Promise<LiveLike> {
    return this.liveState;
  }

  async model(): Promise<{ provider: string; modelId: string }> {
    return { ...this.modelRef };
  }

  async configure(change: { model: { provider: string; modelId: string }; thinking?: string }): Promise<void> {
    if (this.configureError) throw this.configureError;
    this.configured.push({ ...change.model, ...(change.thinking === undefined ? {} : { thinking: change.thinking }) });
    this.modelRef = { ...change.model };
  }

  async continue(requestId: string): Promise<"placed" | "duplicate" | "busy"> {
    const existing = this.continueByRequest.get(requestId);
    if (existing !== undefined) return "duplicate";
    if (this.liveState.run !== undefined) return "busy";
    this.continueByRequest.set(requestId, "placed");
    this.continues.push({ requestId, status: "placed" });
    this.liveState = { run: { taskId: "run-" + requestId } };
    return "placed";
  }

  async line(line: ChatLine): Promise<void> {
    if (this.lineByRequest.has(line.requestId)) return;
    this.lineByRequest.set(line.requestId, line);
    this.lines.push(line);
    this.entriesList.push({ id: "line-" + this.nextId++, kind: line.kind, data: line.data });
  }

  /** Simulates a run ending in model_error on the given account (and model). */
  failRun(provider: string, errorMessage: string, taskId: string, modelId: string = MODEL_ID): RunEndSignal {
    const message = assistantMessage(provider, modelId, "error", errorMessage);
    const entry: EntryLike = { id: "assistant-" + taskId, kind: "pi.assistant", model: [message] };
    this.entriesList.push(entry);
    this.liveState = { runFailure: { taskId, reason: "model_error", detail: errorMessage, first: "user-1" } };
    this.modelRef = { provider, modelId };
    return {
      conversationId: "c1",
      kind: "unanswered",
      reason: "model_error",
      detail: errorMessage,
      taskId,
      last: entry.id,
    };
  }

  /** Simulates a run ending with an answer on the given account. */
  answerRun(provider: string, taskId: string): RunEndSignal {
    const message = assistantMessage(provider, MODEL_ID, "stop");
    const entry: EntryLike = { id: "assistant-" + taskId, kind: "pi.assistant", model: [message] };
    this.entriesList.push(entry);
    this.liveState = {};
    this.modelRef = { provider, modelId: MODEL_ID };
    return { conversationId: "c1", kind: "answered", reason: "answer", taskId, last: entry.id };
  }

  /** Simulates a person's stop (abort) or another non-model-error end. */
  abortRun(reason: string, taskId: string): RunEndSignal {
    const message = assistantMessage(this.modelRef.provider, MODEL_ID, "aborted");
    const entry: EntryLike = { id: "assistant-" + taskId, kind: "pi.assistant", model: [message] };
    this.entriesList.push(entry);
    this.liveState = { runFailure: { taskId, reason, detail: "aborted" } };
    return { conversationId: "c1", kind: "unanswered", reason, detail: "aborted", taskId, last: entry.id };
  }

  /** The messages pi-ai's transformMessages would keep: error and aborted assistant attempts are skipped. */
  modelContext(): unknown[] {
    const out: unknown[] = [];
    for (const entry of this.entriesList) {
      if (!Array.isArray(entry.model)) continue;
      for (const message of entry.model as Array<Record<string, unknown>>) {
        if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) continue;
        out.push(message);
      }
    }
    return out;
  }
}

class FakeHost implements AccountsHost {
  groups: AccountGroup[] = [
    {
      base: "anthropic",
      order: ["anthropic", "anthropic-2"],
      auto: true,
      accounts: [{ id: "anthropic" }, { id: "anthropic-2" }],
    },
  ];
  conversations = new Map<string, FakeConversation>([["c1", new FakeConversation()]]);
  restingStore: Record<string, number> = {};
  /** The person's ordered model scope, as the host reads it (absent = none). */
  modelScopeState: { order: readonly string[]; auto?: boolean } | undefined = undefined;
  logs: string[] = [];
  relayCalls = 0;
  runEndHandlers: Array<(event: RunEndSignal) => unknown> = [];
  refuseUnknownEvents = false;

  readonly accounts = { groups: () => this.groups };
  /** The list one helper brought of its own, by conversation. */
  helperScopes = new Map<string, { order: readonly string[]; auto?: boolean }>();
  readonly modelScope = (id: string | number) => this.helperScopes.get(String(id)) ?? this.modelScopeState;
  readonly resting = {
    load: () => ({ ...this.restingStore }),
    save: (resting: Record<string, number>) => {
      this.restingStore = { ...resting };
    },
  };
  readonly now = () => NOW;

  conversation(id: string | number): FakeConversation {
    const conv = this.conversations.get(String(id));
    if (!conv) throw new Error("unknown conversation " + String(id));
    return conv;
  }

  on(event: string, handler: (event: RunEndSignal) => unknown): () => void {
    if (event !== "run_end" || this.refuseUnknownEvents) throw new Error("unknown event " + event);
    this.runEndHandlers.push(handler);
    return () => {};
  }

  log(message: string): void {
    this.logs.push(message);
  }

  /** A stand-in for any relay admin/switch surface: the durable half must never call it. */
  relaySwitch(): never {
    this.relayCalls += 1;
    throw new Error("the relay never switches");
  }

  async emitRunEnd(event: RunEndSignal): Promise<void> {
    for (const handler of this.runEndHandlers) await handler(event);
  }
}

type OnRunEnd = (
  end: Record<string, unknown>,
  api: { conversationId: string },
  context?: unknown,
) => Promise<void>;

function hookOf(extension: { hooks?: ReadonlyArray<{ handlers: Record<string, unknown> }> }): OnRunEnd {
  const hook = extension.hooks?.[0]?.handlers?.onRunEnd;
  if (typeof hook !== "function") throw new Error("extension has no onRunEnd hook");
  return hook as OnRunEnd;
}

async function fire(host: FakeHost, extension: ReturnType<typeof createAccountsExtension>, signal: RunEndSignal): Promise<void> {
  const end =
    signal.kind === "answered"
      ? { kind: "answered", reason: signal.reason, taskId: signal.taskId, first: signal.first, last: signal.last }
      : {
          kind: "unanswered",
          reason: signal.reason,
          detail: signal.detail,
          taskId: signal.taskId,
          first: signal.first,
          last: signal.last,
        };
  await hookOf(extension)(end, { conversationId: String(signal.conversationId) }, {});
}

function setup(
  groups?: AccountGroup[],
  modelScope?: { order: readonly string[]; auto?: boolean },
): { host: FakeHost; conv: FakeConversation; ext: ReturnType<typeof createAccountsExtension> } {
  const host = new FakeHost();
  if (groups) host.groups = groups;
  if (modelScope) host.modelScopeState = modelScope;
  const conv = host.conversation("c1");
  const ext = createAccountsExtension(host);
  return { host, conv, ext };
}

describe("durable account switching", () => {
  it("switches to the next account in the person's order when the run ended in model_error", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "You've hit your limit · resets 5pm (UTC)", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
    expect(conv.lines).toHaveLength(1);
    const line = conv.lines[0];
    expect(line.kind).toBe(SWITCH_LINE_KIND);
    expect(line.requestId).toBe("fallback-line:t1");
    expect(line.text).toContain("anthropic");
    expect(line.text).toContain("anthropic-2");
    expect(line.text).toContain("reached its usage limit");
    expect(line.text).not.toContain("\n");
    // One plain sentence: the provider's own error text is kept in `detail`, never
    // appended to the words a person reads.
    expect(line.text).not.toContain("resets 5pm");
    expect(line.data).toMatchObject({ from: "anthropic", to: "anthropic-2", why: "limit", taskId: "t1", short: "now on anthropic-2" });
    expect(restAt(host, "anthropic")).toBe(Date.UTC(2026, 11, 22, 17, 0, 0));
    expect(host.relayCalls).toBe(0);
    // The switch line is a passive entry: no model messages, and no user message was injected.
    const lineEntries = conv.entriesList.filter((entry) => entry.kind === SWITCH_LINE_KIND);
    expect(lineEntries).toHaveLength(1);
    expect(lineEntries[0].model).toBeUndefined();
    expect(conv.entriesList.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
    expect(conv.modelContext()).toEqual([{ role: "user", content: "hello" }]);
  });

  it("switches on a terminal error classify does not name, and rests nothing", async () => {
    // Main's ruling 2026-12-22: WHETHER to switch is the shared rule (any error
    // pi settled on, the CLI's behaviour); classify only says why.
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "400 Bad Request: unsupported tool schema", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toHaveLength(1);
    const line = conv.lines[0];
    expect(line.data).toMatchObject({ why: "error", from: "anthropic", to: "anthropic-2" });
    expect(line.text).toContain("a provider error");
    expect(line.text).not.toContain("usage limit");
    // A bad request repeats on every account, so the CLI switches away from it
    // and rests NOTHING (boundary.ts has always said so). The half follows the
    // CLI: no hour-long rest for a failure no account can fix.
    expect(host.restingStore["anthropic"]).toBeUndefined();
  });

  it("tries each account once per turn: a repeated error ends with one line naming each reason", async () => {
    // A bad request every account would repeat must not cycle providers forever.
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "400 Bad Request: bad tools", "t1"));
    await fire(host, ext, conv.failRun("anthropic-2", "400 Bad Request: bad tools", "t2"));

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    // One continue per switch, and then nothing: both accounts were tried.
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
    const exhausted = conv.lines.at(-1)!;
    expect(exhausted.kind).toBe(EXHAUSTED_LINE_KIND);
    expect(exhausted.text).toContain("Every anthropic account failed this turn");
    expect(exhausted.text).toContain("400 Bad Request: bad tools");
    expect((exhausted.data as unknown as { accounts: Array<{ account: string }> }).accounts.map((a) => a.account)).toEqual([
      "anthropic",
      "anthropic-2",
    ]);
    // A third event changes nothing: the turn is spent.
    await fire(host, ext, conv.failRun("anthropic-2", "400 Bad Request: bad tools", "t3"));
    expect(conv.configured).toHaveLength(1);
    expect(conv.lines.filter((line) => line.kind === EXHAUSTED_LINE_KIND)).toHaveLength(1);
  });

  it("closes the turn when every account was tried, even if the last failure is a limit", async () => {
    // The dead end a reviewer found on 2026-12-23: the first account answers a
    // bad request (which rests NOTHING, the CLI's rule), the second reaches its
    // limit (which rests it), and the turn ended in silence — no line, no
    // continue, and the walking stopped with nothing said. The one-round limit
    // owns the closing line whatever the last failure was, unless every account
    // of the row is resting: then the reset time is the thing a person needs.
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "400 Bad Request: bad tools", "t1"));
    await fire(host, ext, conv.failRun("anthropic-2", "You've hit your limit · resets 5pm (UTC)", "t2"));

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toHaveLength(1);
    // Exactly two lines: t1's switch and t2's closing one. A second resting line
    // standing in for the closing line would still pass a last-line assertion.
    expect(conv.lines).toHaveLength(2);
    expect(conv.lines.filter((line) => line.kind === EXHAUSTED_LINE_KIND)).toHaveLength(1);
    const closing = conv.lines.at(-1)!;
    expect(closing.kind).toBe(EXHAUSTED_LINE_KIND);
    expect(closing.text).toContain("Every anthropic account failed this turn");
    expect(closing.text).toContain("400 Bad Request: bad tools");
    expect(closing.text).toContain("resets 5pm (UTC)");
    // The limit still rests its own account: the person's order is not guessed at.
    expect(restAt(host, "anthropic-2")).toBe(Date.UTC(2026, 11, 22, 17, 0, 0));
    expect(host.restingStore["anthropic"]).toBeUndefined();
  });

  it("waits for pi's own retries: a run that answers does not switch", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.answerRun("anthropic", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
    expect(host.restingStore).toEqual({});
  });

  it("a person's stop never triggers a switch", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.abortRun("aborted", "t1");

    await fire(host, ext, signal);
    await recover(host, ["c1"]);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
  });

  it("ignores non-model_error run failures", async () => {
    for (const reason of ["no_model", "reset", "faulted", "orphaned", "interrupted", "restart_limit", "nothing_to_answer", "turn_limit"]) {
      const { host, conv, ext } = setup();
      const signal = conv.abortRun(reason, "t1");
      await fire(host, ext, signal);
      expect(conv.continues, reason).toEqual([]);
      expect(conv.lines, reason).toEqual([]);
    }
  });

  it("never switches while the conversation is busy", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    conv.liveState = { ...conv.liveState, run: { taskId: "still-running" } };

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
  });

  it.each([
    ["limit", "Rate limit reached: 429 Too Many Requests", "reached its usage limit"],
    ["credit", "Your credit balance is too low to access the Anthropic API", "is out of credit"],
    ["signed-out", "401 Unauthorized: invalid x-api-key", "is signed out"],
  ])("switches for %s errors with the right chat line", async (why, error, label) => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", error, "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toHaveLength(1);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].data).toMatchObject({ from: "anthropic", to: "anthropic-2", why });
    expect(conv.lines[0].text).toContain(label);
  });

  // THE CLI'S RULE IS THE SLICE'S RULE (owner ruling 2026-12-22: "The cli
  // approach is tried and tested don't reinvent the wheel reuse it"), so every
  // error pi settles on moves the run to the next account — including the ones
  // another account will repeat. What keeps that from cycling forever is the
  // one-round limit tested above, not a filter here.
  // NOT in this list: a NETWORK failure. It is transport, and moving to another
  // account of the row would land on the endpoint that did not answer, so the
  // shared rule holds instead (owner ruling 2026-12-23; the hold has its own
  // test, and "a provider that cannot be reached" is the shape it covers).
  it.each([
    ["bad request", '400 invalid_request_error: messages: text content blocks must be non-empty'],
    ["context overflow", "context_length_exceeded: maximum context length is 128000 tokens"],
    ["content filter", "content_filter: request rejected by the safety system"],
    ["model not found", "404 model_not_found: the model does not exist"],
    // A provider's own 502 IS an answer: #70's classify change makes the relay's
    // reachability sentence transport (it is checked before the status test), but
    // a plain "502 Bad Gateway" is still the provider answering, so it switches
    // and is told as a provider error.
    ["bad gateway", "502 Bad Gateway"],
    ["timeout", "The request timed out"],
    ["server failure", "500 Internal Server Error"],
    ["overloaded", "overloaded_error: Overloaded"],
  ])("switches on %s, and names it as a provider error", async (_name, error) => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", error, "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].data).toMatchObject({ why: "error", from: "anthropic", to: "anthropic-2" });
    expect(conv.lines[0].text).toContain("a provider error");
    // No reset time, no reason another account can fix: rested NOWHERE. The CLI
    // rests an account only for a reason another account can fix, so a bad
    // request, a context overflow, a 5xx or an unreachable host leaves the
    // person's order untouched and the next turn starts on the account the
    // switch left the conversation on.
    expect(host.restingStore["anthropic"]).toBeUndefined();
  });

  // THE PLACEMENT IS THE CLI'S TOO (owner rule 5, 2026-12-22): a bare 429 names
  // no time, so it is no machine-wide fact. It rests nothing in the host's store
  // and only this process remembers it — which is what stops two accounts that
  // both answer "429 Too Many Requests" from switching back and forth.
  it("a bare rate limit rests in this process only, and writes no shared rest", async () => {
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "429 Too Many Requests", "t1"));

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(host.restingStore["anthropic"]).toBeUndefined();

    // The second account answers the same bare rate limit: both were tried, and
    // the first one's minute in this process is what stops the round trip.
    await fire(host, ext, conv.failRun("anthropic-2", "429 Too Many Requests", "t2"));

    expect(conv.configured).toHaveLength(1);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
    expect(host.restingStore).toEqual({});
  });

  it("a 429 that names a reset time is not bare, and rests until exactly then", async () => {
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "429 Too Many Requests, retry after 60", "t1"));

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(restAt(host, "anthropic")).toBe(NOW + 60_000);
  });

  it("leaves automatic switching off when auto is false, and says so in one line", async () => {
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic", "anthropic-2"], auto: false, accounts: [{ id: "anthropic" }, { id: "anthropic-2" }] },
    ]);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await fire(host, ext, signal);

    // Nothing moves: no model is configured, nothing is continued, nothing rests.
    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(host.restingStore["anthropic"]).toBeUndefined();
    // The person is still told: pi's own "The run ended without an answer" is
    // what an outage shows too, so one passive line names the reason and the
    // switch that is off.
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].kind).toBe(AUTO_OFF_LINE_KIND);
    expect(conv.lines[0].requestId).toBe("fallback-auto-off:t1");
    expect(conv.lines[0].text).toBe("Stopped: anthropic reached its usage limit. Automatic switching is off.");
    expect(conv.lines[0].data).toMatchObject({ from: "anthropic", base: "anthropic", why: "limit", taskId: "t1" });
  });

  it("writes the auto-off line once for one failed run", async () => {
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic", "anthropic-2"], auto: false, accounts: [{ id: "anthropic" }, { id: "anthropic-2" }] },
    ]);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await fire(host, ext, signal);
    await fire(host, ext, signal);

    expect(conv.lines).toHaveLength(1);
  });

  it("does nothing when the failed provider has no account group", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("openai", "quota exceeded", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
  });

  it("skips accounts that are not servable", async () => {
    const { host, conv, ext } = setup([
      {
        base: "anthropic",
        order: ["anthropic", "anthropic-2", "anthropic-3"],
        auto: true,
        accounts: [{ id: "anthropic" }, { id: "anthropic-2", servable: false }, { id: "anthropic-3" }],
      },
    ]);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([{ provider: "anthropic-3", modelId: MODEL_ID }]);
    expect(conv.lines[0].data).toMatchObject({ from: "anthropic", to: "anthropic-3" });
  });

  it("stops with a clear line when every account is resting and does not loop", async () => {
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "You've hit your limit · resets 5pm (UTC)", "t1"));
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);

    // The next account also runs out: now every account rests.
    const second = conv.failRun("anthropic-2", "You've hit your limit · resets 5pm (UTC)", "t2");
    conv.liveState = { runFailure: { taskId: "t2", reason: "model_error", detail: second.detail } };
    await fire(host, ext, second);

    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(2);
    const restingLine = conv.lines[1];
    expect(restingLine.kind).toBe(RESTING_LINE_KIND);
    expect(restingLine.requestId).toBe("fallback-resting:t2");
    expect(restingLine.text).toContain("Every anthropic account is resting");
    // The clock is the provider's own (5pm UTC), said per account, never our
    // own hour of pause dressed as a reset (2026-12-23).
    expect(restingLine.text).toContain("anthropic is at its limit until 17:00 UTC");
    expect(restingLine.text).toContain("anthropic-2 is at its limit until 17:00 UTC");
    expect(restingLine.data).toMatchObject({ base: "anthropic", taskId: "t2" });
    expect(conv.configured).toHaveLength(1);

    // Duplicate delivery of the same run end, and a restart recovery, neither loop nor double the line.
    await fire(host, ext, second);
    await recover(host, ["c1"]);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(2);
  });

  it("calls the accounts what the host's own page calls them, and keeps the ids in the data", async () => {
    const host = new FakeHost();
    Object.assign(host.accounts, { labelOf: (id: string) => (id === "anthropic-2" ? "Anthropic 2" : undefined) });
    const ext = createAccountsExtension(host);
    const conv = host.conversations.get("c1")!;
    await fire(host, ext, conv.failRun("anthropic", "You've hit your limit · resets 5pm (UTC)", "t1"));
    expect(conv.lines[0].text).toContain("Switched from anthropic to Anthropic 2: anthropic ");
    expect(conv.lines[0].data).toMatchObject({ from: "anthropic", to: "anthropic-2", short: "now on Anthropic 2" });
  });

  it("says out of credit with what to do, and no time at all", async () => {
    // MEASURED ON PIER, 2026-12-23: both Claude API keys answered 400 "Your
    // credit balance is too low to access the Anthropic API", and every surface
    // said "At its limit until 06:25" — our own hour of pause, shown as a fact
    // about the account, with advice that sent the person to a settings page
    // instead of to a top-up.
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
    ]);

    await fire(host, ext, conv.failRun("anthropic", "400 invalid_request_error: Your credit balance is too low to access the Anthropic API", "t1"));

    const line = conv.lines[0];
    expect(line.kind).toBe(RESTING_LINE_KIND);
    expect(line.text).toBe(
      "Every anthropic account is resting; stopped. anthropic is out of credit. Add credit with the provider, or add another account.",
    );
    // No clock anywhere: nobody named one, and our five minutes is not one.
    expect(line.text).not.toMatch(/\d{1,2}:\d{2}/);
    expect(restAt(host, "anthropic")).toBe(NOW + 5 * 60 * 1000);
    expect(line.data).toMatchObject({ base: "anthropic", accounts: [{ account: "anthropic", why: "credit", until: NOW + 5 * 60 * 1000 }] });
  });

  it("names each cause when they differ: one out of credit, one at its limit until a time", async () => {
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic", "anthropic-2"], auto: true, accounts: [{ id: "anthropic" }, { id: "anthropic-2" }] },
    ]);
    // The first account is out of credit (no time), the second is at a real
    // limit with the provider's own clock: one sentence, each cause its own.
    await fire(host, ext, conv.failRun("anthropic", "Your credit balance is too low to access the Anthropic API", "t1"));
    const second = conv.failRun("anthropic-2", "You've hit your limit · resets 5pm (UTC)", "t2");
    conv.liveState = { runFailure: { taskId: "t2", reason: "model_error", detail: second.detail } };
    await fire(host, ext, second);

    const line = conv.lines.at(-1)!;
    expect(line.kind).toBe(RESTING_LINE_KIND);
    expect(line.text).toBe(
      "Every anthropic account is resting; stopped. anthropic is out of credit; anthropic-2 is at its limit until 17:00 UTC. Add credit with the provider, or add another account.",
    );
    expect(line.data).toMatchObject({
      accounts: [
        { account: "anthropic", why: "credit" },
        { account: "anthropic-2", why: "limit", reset: Date.UTC(2026, 11, 22, 17, 0, 0) },
      ],
    });
  });

  it("says a limit that named no time as one, with no invented clock", async () => {
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
    ]);

    await fire(host, ext, conv.failRun("anthropic", "Monthly usage limit reached", "t1"));

    const line = conv.lines[0];
    expect(line.text).toBe(
      "Every anthropic account is resting; stopped. anthropic is at its limit, and the provider named no reset time.",
    );
    expect(line.text).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it("stops when the only account is resting", async () => {
    const { host, conv, ext } = setup([
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
    ]);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].kind).toBe(RESTING_LINE_KIND);
    expect(conv.lines[0].text).toContain("Every anthropic account is resting");
  });

  it("restart does not lose the switch when the crash happened before the hook ran", async () => {
    const { host, conv } = setup();
    // The run end committed, but the process died before onRunEnd could submit the continue.
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    expect(conv.continues).toEqual([]);

    await recover(host, ["c1"]);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].requestId).toBe("fallback-line:t1");
    void signal;
  });

  it("restart does not double the continue after the switch was submitted", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await fire(host, ext, signal);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);

    // A new process: fresh extension state, same committed conversation.
    await recover(host, ["c1"]);
    const fresh = createAccountsExtension(host);
    await fire(host, fresh, signal);

    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);
    expect(conv.configured).toHaveLength(1);
  });

  it("restart does not double the line when the crash happened between line and continue", async () => {
    const { host, conv } = setup();
    conv.failRun("anthropic", "quota exceeded", "t1");
    // The switch line was committed, then the process died before the continue was submitted.
    await conv.line({
      kind: SWITCH_LINE_KIND,
      requestId: "fallback-line:t1",
      text: "Switched account from anthropic to anthropic-2 because limit reached",
      data: {
        text: "Switched account from anthropic to anthropic-2 because limit reached",
        short: "now on anthropic-2",
        from: "anthropic",
        to: "anthropic-2",
        why: "limit",
        detail: "quota exceeded",
        taskId: "t1",
      },
    });
    expect(conv.lines).toHaveLength(1);

    await recover(host, ["c1"]);

    expect(conv.lines).toHaveLength(1);
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
  });

  it("duplicate deliveries of the same run end neither double the line nor the continue", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await Promise.all([fire(host, ext, signal), fire(host, ext, signal)]);

    expect(conv.lines).toHaveLength(1);
    expect(conv.continues).toHaveLength(1);
  });

  it("works through host.on(run_end) on a host without pi-durable 1.10 onRunEnd", async () => {
    const { host, conv } = setup();
    const ext = createAccountsExtension(host);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await host.emitRunEnd(signal);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);
    void ext;
  });

  it("still loads on a host whose on() refuses the run_end event", async () => {
    const host = new FakeHost();
    host.refuseUnknownEvents = true;
    const conv = host.conversation("c1");
    const ext = createAccountsExtension(host);
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await fire(host, ext, signal);
    expect(conv.continues).toHaveLength(1);
    expect(host.logs.some((line) => line.includes("run_end"))).toBe(true);
  });

  it("clears an account's rest when a run answers on it", async () => {
    const { host, conv, ext } = setup();
    host.restingStore = { anthropic: NOW + 3600_000, "anthropic-2": NOW + 7200_000 };
    await fire(host, ext, conv.answerRun("anthropic-2", "t9"));
    expect(host.restingStore["anthropic-2"]).toBeUndefined();
    expect(restAt(host, "anthropic")).toBe(NOW + 3600_000);
  });

  it("goes on with an account whose stored rest is a signed-out one of the old length, a day", async () => {
    const { host, conv, ext } = setup();
    const stored: Record<string, unknown> = { "anthropic-2": { until: NOW + 80_000_000, why: "signed-out" } };
    host.restingStore = stored as Record<string, number>;
    await fire(host, ext, conv.failRun("anthropic", "quota exceeded", "t1"));
    expect(conv.modelRef.provider).toBe("anthropic-2");
    expect(host.restingStore["anthropic-2"]).toBeUndefined();
  });

  it("keeps the failed attempt out of the model's context and injects no user message", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await fire(host, ext, signal);

    expect(conv.modelContext()).toEqual([{ role: "user", content: "hello" }]);
    expect(conv.entriesList.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", SWITCH_LINE_KIND]);
  });

  it("holds when the endpoint that did not answer is the one every account is behind", async () => {
    // OWNER RULING 2026-12-23: a transport failure earns ONE move, to learn
    // whether another endpoint answers — and a move to the SAME endpoint teaches
    // nothing. On a slice every account of the row goes through the one relay, so
    // the rule holds: no rest, no configure, no continue, and one line saying so.
    const { host, conv, ext } = setup();
    // THE RELAY'S OWN SENTENCE, behind pi's status prefix: #70's classify change
    // checks it BEFORE the HTTP-status test, so it is transport — and the shared
    // rule then holds, because every account of the row is behind that endpoint.
    const signal = conv.failRun(
      "anthropic",
      "502 Couldn't reach anthropic: no answer after 5 seconds. Pick another model, or try again later.",
      "t1",
    );

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].kind).toBe(UNREACHABLE_LINE_KIND);
    expect(conv.lines[0].text).toContain("Couldn't reach anthropic");
    expect(conv.lines[0].data).toMatchObject({ base: "anthropic", account: "anthropic" });
    expect(conv.lines[0].text).toContain("nothing was switched");
    expect(host.restingStore).toEqual({});
    // A second delivery of the same run end says nothing more.
    await fire(host, ext, signal);
    expect(conv.lines).toHaveLength(1);
  });

  it("does not continue when configure fails", async () => {
    const { host, conv, ext } = setup();
    conv.configureError = new Error("model not available");
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");

    await fire(host, ext, signal);

    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
    expect(host.logs.some((line) => line.includes("model not available"))).toBe(true);
  });

  it("has the stable extension name and a pi.generation onRunEnd hook", () => {
    const host = new FakeHost();
    const ext = createAccountsExtension(host);
    expect(ext.name).toBe(NAME);
    expect(ext.hooks).toHaveLength(1);
    expect((ext.hooks as any)[0].task).toBe("pi.generation");
    expect(typeof (ext.hooks as any)[0].handlers.onRunEnd).toBe("function");
  });

  it("handleRunEnd is idempotent through the same request ids", async () => {
    const { host, conv } = setup();
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await handleRunEnd(host, signal);
    await handleRunEnd(host, signal);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines).toHaveLength(1);
  });
});

describe("durable model fallback (the person's ordered model scope)", () => {
  const ROWS: AccountGroup[] = [
    {
      base: "anthropic",
      order: ["anthropic", "anthropic-2"],
      auto: true,
      accounts: [{ id: "anthropic" }, { id: "anthropic-2" }],
    },
    { base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] },
    { base: "google", order: ["google"], auto: true, accounts: [{ id: "google" }] },
  ];
  const SCOPE = {
    order: ["anthropic/claude-sonnet-4", "openai-codex/gpt-5.1-codex", "google/gemini-3-pro"],
    auto: true,
  };
  const LIMIT = "You've hit your limit · resets 5pm (UTC)";

  /** Runs out both anthropic accounts, so the account walk has nowhere left to go. */
  async function exhaustAnthropic(host: FakeHost, conv: FakeConversation, ext: ReturnType<typeof createAccountsExtension>): Promise<void> {
    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));
    const second = conv.failRun("anthropic-2", LIMIT, "t2");
    conv.liveState = { runFailure: { taskId: "t2", reason: "model_error", detail: second.detail } };
    await fire(host, ext, second);
  }

  it("moves to the next model in the person's order when the account walk is exhausted, and says so", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured).toEqual([
      { provider: "anthropic-2", modelId: "claude-sonnet-4" },
      { provider: "openai-codex", modelId: "gpt-5.1-codex" },
    ]);
    expect(conv.lines).toHaveLength(2);
    const line = conv.lines[1];
    expect(line.kind).toBe(MODEL_SWITCH_LINE_KIND);
    expect(line.requestId).toBe("fallback-model-line:t2");
    expect(line.text).toContain("from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex");
    expect(line.text).toContain("reached its usage limit");
    expect(line.text).not.toContain("\n");
    expect(line.data).toMatchObject({
      from: "anthropic/claude-sonnet-4",
      to: "openai-codex/gpt-5.1-codex",
      toProvider: "openai-codex",
      why: "limit",
      taskId: "t2",
    });
    // The model line is passive: the person sees it, the model never receives it.
    expect(conv.entriesList.filter((entry) => entry.kind === MODEL_SWITCH_LINE_KIND)[0].model).toBeUndefined();
    expect(conv.modelContext()).toEqual([{ role: "user", content: "hello" }]);
    // One continue per switch, carrying the interrupted turn on under the new model.
    expect(conv.continues).toEqual([
      { requestId: "fallback-continue:t1", status: "placed" },
      { requestId: "fallback-continue:t2", status: "placed" },
    ]);
    // The account of the next model is the person's first usable one.
    expect(conv.modelRef).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
  });

  it("skips a model whose every account is resting and takes the next one", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    host.restingStore = { "openai-codex": NOW + 60 * 60 * 1000 };

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "google", modelId: "gemini-3-pro" });
    expect(conv.lines.at(-1)!.data).toMatchObject({ to: "google/gemini-3-pro", toProvider: "google" });
  });

  it("skips a model whose row the person's list has no account for", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    const rows = ROWS.filter((group) => group.base !== "openai-codex");
    host.groups = rows;

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "google", modelId: "gemini-3-pro" });
  });

  it("tries each model at most once per turn: the walk ends in the resting line, not a loop", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    await exhaustAnthropic(host, conv, ext);
    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });

    // The new model runs out too. Every other model of the scope is spent
    // (anthropic's accounts rest, openai-codex was just tried with this model),
    // and google's account is resting as well.
    host.restingStore = { ...host.restingStore, google: NOW + 60 * 60 * 1000 };
    const third = conv.failRun("openai-codex", LIMIT, "t3", "gpt-5.1-codex");
    conv.liveState = { runFailure: { taskId: "t3", reason: "model_error", detail: third.detail } };
    await fire(host, ext, third);

    expect(conv.configured).toHaveLength(2);
    expect(conv.continues).toHaveLength(2);
    const last = conv.lines.at(-1)!;
    expect(last.kind).toBe(RESTING_LINE_KIND);
    expect(last.requestId).toBe("fallback-resting:t3");
    expect(last.text).toContain("Every openai-codex account is resting");
  });

  it("does not walk models when the person's list is absent (today's behaviour exactly)", async () => {
    const { host, conv, ext } = setup(ROWS);

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: "claude-sonnet-4" }]);
    expect(conv.continues).toHaveLength(1);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
    expect(conv.lines.at(-1)!.text).toContain("Every anthropic account is resting");
  });

  it("does not walk models when automatic model switching is off", async () => {
    const { host, conv, ext } = setup(ROWS, { order: SCOPE.order, auto: false });

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: "claude-sonnet-4" }]);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
  });

  it("reads the person's list at each call, so a change needs no restart", async () => {
    const { host, conv, ext } = setup(ROWS);

    await exhaustAnthropic(host, conv, ext);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);

    // The person turns it on and tries again in a new turn: the very next
    // failure walks the list, with no restart anywhere.
    host.modelScopeState = { order: SCOPE.order, auto: true };
    conv.entriesList.push({ id: "user-2", kind: "pi.user", model: [{ role: "user", content: "try again" }] });
    const third = conv.failRun("anthropic-2", LIMIT, "t3");
    conv.liveState = { runFailure: { taskId: "t3", reason: "model_error", detail: third.detail } };
    await fire(host, ext, third);

    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
    expect(conv.lines.at(-1)!.kind).toBe(MODEL_SWITCH_LINE_KIND);
  });

  it.each([
    ["pi.user", undefined],
    ["pi.harness.input", undefined],
    ["pc.news", { harness: "drawn" }],
    ["pi.sessions.tried-again", { by: "person-1" }],
  ])("an entry of the kind %s begins a new turn, so earlier failures don't count", async (kind, data) => {
    const accounts = ["anthropic", "anthropic-2", "anthropic-3"];
    const { host, conv, ext } = setup([{ base: "anthropic", order: accounts, auto: true, accounts: accounts.map((id) => ({ id })) }]);
    const say = (id: string) => conv.entriesList.push({ id, kind, data, model: [{ role: "user", content: "again" }] });
    for (const [i, account] of accounts.entries()) {
      say(`user-t${i}`);
      await fire(host, ext, conv.failRun(account, "400 Bad Request: bad tools", `t${i}`));
    }
    expect(conv.configured.map(({ provider }) => provider)).toEqual(["anthropic-2", "anthropic-3", "anthropic"]);
    expect(conv.lines.map((line) => line.kind)).toEqual(accounts.map(() => SWITCH_LINE_KIND));
  });

  it("looks for an account with room after Try again, once the chat had said that every account is resting", async () => {
    const { host, conv, ext } = setup(ROWS);
    await exhaustAnthropic(host, conv, ext);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
    const before = conv.lines.length;

    // The same failure without a press: the chat has said it already.
    await fire(host, ext, conv.failRun("anthropic-2", LIMIT, "t3"));
    expect(conv.lines).toHaveLength(before);

    host.modelScopeState = { order: SCOPE.order, auto: true };
    conv.entriesList.push({ id: "tried-1", kind: "pi.sessions.tried-again", data: { by: "person-1" } });
    const third = conv.failRun("anthropic-2", LIMIT, "t4");
    await fire(host, ext, third);
    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
    expect(conv.lines.at(-1)!.kind).toBe(MODEL_SWITCH_LINE_KIND);
  });

  it("writes the model line and the continue once, however often the run end arrives", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));
    const second = conv.failRun("anthropic-2", LIMIT, "t2");
    conv.liveState = { runFailure: { taskId: "t2", reason: "model_error", detail: second.detail } };
    await fire(host, ext, second);
    await fire(host, ext, second);
    await recover(host, ["c1"]);

    expect(conv.configured).toHaveLength(2);
    expect(conv.continues).toHaveLength(2);
    expect(conv.entriesList.filter((entry) => entry.kind === MODEL_SWITCH_LINE_KIND)).toHaveLength(1);
  });

  it("goes on down the list after a switch, for accounts and for models, as the CLI does", async () => {
    const accounts = ["anthropic", "anthropic-2", "anthropic-3"];
    const { host, conv, ext } = setup([{ base: "anthropic", order: accounts, auto: true, accounts: accounts.map((id) => ({ id })) }]);
    const turn = async (from: string, id: string) => {
      conv.entriesList.push({ id: "user-" + id, kind: "pi.user", model: [{ role: "user", content: "again" }] });
      await fire(host, ext, conv.failRun(from, "400 bad request", id));
      return conv.configured.at(-1)?.provider;
    };

    // No account rests after a bad request, so the first one could be asked again.
    expect(await turn("anthropic", "t1")).toBe("anthropic-2");
    expect(await turn("anthropic-2", "t2")).toBe("anthropic-3");
    expect(await turn("anthropic-3", "t3")).toBe("anthropic");

    const rows = ["anthropic", "openai-codex", "google"].map((base) => ({ base, order: [base], auto: true, accounts: [{ id: base }] }));
    const models = setup(rows, { order: ["anthropic/claude-sonnet-4", "openai-codex/gpt-5.1-codex", "google/gemini-3-pro"], auto: true });
    await fire(models.host, models.ext, models.conv.failRun("anthropic", "400 bad request", "m1"));
    expect(models.conv.configured.at(-1)?.provider).toBe("openai-codex");
    models.conv.entriesList.push({ id: "user-m2", kind: "pi.user", model: [{ role: "user", content: "again" }] });
    await fire(models.host, models.ext, models.conv.failRun("openai-codex", "400 bad request", "m2", "gpt-5.1-codex"));
    expect(models.conv.configured.at(-1)?.provider).toBe("google");
  });

  it("switches once when the host recovers in the middle of a switch, as Pi Roam does when the model changes", async () => {
    const accounts = ["anthropic", "anthropic-2", "anthropic-3"];
    const { host, conv, ext } = setup([{ base: "anthropic", order: accounts, auto: true, accounts: accounts.map((id) => ({ id })) }]);
    await fire(host, ext, conv.failRun("anthropic", "400 bad request", "t1"));
    conv.entriesList.push({ id: "user-t2", kind: "pi.user", model: [{ role: "user", content: "again" }] });
    const configure = conv.configure.bind(conv);
    conv.configure = async (change) => {
      await recover(host, ["c1"]);
      await configure(change);
    };
    await fire(host, ext, conv.failRun("anthropic-2", "400 bad request", "t2"));
    expect(conv.configured.map(({ provider }) => provider)).toEqual(["anthropic-2", "anthropic-3"]);
  });

  it("places the continue at the next recover when it could not be placed", async () => {
    const { host, conv, ext } = setup();
    const place = conv.continue.bind(conv);
    conv.continue = async () => {
      throw new Error("closing");
    };
    const signal = conv.failRun("anthropic", "quota exceeded", "t1");
    await fire(host, ext, signal);
    expect(conv.continues).toHaveLength(0);
    // The harness opens again. The chat is on the next account, which failed nothing: only the continue is missing.
    conv.continue = place;
    await recover(host, ["c1"]);
    await recover(host, ["c1"]);
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
    expect(conv.configured.map(({ provider }) => provider)).toEqual(["anthropic-2"]);
    expect(conv.lines).toHaveLength(1);
  });

  it("does not go on with a failure from long ago when the chat is opened again", async () => {
    const { host, conv } = setup();
    conv.failRun("anthropic", "quota exceeded", "t1");
    const failed = conv.entriesList.at(-1)!.model![0] as { timestamp?: number };
    failed.timestamp = host.now() - 3_600_000;
    await recover(host, ["c1"]);
    expect(conv.configured).toHaveLength(0);
    expect(conv.continues).toHaveLength(0);
    failed.timestamp = host.now();
    await recover(host, ["c1"]);
    expect(conv.continues).toHaveLength(1);
  });

  // pc-agentd hands every failed chat over at its start, however old the failure is.
  it.each([
    { was: "days ago", at: NOW - 6 * 86_400_000, left: undefined },
    { was: "two minutes ago", at: NOW - 120_000, left: 180_000 },
    { was: "at an unknown time", at: undefined, left: undefined },
    { was: "a little later than now, on a clock that went back", at: NOW + 120_000, left: 300_000 },
    { was: "hours later than now, on a clock that went back", at: NOW + 3 * 3_600_000, left: undefined },
  ])("a rest runs from the failure, not from when it is read: failed $was", async ({ at, left }) => {
    for (const list of [undefined, { order: ["anthropic/" + MODEL_ID, "anthropic-2/" + MODEL_ID], own: true }]) {
      const { host, conv, ext } = setup(undefined, list);
      const signal = conv.failRun("anthropic", "Your credit balance is too low to access the API.", "t1");
      const failed = conv.entriesList.at(-1)!.model![0] as { timestamp?: number };
      if (at === undefined) delete failed.timestamp;
      else failed.timestamp = at;
      await fire(host, ext, signal);
      expect(restAt(host, "anthropic")).toBe(left === undefined ? undefined : NOW + left);
      expect(host.logs.some((line) => line.includes("has no time"))).toBe(at === undefined);
    }
  });

  /** A request that began `ago` before now and failed now, as pi-durable tells of it: the message's time is its start. */
  async function failAfter(host: FakeHost, conv: FakeConversation, ext: ReturnType<typeof createAccountsExtension>, ago: number, provider: string, error: string, taskId: string) {
    const signal = conv.failRun(provider, error, taskId);
    const message = conv.entriesList.at(-1)!.model![0] as { timestamp?: number };
    message.timestamp = NOW - ago;
    const { afterResponse } = ext.hooks![0].handlers as { afterResponse(message: unknown, api: unknown): Promise<void> };
    await afterResponse(message, { conversationId: "c1" });
    return signal;
  }

  it("a rest runs from the end of a long request, not from its start", async () => {
    for (const list of [undefined, { order: ["anthropic/" + MODEL_ID, "anthropic-2/" + MODEL_ID], own: true }]) {
      const { host, conv, ext } = setup(undefined, list);
      await fire(host, ext, await failAfter(host, conv, ext, 4 * 60_000, "anthropic", "Your credit balance is too low to access the API.", "t1"));
      expect(restAt(host, "anthropic")).toBe(NOW + 300_000);
      expect(conv.continues).toHaveLength(1);
    }
  });

  describe("an account that is known to be used up", () => {
    const spent = { until: NOW + 3_600_000, why: "limit" as const, reset: NOW + 3_600_000 };
    const three: AccountGroup[] = [{ base: "anthropic", order: ["anthropic", "anthropic-2", "anthropic-3"], auto: true, accounts: [{ id: "anthropic" }, { id: "anthropic-2" }, { id: "anthropic-3" }] }];
    const retry = { enabled: true, maxRetries: 4, baseDelayMs: 1_000 };
    /** The first try of a request failed; answers whether pi-durable tries it again. */
    async function triesAgain(usedUp: Record<string, typeof spent>, error: string, list?: { order: readonly string[]; own?: boolean }) {
      const { host, conv, ext } = setup(three, list);
      Object.assign(host, { usedUp: () => usedUp });
      const signal = conv.failRun("anthropic", error, "t1");
      const api: { conversationId: string; settings: { retry: { enabled?: boolean } } } = { conversationId: "c1", settings: { retry } };
      const { afterResponse } = ext.hooks![0].handlers as { afterResponse(message: unknown, api: unknown): Promise<void> };
      await afterResponse(conv.entriesList.at(-1)!.model![0], api);
      return { again: api.settings.retry.enabled !== false, host, conv, ext, signal };
    }

    it("is asked once, and the chat goes on with one that isn't", async () => {
      for (const list of [undefined, { order: three[0].order.map((id) => `${id}/${MODEL_ID}`), own: true }]) {
        const { again, host, conv, ext, signal } = await triesAgain({ anthropic: spent, "anthropic-2": spent }, "429 Too Many Requests", list);
        expect(again).toBe(false);
        await fire(host, ext, signal);
        expect(conv.configured.map(({ provider }) => provider)).toEqual(["anthropic-3"]);
        // It is back as soon as pi-usage says so: no rest is made of it.
        expect(host.restingStore).toEqual({});
      }
    });

    it("keeps the host's own retries when nobody knows it, for another failure, and with nothing to go on with", async () => {
      expect((await triesAgain({}, "429 Too Many Requests")).again).toBe(true);
      expect((await triesAgain({ "anthropic-2": spent }, "429 Too Many Requests")).again).toBe(true);
      expect((await triesAgain({ anthropic: spent }, "500 internal server error")).again).toBe(true);
      expect((await triesAgain({ anthropic: spent, "anthropic-2": spent, "anthropic-3": spent }, "429 Too Many Requests")).again).toBe(true);
    });
  });

  it("a bare 429 after a long request still rests its account in this process", async () => {
    const { host, conv, ext } = setup();
    await fire(host, ext, await failAfter(host, conv, ext, 4 * 60_000, "anthropic", "429 Too Many Requests", "t1"));
    await fire(host, ext, await failAfter(host, conv, ext, 4 * 60_000, "anthropic-2", "429 Too Many Requests", "t2"));
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
    expect(host.restingStore).toEqual({});
  });

  it("goes on after a request that ran longer than an old failure is old", async () => {
    const { host, conv, ext } = setup();
    const place = conv.continue.bind(conv);
    conv.continue = async () => {
      throw new Error("closing");
    };
    await fire(host, ext, await failAfter(host, conv, ext, 30 * 60_000, "anthropic", "quota exceeded", "t1"));
    expect(conv.configured.map(({ provider }) => provider)).toEqual(["anthropic-2"]);
    conv.continue = place;
    await recover(host, ["c1"]);
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
  });

  it.each([
    { was: "days ago", at: NOW - 6 * 86_400_000 },
    { was: "eleven minutes ago", at: NOW - 11 * 60_000 },
    { was: "at an unknown time", at: undefined },
    { was: "hours later than now, on a clock that went back", at: NOW + 3 * 3_600_000 },
  ])("an old failure moves nothing, continues nothing and says nothing: failed $was", async ({ at }) => {
    const other = { base: "mistral", order: ["mistral"], auto: true, accounts: [{ id: "mistral" }] };
    for (const error of ["Your credit balance is too low to access the API.", "400 Bad Request: bad tools", "fetch failed"])
      for (const list of [undefined, { order: ["mistral/other"], auto: true }, { order: ["anthropic-2/" + MODEL_ID], own: true }])
        for (const auto of [true, false]) {
          const { host, conv, ext } = setup(undefined, list);
          host.groups = [{ ...host.groups[0], auto }, other];
          const signal = conv.failRun("anthropic", error, "t1");
          const message = conv.entriesList.at(-1)!.model![0] as { timestamp?: number };
          if (at === undefined) delete message.timestamp;
          else message.timestamp = at;
          await host.emitRunEnd(signal);
          await fire(host, ext, signal);
          await recover(host, ["c1"]);
          expect([conv.configured, conv.continues, conv.lines]).toEqual([[], [], []]);
        }
  });

  // The account may have answered since, in another chat, and an answer ends its rest.
  it("an old failure rests nothing, though the reset its provider named is still ahead", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "usage limit reached, resets in 5h", "t1");
    (conv.entriesList.at(-1)!.model![0] as { timestamp?: number }).timestamp = NOW - 3_600_000;
    await fire(host, ext, signal);
    expect(host.restingStore).toEqual({});
    expect(conv.configured).toEqual([]);
  });

  it("the line names the reset as counted from the failure", async () => {
    const other = { base: "mistral", order: ["mistral"], auto: true, accounts: [{ id: "mistral" }] };
    const clock = new Date(NOW + 5 * 3_600_000 - 540_000).toISOString().slice(11, 16);
    for (const [groups, list] of [
      [undefined, undefined],
      [undefined, { order: ["anthropic-2/" + MODEL_ID], own: true }],
      [[{ base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] }, other], { order: ["mistral/other"], auto: true }],
      [[{ base: "anthropic", order: ["anthropic"], auto: false, accounts: [{ id: "anthropic" }] }], undefined],
    ] as Array<[AccountGroup[] | undefined, { order: string[] } | undefined]>) {
      const { host, conv, ext } = setup(groups, list);
      const signal = conv.failRun("anthropic", "usage limit reached, resets in 5h", "t1");
      (conv.entriesList.at(-1)!.model![0] as { timestamp?: number }).timestamp = NOW - 540_000;
      await fire(host, ext, signal);
      expect(conv.lines[0]?.text).toContain(`resets ${clock}`);
    }
  });

  it("does not place a late continue over the person's own pick", async () => {
    const { host, conv, ext } = setup();
    const place = conv.continue.bind(conv);
    conv.continue = async () => {
      throw new Error("closing");
    };
    await fire(host, ext, conv.failRun("anthropic", "quota exceeded", "t1"));
    conv.continue = place;
    conv.modelRef = { provider: "mistral", modelId: "other" };
    await recover(host, ["c1"]);
    expect(conv.continues).toHaveLength(0);
    expect(conv.modelRef.provider).toBe("mistral");
  });

  it("walks the person's list from the top, skipping the model the chat is already on", async () => {
    // The CLI's fresh cursor: the list is walked from its first entry, and the
    // current model is skipped. Here the chat is on second, so the FIRST model
    // wins — the person's own first choice, not "the one after where I am".
    const { host, conv, ext } = setup(ROWS, {
      order: ["openai-codex/gpt-5.1-codex", "anthropic/claude-sonnet-4", "google/gemini-3-pro"],
      auto: true,
    });

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex" });
  });

  it("moves on after an error no account of the row can fix: one account, the provider unreachable, the next model answers", async () => {
    // Tonight's case on pier: the provider cannot be reached at all, the error
    // is one classify names nothing for, and the row holds ONE account. The CLI
    // moves on after any terminal error, so the chat must reach the next model.
    const { host, conv, ext } = setup(
      [
        { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
        { base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] },
      ],
      { order: ["anthropic/claude-sonnet-4", "openai-codex/gpt-5.1-codex"], auto: true },
    );
    const signal = conv.failRun(
      "anthropic",
      "502 Couldn't reach Anthropic: no answer after 5 seconds. Pick another model, or try again later.",
      "t1",
    );

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([{ provider: "openai-codex", modelId: "gpt-5.1-codex" }]);
    const line = conv.lines.at(-1)!;
    expect(line.kind).toBe(MODEL_SWITCH_LINE_KIND);
    expect(line.data).toMatchObject({ why: "error", to: "openai-codex/gpt-5.1-codex" });
    expect(line.text).toContain("a provider error");
    expect(conv.continues).toEqual([{ requestId: "fallback-continue:t1", status: "placed" }]);
  });

  it("goes on with the helper's own list, not the person's", async () => {
    const { host, conv, ext } = setup(ROWS, { order: ["openai-codex/gpt-5.1-codex"], auto: true });
    host.groups = [...host.groups, { base: "opencode-go", order: ["opencode-go"], auto: true, accounts: [{ id: "opencode-go" }] }];
    host.helperScopes.set("c1", { order: ["opencode-go/deepseek-v4.1-flash"], auto: true });

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "opencode-go", modelId: "deepseek-v4.1-flash" });
  });

  it("stops a helper whose own list is empty, though the person's has a model left", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    host.helperScopes.set("c1", { order: [], auto: true });

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: "claude-sonnet-4" }]);
    expect(conv.lines.at(-1)!.kind).toBe(RESTING_LINE_KIND);
  });

  it("runs the next model at the level written after it", async () => {
    const { host, conv, ext } = setup(ROWS, { order: ["openai-codex/gpt-5.1-codex:xhigh"], auto: true });

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex", modelId: "gpt-5.1-codex", thinking: "xhigh" });
  });

  it("takes a provider with a star as every row it names, and drops a star in the model id", async () => {
    const { host, conv, ext } = setup(ROWS, { order: ["openai-codex/gpt-*", "mist*/devstral-2"], auto: true });
    host.groups = [...host.groups, { base: "mistral", order: ["mistral"], auto: true, accounts: [{ id: "mistral" }] }];

    await exhaustAnthropic(host, conv, ext);

    expect(conv.configured.at(-1)).toEqual({ provider: "mistral", modelId: "devstral-2" });
  });

  it("falls through to the row's next account when one refuses the configure", async () => {
    const { host, conv, ext } = setup(ROWS, SCOPE);
    // The model's row has two accounts; the first one cannot be configured.
    host.groups = [
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
      {
        base: "openai-codex",
        order: ["openai-codex", "openai-codex-2"],
        auto: true,
        accounts: [{ id: "openai-codex" }, { id: "openai-codex-2" }],
      },
    ];
    let refused = 0;
    const configure = conv.configure.bind(conv);
    conv.configure = async (change: { model: { provider: string; modelId: string } }) => {
      if (change.model.provider === "openai-codex") {
        refused += 1;
        throw new Error("no auth for this account");
      }
      await configure(change);
    };

    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));

    expect(refused).toBe(1);
    expect(conv.configured.at(-1)).toEqual({ provider: "openai-codex-2", modelId: "gpt-5.1-codex" });
    expect(conv.lines.at(-1)!.data).toMatchObject({ toProvider: "openai-codex-2" });
  });

  it("an exact row id wins over parsing: a row called custom-x-2 is its own row", async () => {
    const { host, conv, ext } = setup(
      [
        { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
        { base: "custom-x", order: ["custom-x"], auto: true, accounts: [{ id: "custom-x" }] },
        { base: "custom-x-2", order: ["custom-x-2"], auto: true, accounts: [{ id: "custom-x-2" }] },
      ],
      { order: ["anthropic/claude-sonnet-4", "custom-x-2/custom-large"], auto: true },
    );

    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));

    expect(conv.configured).toEqual([{ provider: "custom-x-2", modelId: "custom-large" }]);
    expect(conv.lines.at(-1)!.data).toMatchObject({ to: "custom-x-2/custom-large", toProvider: "custom-x-2" });
  });

  it("honours an entry spelled with an account id, and says the model as the person wrote it", async () => {
    const { host, conv, ext } = setup(ROWS, {
      order: ["anthropic/claude-sonnet-4", "openai-codex-2/gpt-5.1-codex"],
      auto: true,
    });
    host.groups = [
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
      {
        base: "openai-codex",
        order: ["openai-codex", "openai-codex-2"],
        auto: true,
        accounts: [{ id: "openai-codex" }, { id: "openai-codex-2" }],
      },
    ];

    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));

    expect(conv.configured).toEqual([{ provider: "openai-codex-2", modelId: "gpt-5.1-codex" }]);
    expect(conv.lines.at(-1)!.data).toMatchObject({
      to: "openai-codex-2/gpt-5.1-codex",
      toProvider: "openai-codex-2",
    });
  });

  it("changes nothing on a host with no modelScope at all (the shape every host had until today)", async () => {
    const host = new FakeHost();
    delete (host as unknown as Record<string, unknown>).modelScope;
    const conv = host.conversation("c1");
    const ext = createAccountsExtension(host);

    await fire(host, ext, conv.failRun("anthropic", LIMIT, "t1"));
    const second = conv.failRun("anthropic-2", LIMIT, "t2");
    conv.liveState = { runFailure: { taskId: "t2", reason: "model_error", detail: second.detail } };
    await fire(host, ext, second);

    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: "claude-sonnet-4" }]);
    expect(conv.lines.map((line) => line.kind)).toEqual([SWITCH_LINE_KIND, RESTING_LINE_KIND]);
    expect(conv.lines.at(-1)!.text).toBe(
      "Every anthropic account is resting; stopped. anthropic is at its limit until 17:00 UTC; anthropic-2 is at its limit until 17:00 UTC.",
    );
  });
});

describe("a provider that cannot be reached is not an account's fault", () => {
  const UNREACHABLE =
    "502 Couldn't reach Anthropic: no answer after 5 seconds. Pick another model, or try again later.";

  it("rests nothing, switches nothing, and says so once", async () => {
    // Measured on pier 2026-12-23 with the relay's own reachability sentence
    // (pc-tenant #5118): a dead endpoint used to rest a healthy account for an
    // hour and to move the chat to its sibling account, which is the same host.
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", UNREACHABLE, "t1"));

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(host.restingStore).toEqual({});
    expect(conv.lines).toHaveLength(1);
    const line = conv.lines[0];
    expect(line.kind).toBe(UNREACHABLE_LINE_KIND);
    expect(line.requestId).toBe("fallback-unreachable:t1");
    expect(line.text).toContain("Couldn't reach anthropic");
    expect(line.data).toMatchObject({ base: "anthropic", taskId: "t1" });
    // A second delivery of the same run end says nothing more.
    await fire(host, ext, conv.failRun("anthropic", UNREACHABLE, "t1"));
    expect(conv.lines).toHaveLength(1);
  });

  it("leaves an account that answers with its own error to the account rules", async () => {
    // The provider ANSWERED (its own 402): the account is spent and rests.
    const { host, conv, ext } = setup();
    await fire(host, ext, conv.failRun("anthropic", "Mistral API error (402): usage is used up", "t1"));
    expect(conv.configured).toEqual([{ provider: "anthropic-2", modelId: MODEL_ID }]);
    expect(Object.keys(host.restingStore)).toEqual(["anthropic"]);
  });
});

describe("a stale failure never moves a chat the person already moved", () => {
  it("does nothing when the conversation runs on another model than the failed one", async () => {
    // Measured on pier 2026-12-23: the pill said Mistral, then the chat ran
    // DeepSeek again, because the hook configured the failed row over a model
    // the person picked in between.
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "You've hit your limit · resets 5pm (UTC)", "t1");
    conv.modelRef = { provider: "openai-codex", modelId: "gpt-5.1-codex" };

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.continues).toEqual([]);
    expect(conv.lines).toEqual([]);
    expect(host.restingStore).toEqual({});
  });

  it("leaves the chat alone when the model changed under the same account", async () => {
    const { host, conv, ext } = setup();
    const signal = conv.failRun("anthropic", "You've hit your limit · resets 5pm (UTC)", "t1");
    conv.modelRef = { provider: "anthropic", modelId: "claude-opus-5-6" };

    await fire(host, ext, signal);

    expect(conv.configured).toEqual([]);
    expect(conv.lines).toEqual([]);
    expect(host.restingStore).toEqual({});
  });
});


/** Pi Roam's own pool move (its patch 0227 on the piercloud), said by this half (the paper of it here is 0229): the harness
 * moves a chat's model with no run behind it and asks the half to say it, through `pi.model-moved`. */
describe("a chat whose model was moved before anything was sent says so (0229)", () => {
  const MOVED = {
    conversation: "c1",
    id: "req-7",
    from: { provider: "anthropic", model: "claude-sonnet-4" },
    to: { provider: "openai-codex", model: "gpt-5.1-codex" },
  };

  it("writes one passive line in the words of the other model switches, naming both models and no removed account", async () => {
    // The row the chat was on is gone from the person's accounts: that is what "removed" is, and it is read here, not
    // taken from Pi Roam, which only knows that it does not compose the model.
    const host = new FakeHost();
    host.groups = [{ base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] }];
    const conv = host.conversation("c1");

    await saysModelMoved(host, MOVED);

    expect(conv.lines).toHaveLength(1);
    const line = conv.lines[0];
    expect(line.kind).toBe(MODEL_SWITCH_LINE_KIND);
    expect(line.requestId).toBe("fallback-moved:c1:req-7");
    expect(line.text).toBe(
      "Switched model from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex: the account it was on was removed.",
    );
    expect(line.text).not.toContain("\n");
    expect(line.data).toMatchObject({
      from: "anthropic/claude-sonnet-4",
      to: "openai-codex/gpt-5.1-codex",
      fromProvider: "anthropic",
      toProvider: "openai-codex",
      why: "removed",
    });
    // A passive entry, as the other switch lines are: the person sees it, the model never receives it.
    expect(conv.entriesList.filter((entry) => entry.kind === MODEL_SWITCH_LINE_KIND)[0].model).toBeUndefined();
    expect(conv.modelContext()).toEqual([{ role: "user", content: "hello" }]);
  });

  it("says the model is no longer offered when the row the chat was on is still there", async () => {
    // The same move, but the person's accounts still name the row: the account was not removed, only the model it
    // answered with is not composed here any more (dropped, renamed, or the provider narrowed). Pi Roam's own words
    // would say "removed" for this too, which is why the half asks its own document.
    const host = new FakeHost();
    host.groups = [
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
      { base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] },
    ];
    const conv = host.conversation("c1");

    await saysModelMoved(host, MOVED);

    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].text).toBe(
      "Switched model from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex: the model it was on is no longer offered here.",
    );
    expect(conv.lines[0].data).toMatchObject({ why: "not-offered" });
  });

  it("still says the account was removed when the row keeps another account", async () => {
    // A multi-account row: the person's document still names the row (its other account is here) while the account the
    // chat was on is gone. The `from` side is the row, so nothing on it says which account left; only the document can
    // tell this from a model that is not offered any more, and the removal is the fact.
    const host = new FakeHost();
    host.groups = [
      { base: "anthropic", order: ["anthropic"], auto: true, accounts: [{ id: "anthropic" }] },
      { base: "openai-codex", order: ["openai-codex"], auto: true, accounts: [{ id: "openai-codex" }] },
    ];
    const conv = host.conversation("c1");

    await saysModelMoved(host, { ...MOVED, from: { provider: "anthropic-2", model: "claude-sonnet-4" } });

    expect(conv.lines).toHaveLength(1);
    expect(conv.lines[0].text).toBe(
      "Switched model from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex: the account it was on was removed.",
    );
    expect(conv.lines[0].data).toMatchObject({ why: "removed", from: "anthropic/claude-sonnet-4" });
  });

  it("says one move once, and two moves of one chat twice", async () => {
    const host = new FakeHost();
    const conv = host.conversation("c1");

    await saysModelMoved(host, MOVED);
    await saysModelMoved(host, MOVED);
    expect(conv.lines).toHaveLength(1);

    await saysModelMoved(host, { ...MOVED, id: "req-8", to: { provider: "google", model: "gemini-3-pro" } });
    expect(conv.lines).toHaveLength(2);
    expect(conv.lines[1].requestId).toBe("fallback-moved:c1:req-8");
    expect(conv.lines[1].text).toContain("to google/gemini-3-pro");
  });

  it("a chat that is not here, and a line that cannot be written, are logged and never thrown", async () => {
    // A host that answers for a chat it does not have with undefined (Pi Roam's own adapter does).
    const absent = new FakeHost();
    (absent as unknown as { conversation: () => Promise<undefined> }).conversation = async () => undefined;
    await saysModelMoved(absent, { ...MOVED, conversation: "gone" });
    expect(absent.logs.join("\n")).toContain("the moved chat gone is not here");
    expect(absent.conversations.get("c1")!.lines).toEqual([]);

    // A host whose read answers nothing at all is logged too, never thrown.
    const host = new FakeHost();
    await saysModelMoved(host, { ...MOVED, conversation: "gone" });
    expect(host.logs.join("\n")).toContain("the moved line is not written");

    const conv = host.conversation("c1");
    conv.line = async () => {
      throw new Error("busy");
    };
    await saysModelMoved(host, MOVED);
    expect(host.logs.join("\n")).toContain("the moved line is not written");
  });

  it("is registered where the harness asks, under the symbol Pi Roam spells itself", () => {
    createAccountsExtension(new FakeHost());
    const say = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("pi.model-moved")];
    expect(typeof say).toBe("function");
  });
});
