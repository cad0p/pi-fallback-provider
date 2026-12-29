// The accounts of a Pi Roam without a piercloud (roam/plain): the person's order, the rests, and the shared rules walking
// Pi Roam's own sign-ins. What needs a running Pi Roam (the page, the server's store) was tried in one, not here.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseAliasId } from "./accounts";
import { MAX_REST_MS } from "./classify";
import createAccountsExtension, {
  type AccountsHost,
  type ChatLine,
  type ConversationHost,
  type EntryLike,
  type LiveLike,
  MODEL_STOP_LINE_KIND,
  MODEL_WAIT_LINE_KIND,
} from "./durable/index";
import { localTimes } from "./roam/plain/clock";
import { accountIdOf, type AccountRow, arranged, awake, groupsOf, inOrder, labelsOf, rested, type RestRow, switched } from "./roam/plain/order";
import { type HeldSignIn, plainSource } from "./roam/plain/source";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const HOUR = 3_600_000;
const [A, B, C, P] = ["01a2bfb3-16da-7594-bbdc-07b2c967484a", "01a2bfb3-16da-7594-bbdc-07b2c967484b", "01a2bfb3-16da-7594-bbdc-07b2c967484c", "01a2bfb3-16da-7594-bbdc-07b2c967484f"] as const;
const ANTHROPIC = { providerType: "anthropic", name: "Anthropic" };
const signIn = (thing: string, name = "Anthropic", providerType = "anthropic") => ({ thing, name, providerType, ready: true });
const on = (...accounts: string[]): AccountRow[] => accounts.map((account) => ({ account, on: true }));

describe("the person's order", () => {
  it("lists the arranged ones first, then the others by age", () => {
    expect(inOrder([signIn(A), signIn(B), signIn(C)], on(C)).map(({ thing }) => thing)).toEqual([C, A, B]);
  });

  it("keeps every place when one is switched on, and both of two people's switches", () => {
    const shown = [A, B, C];
    const first = switched([], { account: C, on: true, shown });
    expect(first).toEqual([{ account: A, on: false }, { account: B, on: false }, { account: C, on: true }]);
    expect(switched(first, { account: A, on: true, shown })).toEqual([{ account: A, on: true }, { account: B, on: false }, { account: C, on: true }]);
    // A page that still shows the old order doesn't undo a move made meanwhile.
    expect(switched(arranged(first, [C, A, B]), { account: A, on: true, shown }).map(({ account }) => account)).toEqual([C, A, B]);
  });

  it("moves an account with its switch, and leaves the other providers' alone", () => {
    const rows = [{ account: P, on: true }, { account: A, on: true }, { account: B, on: false }];
    expect(arranged(rows, [B, A])).toEqual([{ account: P, on: true }, { account: B, on: false }, { account: A, on: true }]);
  });

  it("gives the rules only what is on, by provider, and nothing at first", () => {
    const all = [signIn(A), { ...signIn(B), ready: false }, signIn(C, "OpenAI", "openai")];
    expect(groupsOf(all, [])).toEqual([]);
    expect(groupsOf(all, on(B, A))).toEqual([
      { base: "anthropic", order: [accountIdOf(all[1]!), accountIdOf(all[0]!)], auto: true, accounts: [{ id: accountIdOf(all[1]!), servable: false }, { id: accountIdOf(all[0]!), servable: true }] },
    ]);
  });

  it("makes ids the shared rules read the provider from", () => {
    expect(parseAliasId(accountIdOf(signIn(A, "x", "opencode-go")))?.base).toBe("opencode-go");
  });

  it("numbers two of the same name by age, whatever their order", () => {
    expect([...labelsOf([signIn(B), signIn(A), signIn(C, "Work")]).entries()]).toEqual([[A, "Anthropic (1)"], [B, "Anthropic (2)"], [C, "Work"]]);
  });
});

