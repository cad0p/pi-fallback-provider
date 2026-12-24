import { describe, expect, it } from "vitest";

import { markedPayload, parseMarks, planPayload } from "./billing";
import createAccountsExtension, { type AccountsHost } from "./durable/index";

const API = "mistral-conversations";
const BODY = { model: "m", messages: [] };
const PLAN = { ...BODY, metadata: { call_source: "vibe_code" } };

describe("planPayload", () => {
  it("marks the plan row and every account of it", () => {
    expect(planPayload("mistral-plan", API, BODY)).toEqual(PLAN);
    expect(planPayload("mistral-plan-2", API, BODY)).toEqual(PLAN);
    expect(planPayload("mistral-plan-2-work", API, BODY)).toEqual(PLAN);
  });

  it("leaves the API row, its accounts and every other provider alone", () => {
    for (const account of ["mistral", "mistral-2", "mistral-2-plan", "mistral-planet", "anthropic", undefined]) {
      expect(planPayload(account, API, BODY)).toBeUndefined();
    }
  });

  it("leaves another API's body and a body that is no object alone", () => {
    expect(planPayload("mistral-plan", "openai-completions", BODY)).toBeUndefined();
    for (const body of [undefined, null, "x", [BODY]]) expect(planPayload("mistral-plan", API, body)).toBeUndefined();
  });

  it("keeps the metadata the body had, and does not touch the caller's object", () => {
    const body = { ...BODY, metadata: { trace: "t", call_source: "other" } };
    expect(planPayload("mistral-plan", API, body)?.metadata).toEqual({ trace: "t", call_source: "vibe_code" });
    expect(body.metadata.call_source).toBe("other");
  });
});

const RULE = { providers: "^mistral(-|$)", except: "-api$", body: { metadata: { call_source: "vibe_code" } } };
const MARKS = parseMarks(JSON.stringify({ version: 1, marks: [RULE] }));

describe("the person's request marks", () => {
  it("marks the accounts the rule names and leaves its exceptions alone", () => {
    for (const account of ["mistral", "mistral-2", "mistral-9-dev2"]) expect(markedPayload(account, BODY, MARKS)).toEqual(PLAN);
    for (const account of ["mistral-2-api", "mistralai", "anthropic", undefined]) {
      expect(markedPayload(account, BODY, MARKS)).toBeUndefined();
    }
  });

  it("marks only a chat request, keeps its metadata and the caller's object", () => {
    for (const body of [undefined, null, "x", [BODY], { model: "m", input: "x" }]) expect(markedPayload("mistral", body, MARKS)).toBeUndefined();
    const body = { ...BODY, metadata: { trace: "t" } };
    expect(markedPayload("mistral", body, MARKS)?.metadata).toEqual({ trace: "t", call_source: "vibe_code" });
    expect(body.metadata).toEqual({ trace: "t" });
  });

  it("skips what it cannot read, and keeps the rules beside it", () => {
    for (const text of ["", "[]", "{}", '{"marks":{}}']) expect(parseMarks(text)).toEqual([]);
    const bad = [null, {}, { ...RULE, providers: "(" }, { ...RULE, except: "(" }, { ...RULE, except: 1 }, { ...RULE, body: [] }];
    expect(parseMarks(JSON.stringify({ marks: [...bad, RULE] }))).toHaveLength(1);
  });
});

describe("the durable half's beforeProviderRequest", () => {
  const ask = (host: AccountsHost, provider: string) =>
    createAccountsExtension(host).hooks[0]!.handlers.beforeProviderRequest(
      { model: { provider, id: "m", api: API }, payload: BODY },
      { conversationId: "c1" },
    );

  it("reads the account from the request's model where the provider is the account (pc-agentd)", async () => {
    expect(await ask({}, "mistral-plan-2")).toEqual({ payload: PLAN });
    expect(await ask({}, "mistral")).toBeUndefined();
  });

  it("asks the host for the account where the provider is a thing's id (Pi Roam)", async () => {
    const host: AccountsHost = {
      accounts: {
        groups: () => [],
        accountOf: ({ provider }) => (provider === "thing-plan" ? "mistral-plan" : provider === "thing-api" ? "mistral" : undefined),
      },
    };
    expect(await ask(host, "thing-plan")).toEqual({ payload: PLAN });
    expect(await ask(host, "thing-api")).toBeUndefined();
    // The host's own word is the only one there: an id it cannot name is no account.
    expect(await ask(host, "mistral-plan")).toBeUndefined();
  });

  it("follows the host's request marks, and sends the request as it was when they cannot be read", async () => {
    expect(await ask({ requestMarks: () => MARKS }, "mistral-2")).toEqual({ payload: PLAN });
    expect(await ask({ requestMarks: () => MARKS }, "mistral-2-api")).toBeUndefined();
    expect(await ask({ requestMarks: () => Promise.reject(new Error("no file")) }, "mistral-2")).toBeUndefined();
  });

  it("sends the request as it was when the host cannot say, and logs why", async () => {
    const logs: string[] = [];
    const host: AccountsHost = {
      accounts: { groups: () => [], accountOf: () => Promise.reject(new Error("no store")) },
      log: (message) => logs.push(message),
    };
    expect(await ask(host, "thing-plan")).toBeUndefined();
    expect(logs.join()).toContain("no store");
  });
});
