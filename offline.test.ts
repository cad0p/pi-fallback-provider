/**
 * A failure to reach the network is not a failing ACCOUNT (issue #65).
 *
 * Owner report, 2026-12-22: the laptop's Wi-Fi was off 16:36–16:52Z, every one of
 * ~18 running agents printed "fetch failed" / "getaddrinfo EAI_AGAIN", and the
 * fallback treated each one as a failing account: the whole candidate ring was
 * walked about seven times (~110 errors per account), the per-hop delay reached
 * its 60s cap, and after the network came back each agent spent up to 12 more
 * minutes hopping through accounts that were out until 2027.
 *
 * What these tests pin, in the order the extension meets them:
 *  - a transport failure rests nothing and is not the account's (no rest file);
 *  - the FIRST one moves on once — that is the only way to learn whether another
 *    endpoint answers, and a provider that is down must still fall over;
 *  - the second, with no provider answer in between, IS the network: the run
 *    keeps its account, says one plain line, and waits one 5s interval;
 *  - the wait never grows and never walks, so hours offline cost one failed
 *    request per interval and not a ring pass;
 *  - the pacing delay does not carry over: a hop the account's own answer
 *    explains (a 402, a limit with a reset) is immediate, even at the 60s cap;
 *  - Escape / /fallback-cancel stops the offline wait like any other.
 *
 * The waits and the line are written out here, not imported: a test that goes
 * red on the previous head cannot import a name that head does not have, and the
 * words are part of the promise to a person anyway.
 */

import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";

import { STATUS_KEY, createBoundaryHandler, createEpisodeState } from "./boundary";
import type {
  AgentBeforeSettleEventLike,
  BoundaryContextLike,
  BoundaryDeps,
  BranchEntryLike,
  ProjectedEntryLike,
} from "./boundary";
import { createRestStore, restsDir } from "./rests";
import { scopedEntries } from "./test-fakes";

// boundary.ts's OFFLINE_WAIT_MS, OFFLINE_MESSAGE, OFFLINE_STATUS.
const WAIT_MS = 5_000;
const OFFLINE_LINE = "You're offline. Waiting for the network.";
const OFFLINE_STATUS = "⚠ offline — waiting for the network";

// What the agents really printed while the Wi-Fi was off, and what an account
// that answered prints. The first is a network failure, the second is the
// account's own answer: a spent monthly plan that resets on a date.
const EAI_AGAIN = "Connection error.: getaddrinfo EAI_AGAIN api.mistral.ai";
const FETCH_FAILED = "fetch failed";
const QUOTA =
  'Mistral API error (402): {"message":"Your plan\'s monthly included Vibe usage is used up · resets 2027-01-01 00:00 UTC."}';

function scope(): ScopedModel[] {
  return scopedEntries(["a/m1", "b/m2"]);
}

function tailError(id: string): ProjectedEntryLike {
  return {
    sourceEntry: { id, type: "message" },
    messages: [{ role: "assistant", stopReason: "error" }],
  };
}

function errored(text: string, provider: string): BranchEntryLike {
  return {
    id: "e1",
    type: "message",
    message: { role: "assistant", stopReason: "error", errorMessage: text, provider },
  };
}

function makeContext(
  options: { branch?: BranchEntryLike[]; model?: { provider: string; id: string } } = {},
): BoundaryContextLike {
  const scopedModels = scope();
  return {
    sessionManager: { getBranch: () => options.branch ?? [] },
    scopedModels,
    model: options.model ?? { provider: "a", id: "m1" },
    modelRegistry: {
      find: (provider, id) =>
        scopedModels.some((entry) => entry.model.provider === provider && entry.model.id === id)
          ? { provider, id }
          : undefined,
      getAvailable: () =>
        scopedModels.map((entry) => ({ provider: entry.model.provider, id: entry.model.id })),
    },
    hasUI: true,
    ui: { notify: vi.fn(), setStatus: vi.fn() },
  };
}

/** The settle event for an errored attempt, as pi emits it. */
function makeEvent(): AgentBeforeSettleEventLike {
  return {
    type: "agent_before_settle",
    outcome: "error",
    entries: [],
    continue: false,
    context: { contextEntries: [tailError("e1")], canContinue: false },
  };
}

function makeDeps(overrides: Partial<BoundaryDeps> = {}): BoundaryDeps {
  return {
    setModel: vi.fn(async () => true),
    getCursor: () => 0,
    setCursor: vi.fn(),
    debug: vi.fn(),
    episode: createEpisodeState(),
    delay: { baseMs: 2_000, maxMs: 60_000 },
    sleep: vi.fn(async () => {}),
    ...overrides,
  };
}

/** A context whose last errored attempt is on `current` ("a/m1") and names `provider`. */
function at(current: string, text: string, provider: string): BoundaryContextLike {
  const slash = current.indexOf("/");
  return makeContext({
    branch: [errored(text, provider)],
    model: { provider: current.slice(0, slash), id: current.slice(slash + 1) },
  });
}

function said(ctx: BoundaryContextLike): string[] {
  return (ctx.ui.notify as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) =>
    String(call[0]),
  );
}