describe("the rests", () => {
  it("keeps the later of two, caps it, and drops those that are over", () => {
    const old: RestRow = { account: B, until: NOW - 1, why: "limit" };
    const rests = rested([old], { account: A, until: NOW + 2 * HOUR, why: "limit", reset: NOW + 2 * HOUR }, NOW);
    expect(rests).toEqual([{ account: A, until: NOW + 2 * HOUR, why: "limit", reset: NOW + 2 * HOUR }]);
    expect(rested(rests, { account: A, until: NOW + HOUR, why: "error" }, NOW)).toEqual(rests);
    expect(rested([], { account: A, until: NOW + 9 * MAX_REST_MS, why: "limit" }, NOW)[0]!.until).toBe(NOW + MAX_REST_MS);
    expect(awake(rests, A, NOW)).toEqual([]);
  });
});

/** A chat on Pi Roam: its model names a sign-in, a failed message only the provider. */
class Chat implements ConversationHost {
  list: EntryLike[] = [{ id: "user-1", kind: "pi.user", model: [{ role: "user", content: "hello" }] }];
  state: LiveLike = {};
  ref: { provider: string; modelId: string };
  lines: ChatLine[] = [];
  continues = 0;
  constructor(thing: string) {
    this.ref = { provider: thing, modelId: "opus" };
  }
  async entries(query?: { order?: "ascending" | "descending" }, limit = 50) {
    return { items: (query?.order === "descending" ? [...this.list].reverse() : [...this.list]).slice(0, limit) };
  }
  async live() {
    return this.state;
  }
  async model() {
    return { ...this.ref };
  }
  async configure({ model }: { model: { provider: string; modelId: string } }) {
    this.ref = { provider: model.provider, modelId: model.modelId };
  }
  async continue() {
    this.continues++;
    this.state = {};
    return "placed" as const;
  }
  async line(line: ChatLine) {
    this.lines.push(line);
    this.list.push({ id: `line-${this.lines.length}`, kind: line.kind, data: line.data });
  }
}

function roam(chat: Chat, offered: Promise<unknown> = Promise.resolve()) {
  const pi = {
    now: NOW,
    signIns: [A, B, C].map((thing): HeldSignIn => ({ thing, provider: ANTHROPIC, listed: true, ready: true })),
    rows: [] as AccountRow[],
    rests: [] as RestRow[],
    offered,
    refuse: false,
    offers: new Map([A, B, C, P].map((thing) => [thing, ["opus"]])),
  };
  const source = plainSource(
    {
      given: Promise.resolve(),
      offered: pi.offered,
      signIns: () => pi.signIns,
      rows: () => pi.rows,
      rests: () => pi.rests,
      models: async () => [...pi.offers].map(([provider, models]) => ({ provider, name: provider === B ? "Work" : "Anthropic", models: models.map((model) => ({ model })) })),
      rest: async (rest) => {
        if (pi.refuse) throw new Error("refused");
        pi.rests = rested(pi.rests, rest, pi.now);
      },
      wake: async (account) => void (pi.rests = awake(pi.rests, account, pi.now)),
      log: () => {},
    },
    () => pi.now,
  );
  const host: AccountsHost = { ...source, conversation: () => chat, now: () => pi.now, delay: { baseMs: 0, maxMs: 0 } };
  const hook = createAccountsExtension(host).hooks[0]!.handlers;
  let runs = 0;
  /** One run that ends in `text`; a turn of the person's before it, unless it goes on from a switch. */
  const fail = async (text: string, turn: "new" | "same" = "new") => {
    const taskId = `t${++runs}`;
    if (turn === "new") chat.list.push({ id: `user-${taskId}`, kind: "pi.user", model: [{ role: "user", content: "again" }] });
    chat.list.push({
      id: `assistant-${taskId}`,
      kind: "pi.assistant",
      model: [{ role: "assistant", provider: "anthropic", api: "anthropic-messages", model: "opus", stopReason: "error", timestamp: pi.now, errorMessage: text, content: [] }],
    });
    chat.state = { runFailure: { taskId, reason: "model_error", detail: text, first: "user-1" } };
    await hook.onRunEnd({ kind: "unanswered", reason: "model_error", detail: text, taskId, last: `assistant-${taskId}` }, { conversationId: "c1" });
  };
  return { pi, source, fail };
}

