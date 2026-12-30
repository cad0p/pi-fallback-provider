import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createSpentHandler, lastErroredAssistantMessage } from "./boundary";
import type { BoundaryContextLike } from "./boundary";
import { withUsedUp } from "./policy";
import { scopedEntries } from "./test-fakes";
import { readUsedUp, USED_UP_DIR, USED_UP_MAX_AGE_MS } from "./used-up";

const NOW = Date.UTC(2026, 11, 30, 1, 0, 0);
const HOUR = 3_600_000;

describe("the used-up files", () => {
  const dir = mkdtempSync(join(tmpdir(), "fb-used-up-"));
  const write = (name: string, value: unknown) => {
    mkdirSync(join(dir, USED_UP_DIR), { recursive: true });
    writeFileSync(join(dir, USED_UP_DIR, name), typeof value === "string" ? value : JSON.stringify(value));
  };

  it("are nobody's knowledge when they are missing or broken", () => {
    expect(readUsedUp(dir, NOW)).toEqual({});
    write("broken.json", "{ broken");
    write("list.json", [1]);
    write("null.json", null);
    expect(readUsedUp(dir, NOW)).toEqual({});
  });

  it("name the accounts that are used up now, by a read of the last day", () => {
    write("spent.json", { account: "spent", until: NOW + HOUR, at: NOW - 60_000 });
    write("back.json", { account: "back", until: NOW - 1, at: NOW - 60_000 });
    write("old.json", { account: "old", until: NOW + HOUR, at: NOW - USED_UP_MAX_AGE_MS - 1 });
    write("half.json.12.tmp", { account: "half", until: NOW + HOUR, at: NOW });
    expect(readUsedUp(dir, NOW)).toEqual({ spent: { until: NOW + HOUR, why: "limit", reset: NOW + HOUR } });
  });

  it("is added to the rests, and the later time stands", () => {
    const spent = { until: NOW + HOUR, why: "limit" as const, reset: NOW + HOUR };
    const longer = { until: NOW + 2 * HOUR, why: "credit" as const };
    const resting = { a: longer, b: NOW + 1 };
    expect(withUsedUp(resting, { a: spent, b: spent, c: spent })).toEqual({ a: longer, b: spent, c: spent });
    expect(resting).toEqual({ a: longer, b: NOW + 1 });
  });

  it("takes any account name", () => {
    write("odd.json", '{ "account": "__proto__", "until": ' + String(NOW + HOUR) + ', "at": ' + String(NOW) + " }");
    expect(Object.keys(withUsedUp({}, readUsedUp(dir, NOW)))).toContain("__proto__");
  });
});

describe("a CLI chat on an account that is known to be used up", () => {
  const spent = { until: NOW + HOUR, why: "limit" as const, reset: NOW + HOUR };
  const failed = (errorMessage: string, provider = "anthropic") => ({ role: "assistant", stopReason: "error", provider, errorMessage });
  const ctxOf = (...references: string[]) => {
    const scopedModels = scopedEntries(references);
    return {
      scopedModels,
      model: scopedModels[0].model,
      modelRegistry: { getAvailable: () => scopedModels.map(({ model }) => model) },
    } as unknown as BoundaryContextLike;
  };
  const two = ctxOf("anthropic/m", "anthropic-2/m");
  const handler = (usedUp: Record<string, typeof spent>) => createSpentHandler({ getCursor: () => 0, debug: vi.fn(), usedUp: () => usedUp, now: () => NOW });

  it("ends pi's own retries, and the provider's words are read without what was added", () => {
    const message = handler({ anthropic: spent })({ message: failed("429 rate_limit_error") }, two)?.message;
    expect(message?.errorMessage).toBe("429 rate_limit_error (quota exceeded: this account is used up until 2026-12-30 02:00 UTC)");
    const branch = [{ type: "message", id: "e1", message }] as unknown as Parameters<typeof lastErroredAssistantMessage>[0];
    expect(lastErroredAssistantMessage(branch)?.text).toBe("429 rate_limit_error");
  });

  it("leaves every other failure to pi", () => {
    expect(handler({})({ message: failed("429 rate_limit_error") }, two)).toBeUndefined();
    expect(handler({ anthropic: spent })({ message: failed("fetch failed") }, two)).toBeUndefined();
    expect(handler({ anthropic: spent })({ message: failed("429 rate_limit_error", "anthropic-2") }, two)).toBeUndefined();
    // Nothing to go on with: one account, or the other is used up too.
    expect(handler({ anthropic: spent })({ message: failed("429 rate_limit_error") }, ctxOf("anthropic/m"))).toBeUndefined();
    expect(handler({ anthropic: spent, "anthropic-2": spent })({ message: failed("429 rate_limit_error") }, two)).toBeUndefined();
  });
});