describe("a network failure is not the account's failure", () => {
  it("keeps the same account and waits one interval while the network is out", async () => {
    const deps = makeDeps();
    const handler = createBoundaryHandler(deps);

    // The first transport failure moves on ONCE: another endpoint either answers
    // (a provider that is down, and the run falls over) or it does not.
    const first = await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a"));
    expect(first?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenCalledWith({ provider: "b", id: "m2" });
    expect(deps.sleep).not.toHaveBeenCalled();

    // The second endpoint fails the same way: the network is out. Same account,
    // one plain line, one 5s wait, and no further switch.
    const ctx = at("b/m2", FETCH_FAILED, "b");
    const second = await handler(makeEvent(), ctx);

    expect(second?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenCalledTimes(1);
    expect(deps.sleep).toHaveBeenCalledTimes(1);
    expect(deps.sleep).toHaveBeenCalledWith(WAIT_MS, expect.anything());
    expect(said(ctx)).toEqual([OFFLINE_LINE]);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, OFFLINE_STATUS);
  });

  it("does not spin when the network is out for hours: one interval, same account, one line", async () => {
    const deps = makeDeps();
    const handler = createBoundaryHandler(deps);

    await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a")); // the evidence hop
    // One context for the whole stretch, so what the person was told accumulates.
    const ctx = at("b/m2", FETCH_FAILED, "b");
    for (let turn = 0; turn < 24; turn++) {
      const result = await handler(makeEvent(), ctx);
      expect(result?.continue).toBe(true);
    }

    // One switch for the whole offline stretch, and never a second.
    expect(deps.setModel).toHaveBeenCalledTimes(1);
    expect(deps.setCursor).toHaveBeenCalledTimes(1);
    // 24 waits, every one exactly one interval: no growth, no ring walk.
    expect(deps.sleep).toHaveBeenCalledTimes(24);
    const waits = (deps.sleep as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(
      (call) => call[0],
    );
    expect(waits.every((ms) => ms === WAIT_MS)).toBe(true);
    // The person is told once, not 24 times.
    expect(said(ctx)).toEqual([OFFLINE_LINE]);
  });

  it("writes no rest for an offline error", async () => {
    const dir = restsDir(mkdtempSync(join(tmpdir(), "fb-offline-")));
    const deps = makeDeps({ rests: createRestStore(dir, () => {}) });
    const handler = createBoundaryHandler(deps);

    await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a")); // the evidence hop
    await handler(makeEvent(), at("b/m2", FETCH_FAILED, "b")); // the offline wait

    // Neither the hop nor the wait may take an account out for every session on
    // the machine: the network says nothing about the account.
    expect(existsSync(dir)).toBe(false);
  });

  it("falls over when one endpoint is down and another answers", async () => {
    const deps = makeDeps();
    const handler = createBoundaryHandler(deps);

    // Endpoint a does not answer: move on (this is how a dead provider is told
    // from a dead network — no guess, the next endpoint's answer).
    const first = await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a"));
    expect(first?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenCalledWith({ provider: "b", id: "m2" });
    expect(deps.sleep).not.toHaveBeenCalled();

    // Endpoint b ANSWERS (a spent plan): the network is up, so the run falls over
    // at once — no wait, even with the pacing counter at its cap.
    deps.episode.switches = 40;
    const answered = await handler(makeEvent(), at("b/m2", QUOTA, "b"));
    expect(answered?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenLastCalledWith({ provider: "a", id: "m1" });
    expect(deps.sleep).not.toHaveBeenCalled();

    // And the answer cleared the evidence: the next transport failure is that
    // endpoint's own trouble again, so it moves on instead of waiting.
    const again = await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a"));
    expect(again?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenCalledTimes(3);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("tries the next account at once when the account itself says 402", async () => {
    // The 60s cap used to carry over the outage: after the network was back each
    // spent account cost another minute before the next one was tried.
    const deps = makeDeps({ episode: { attempts: 9, firstErrorAt: 0, switches: 40 } });
    const handler = createBoundaryHandler(deps);

    const result = await handler(makeEvent(), at("a/m1", QUOTA, "a"));

    expect(result?.continue).toBe(true);
    expect(deps.setModel).toHaveBeenCalledWith({ provider: "b", id: "m2" });
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("stops the offline wait when the person cancels", async () => {
    let cancel: (() => void) | undefined;
    const stopWatching = vi.fn();
    const deps = makeDeps({
      // The injected sleep only ends, like the real one, when the wait is aborted.
      sleep: (_ms: number, signal?: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
      watchCancel: (_ctx, onCancel) => {
        cancel = onCancel;
        return stopWatching;
      },
    });
    const handler = createBoundaryHandler(deps);
    await handler(makeEvent(), at("a/m1", EAI_AGAIN, "a")); // the evidence hop

    const ctx = at("b/m2", FETCH_FAILED, "b");
    const pending = handler(makeEvent(), ctx);
    await new Promise((resolve) => setTimeout(resolve, 5)); // reach the wait
    expect(cancel).toBeDefined();
    cancel?.();
    await expect(pending).resolves.toBeUndefined();

    expect(deps.setModel).toHaveBeenCalledTimes(1); // the hop only
    expect(stopWatching).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, undefined);
  });
});