const LIMIT = "429: usage limit reached, resets 5pm (UTC)";

describe("a chat in a Pi Roam from npm", () => {
  it("stays where it is until the person switched accounts on", async () => {
    const chat = new Chat(A);
    const { pi, fail } = roam(chat);
    await fail(LIMIT);
    expect([chat.ref.provider, chat.continues, chat.lines, pi.rests]).toEqual([A, 0, [], []]);
  });

  it("goes on with the next account that is on, says so by name, and lets the first one rest", async () => {
    const chat = new Chat(A);
    const { pi, fail } = roam(chat);
    pi.rows = [...on(A), { account: C, on: false }, ...on(B)];
    await fail(LIMIT);
    expect(chat.ref).toEqual({ provider: B, modelId: "opus" });
    expect(chat.continues).toBe(1);
    expect(chat.lines[0]!.text).toMatch(/^Switched from Anthropic(?: \(1\))? to Work: /);
    expect(pi.rests).toEqual([{ account: A, until: Date.UTC(2026, 11, 29, 17), why: "limit", reset: Date.UTC(2026, 11, 29, 17) }]);
  });

  it("stops when all are used up, and goes on again after the rest", async () => {
    const chat = new Chat(A);
    const { pi, fail } = roam(chat);
    pi.rows = on(A, B);
    await fail(LIMIT);
    await fail(LIMIT, "same");
    expect([chat.ref.provider, chat.continues]).toEqual([B, 1]);
    expect(chat.lines.at(-1)!.text).toContain("Every Anthropic account is resting; stopped");
    pi.now = Date.UTC(2026, 11, 29, 17, 1);
    await fail("429: usage limit reached");
    expect([chat.ref.provider, chat.continues]).toEqual([A, 2]);
  });

  it("follows an order changed while the chat runs", async () => {
    const chat = new Chat(A);
    const { pi, fail } = roam(chat);
    pi.rows = on(A, B, C);
    pi.rows = arranged(pi.rows, [A, C, B]);
    await fail(LIMIT);
    expect(chat.ref.provider).toBe(C);
  });

  it("skips an account that doesn't have the model", async () => {
    const chat = new Chat(A);
    const { pi, fail } = roam(chat);
    pi.rows = on(A, B, C);
    pi.offers.set(B, ["haiku"]);
    await fail(LIMIT);
    expect(chat.ref.provider).toBe(C);
  });

  it("moves a chat off a sign-in that is off, and never one off a project's sign-in or an endpoint", async () => {
    const off = new Chat(C);
    const first = roam(off);
    first.pi.rows = on(A, B);
    await first.fail(LIMIT);
    expect(off.ref.provider).toBe(A);

    for (const left of [{ provider: ANTHROPIC, listed: false }, { provider: undefined, listed: true }]) {
      const chat = new Chat(P);
      const { pi, fail } = roam(chat);
      pi.signIns.push({ thing: P, ready: true, ...left });
      pi.rows = on(A, B);
      await fail(LIMIT);
      expect([chat.ref.provider, chat.lines]).toEqual([P, []]);
    }
  });

  it("waits for the whole list of models, and not at all when nothing is on", async () => {
    let whole = (): void => {};
    const { source, pi } = roam(new Chat(A), new Promise<void>((resolve) => (whole = resolve)));
    expect(await source.accounts!.groups()).toEqual([]);
    const target = source.accounts!.modelFor!(accountIdOf(signIn(A)), "opus");
    expect(await Promise.race([target, new Promise((resolve) => setTimeout(resolve, 20, "waits"))])).toBe("waits");
    pi.rows = on(A);
    whole();
    expect(await target).toEqual({ provider: A, modelId: "opus" });
  });

  it("shows another chat's new rest after it ended one, and keeps a rest the server refused", async () => {
    const { source, pi } = roam(new Chat(A));
    const [a, b] = [accountIdOf(signIn(A)), accountIdOf(signIn(B))];
    const resting = source.resting!;
    pi.rests = [{ account: A, until: NOW + HOUR, why: "limit" }];
    const before = pi.rests;
    await resting.clear!(a);
    pi.rests = before;
    expect(resting.load()).toEqual({});
    pi.rests = [{ account: A, until: NOW + 2 * HOUR, why: "limit" }];
    expect(Object.keys(resting.load())).toEqual([a]);

    pi.rests = [];
    pi.refuse = true;
    await expect(resting.mark!(b, { until: NOW + HOUR, why: "limit" }, NOW)).rejects.toThrow("refused");
    // Also over an older rest of it that is past and not yet dropped, and for some minutes only.
    pi.rests = [{ account: B, until: NOW - 1, why: "limit" }];
    pi.now = NOW + 60_000;
    expect((await resting.load())[b]).toEqual({ until: NOW + HOUR, why: "limit" });
    pi.rests = [];
    pi.now = NOW + 5 * 60_000;
    expect(resting.load()).toEqual({});
  });

  it("names the next account in the status under a failing chat", () => {
    const { source, pi } = roam(new Chat(A));
    pi.rows = on(A, B);
    expect(source.accounts!.statusOf!(accountIdOf(signIn(B)), "opus")).toBe("Anthropic (2)/opus");
  });
});

