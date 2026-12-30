import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  clearResting,
  earliestRestEnd,
  isResting,
  markResting,
  nextAccount,
  pruneResting,
} from "./policy";
import type { RestingStored, RestingUntil } from "./policy";
import { SIGNED_OUT_REST_MS } from "./classify";

describe("resting accounts", () => {
  it("a fresh account is not resting", () => {
    expect(isResting(undefined, "anthropic", 100)).toBe(false);
    expect(isResting({}, "anthropic", 100)).toBe(false);
  });

  it("an account rests only while its time is in the future", () => {
    const resting: RestingUntil = { "anthropic-2": 200 };
    expect(isResting(resting, "anthropic-2", 100)).toBe(true);
    expect(isResting(resting, "anthropic-2", 200)).toBe(false);
    expect(isResting(resting, "anthropic-2", 300)).toBe(false);
    expect(isResting({ "anthropic-2": Number.NaN }, "anthropic-2", 100)).toBe(false);
  });

  it("markResting keeps the later of two times and never shortens a rest", () => {
    const resting: Record<string, number> = {};
    expect(markResting(resting, "anthropic-2", 500, 100)).toBe(true);
    expect(resting["anthropic-2"]).toBe(500);
    // A dateless limit an hour out must not shorten a monthly quota at 500
    // (owner review, 2026-12-22).
    expect(markResting(resting, "anthropic-2", 200, 100)).toBe(true);
    expect(resting["anthropic-2"]).toBe(500);
    // A later time wins.
    expect(markResting(resting, "anthropic-2", 900, 100)).toBe(true);
    expect(resting["anthropic-2"]).toBe(900);
    // A time not in the future adds nothing and clears nothing; clearing is
    // clearResting's own job.
    expect(markResting(resting, "anthropic-2", 100, 100)).toBe(true);
    expect(resting["anthropic-2"]).toBe(900);
    expect(markResting(resting, "anthropic-3", 50, 100)).toBe(false);
    expect(resting["anthropic-3"]).toBeUndefined();
    expect(markResting(resting, "anthropic-4", Number.NaN, 100)).toBe(false);
    expect(resting["anthropic-4"]).toBeUndefined();
  });

  it("clearResting forgets one account only", () => {
    const resting: Record<string, number> = { "anthropic-2": 500, "anthropic-3": 600 };
    clearResting(resting, "anthropic-2");
    expect(resting).toEqual({ "anthropic-3": 600 });
  });

  it("pruneResting drops expired and invalid rests", () => {
    const resting: Record<string, number> = {
      "anthropic-2": 50,
      "anthropic-3": 100,
      "anthropic-4": 400,
      "anthropic-5": Number.NaN,
    };
    pruneResting(resting, 100);
    expect(resting).toEqual({ "anthropic-4": 400 });
  });

  it("pruneResting drops a signed-out rest of the old length, a day, but none that is ours now or the provider's", () => {
    const now = 1_000_000_000;
    const DAY = 86_400_000;
    const kept: Record<string, RestingStored> = {
      ours: { until: now + SIGNED_OUT_REST_MS + 500, why: "signed-out" },
      provider: { until: now + DAY, why: "signed-out", reset: now + DAY },
      limit: { until: now + DAY, why: "limit" },
    };
    const resting: Record<string, RestingStored> = { ...kept, old: { until: now + DAY / 2, why: "signed-out" } };
    pruneResting(resting, now);
    expect(resting).toEqual(kept);
  });

  it("earliestRestEnd finds the soonest future rest in the order", () => {
    const resting = { "anthropic": 900, "anthropic-2": 500, "anthropic-3": 50, "other": 10 };
    expect(earliestRestEnd(["anthropic", "anthropic-2", "anthropic-3"], resting, 100)).toBe(500);
    expect(earliestRestEnd(["anthropic-3"], resting, 100)).toBeUndefined();
    expect(earliestRestEnd([], resting, 100)).toBeUndefined();
    expect(earliestRestEnd(["anthropic"], undefined, 100)).toBeUndefined();
    expect(earliestRestEnd(["anthropic"], { "anthropic": Number.NaN }, 100)).toBeUndefined();
  });
});

describe("nextAccount", () => {
  const order = ["anthropic", "anthropic-2", "anthropic-3"];

  it("moves to the next account in the person's order, wrapping around", () => {
    expect(nextAccount(order, "anthropic")).toBe("anthropic-2");
    expect(nextAccount(order, "anthropic-2")).toBe("anthropic-3");
    expect(nextAccount(order, "anthropic-3")).toBe("anthropic");
  });

  it("skips the current account even when it is the only one", () => {
    expect(nextAccount(["anthropic"], "anthropic")).toBeUndefined();
    expect(nextAccount([], "anthropic")).toBeUndefined();
  });

  it("starts at the first account when current is not in the order", () => {
    expect(nextAccount(order, "opencode")).toBe("anthropic");
  });

  it("skips resting accounts and returns undefined when all rest", () => {
    const resting = { "anthropic": 500 };
    expect(nextAccount(order, "anthropic-2", { resting, now: 100 })).toBe("anthropic-3");
    expect(nextAccount(order, "anthropic-3", { resting, now: 100 })).toBe("anthropic-2");
    expect(nextAccount(order, "anthropic-2", { resting, now: 500 })).toBe("anthropic-3");
    expect(nextAccount(order, "anthropic-3", { resting, now: 500 })).toBe("anthropic");
    const allResting = { "anthropic": 500, "anthropic-2": 500, "anthropic-3": 500 };
    expect(nextAccount(order, "anthropic", { resting: allResting, now: 100 })).toBeUndefined();
  });
});

describe("framework-free modules", () => {
  it.each(["accounts.ts", "policy.ts"])("%s imports neither pi nor Node", (file) => {
    const source = readFileSync(join(__dirname, file), "utf-8");
    expect(source).not.toContain("@earendil-works");
    expect(source).not.toMatch(/(?:from|import)\s*\(?\s*["']node:/);
  });
});
