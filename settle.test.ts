import { describe, expect, it, vi } from "vitest";

import { createEpisodeState } from "./policy.ts";
import { isPersonStop, isTerminalError, runSettleSwitch } from "./settle.ts";

const delayOff = { baseMs: 0, maxMs: 0 };
const debug = (): void => {};

function options<T>(over: Partial<Parameters<typeof runSettleSwitch<T>>[0]> = {}) {
  return {
    candidates: [] as readonly T[],
    label: (candidate: T) => String(candidate),
    episode: createEpisodeState(),
    delay: delayOff,
    cycleLength: 1,
    switchTo: async () => true,
    debug,
    ...over,
  };
}

describe("isTerminalError: the CLI's rule, and the two limits", () => {
  it("counts every error the host settled on", () => {
    expect(isTerminalError({ kind: "error" })).toBe(true);
    expect(isTerminalError({ kind: "unanswered", reason: "model_error" })).toBe(true);
  });

  it("never counts a person's stop or a run that answered", () => {
    expect(isTerminalError({ kind: "aborted" })).toBe(false);
    expect(isPersonStop({ kind: "aborted" })).toBe(true);
    expect(isTerminalError({ kind: "completed" })).toBe(false);
    expect(isTerminalError({ kind: "answered" })).toBe(false);
    expect(isTerminalError({ kind: "unanswered", reason: "aborted" })).toBe(false);
  });
});

describe("runSettleSwitch", () => {
  it("switches to the first candidate that takes it and counts the switch", async () => {
    const episode = createEpisodeState();
    const result = await runSettleSwitch(options({ candidates: ["a", "b"], episode }));
    expect(result).toEqual({ outcome: "switched", candidate: "a" });
    expect(episode.switches).toBe(1);
  });

  it("skips a candidate that refuses or throws and takes the next", async () => {
    const tried: string[] = [];
    const result = await runSettleSwitch(
      options({
        candidates: ["a", "b", "c"],
        switchTo: async (candidate: string) => {
          tried.push(candidate);
          if (candidate === "a") return false;
          if (candidate === "b") throw new Error("no route");
          return true;
        },
      }),
    );
    expect(tried).toEqual(["a", "b", "c"]);
    expect(result).toEqual({ outcome: "switched", candidate: "c" });
  });

  it("tries each account at most once per turn, so a repeated error ends in one round", async () => {
    const tried = new Set<string>();
    const attempts: string[] = [];
    const switchTo = async (candidate: string): Promise<boolean> => {
      attempts.push(candidate);
      return false;
    };
    const first = await runSettleSwitch(options({ candidates: ["a", "b"], tried, switchTo }));
    expect(first).toEqual({ outcome: "none" });
    expect(attempts).toEqual(["a", "b"]);
    // The same turn again: neither account is tried a second time.
    const second = await runSettleSwitch(options({ candidates: ["a", "b"], tried, switchTo }));
    expect(second).toEqual({ outcome: "none" });
    expect(attempts).toEqual(["a", "b"]);
    expect([...tried].sort()).toEqual(["a", "b"]);
  });

  it("waits out the inter-attempt delay once a full pass has been made, and switches after it", async () => {
    const episode = createEpisodeState();
    episode.switches = 2; // one full pass of two candidates is already spent
    const slept: number[] = [];
    const result = await runSettleSwitch(
      options({
        candidates: ["a", "b"],
        episode,
        cycleLength: 2,
        delay: { baseMs: 2000, maxMs: 60000 },
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      }),
    );
    expect(slept).toEqual([2000]);
    expect(result).toEqual({ outcome: "switched", candidate: "a" });
  });

  it("passes no wait on the first pass", async () => {
    const slept: number[] = [];
    await runSettleSwitch(
      options({
        candidates: ["a", "b"],
        cycleLength: 2,
        delay: { baseMs: 2000, maxMs: 60000 },
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      }),
    );
    expect(slept).toEqual([]);
  });

  it("a person's cancel ends the wait and switches nothing", async () => {
    const episode = createEpisodeState();
    episode.switches = 1;
    const switchTo = vi.fn(async () => true);
    const watches: Array<() => void> = [];
    const result = await runSettleSwitch(
      options({
        candidates: ["a", "b"],
        episode,
        cycleLength: 1,
        delay: { baseMs: 2000, maxMs: 60000 },
        watchCancel: (onCancel: () => void) => {
          watches.push(onCancel);
          return () => {};
        },
        sleep: async (_ms: number, signal?: AbortSignal) => {
          // The watcher is installed before the wait; a cancel now is Escape in
          // the middle of the backoff.
          watches[0]?.();
          if (signal?.aborted) throw new Error("aborted");
        },
        switchTo,
      }),
    );
    expect(result).toEqual({ outcome: "cancelled" });
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("an empty candidate list switches nothing and waits nothing", async () => {
    const slept: number[] = [];
    const result = await runSettleSwitch(
      options({
        candidates: [] as string[],
        delay: { baseMs: 2000, maxMs: 60000 },
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      }),
    );
    expect(result).toEqual({ outcome: "none" });
    expect(slept).toEqual([]);
  });
});