describe("the times in a sentence", () => {
  const local = (text: string) => localTimes(text, NOW, "Europe/Dublin").replace(/\u202f/g, " ");
  const summer = Date.UTC(2026, 5, 29, 12, 0, 0);

  it("are the reader's own", () => {
    expect(localTimes("(resets 17:00 UTC)", summer, "Europe/Dublin")).toBe(`(resets ${new Date(Date.UTC(2026, 5, 29, 17)).toLocaleTimeString(undefined, { timeStyle: "short", timeZone: "Europe/Dublin" })})`);
    expect(local("a until 2027-03-22 23:30 UTC; b until 13:05 UTC")).toMatch(/^a until .*2027.*; b until 0?1:05 PM$|^a until .*2027.*; b until 13:05$/);
  });

  it("leaves what isn't one of them", () => {
    for (const text of ["17:00", "2027-03-22 12:00:05 UTC", "99:10 UTC", "until 2027-99-99 12:00 UTC", "resets 5pm (UTC)", "resets Jan 5, 23:30 UTC", "until 17:00 UTC+2", "try again at 17:00 UTC."]) expect(local(text)).toBe(text);
  });
});

describe("the npm package's Pi Roam plugin", () => {
  const read = (name: string): string => readFileSync(join(__dirname, name), "utf-8");

  it("is the one plugin the package lists, under the piercloud's name", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.chord.plugins).toEqual(["roam/plain"]);
    expect(pkg.keywords).toContain("pi-roam-plugin");
    expect(JSON.parse(read("roam/plain/plugin.json")).name).toBe(JSON.parse(read("plugin.json")).name);
    expect(read("roam/plain/plugin.ts")).toContain('plugin("pc.fallback-accounts")');
  });

  it("draws every line the shared rules write, but the two without words", () => {
    const kinds = [...read("durable/index.ts").matchAll(/_LINE_KIND = "(fallback\.[a-z-]+)"/g)].map(([, kind]) => kind!);
    const drawn = [...read("roam/plain/web.tsx").matchAll(/"(fallback\.[a-z-]+)"/g)].map(([, kind]) => kind!);
    expect(drawn.sort()).toEqual(kinds.filter((kind) => kind !== MODEL_WAIT_LINE_KIND && kind !== MODEL_STOP_LINE_KIND).sort());
  });

  it("never asks for a key", () => {
    for (const file of ["worker.ts", "source.ts", "server.ts", "settings.tsx", "web.tsx"]) {
      expect(read(`roam/plain/${file}`), file).not.toMatch(/\.authorize\b|signInAt|config-value/);
    }
  });
});
