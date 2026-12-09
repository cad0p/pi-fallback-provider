/**
 * Wiring test for the two ways to stop a waiting fallback switch: the TUI
 * Escape watcher and the `/fallback-cancel` command. Driven through the real
 * factory — the real boundary handler, the real episode pacing, the real
 * command — because the point is that pi keeps owning Escape.
 *
 * Nothing outside a temp agent dir is read or written.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piFallbackProvider, { watchEscapeKey } from "./index";
import { scopedEntries } from "./test-fakes";

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> };
type TerminalInput = (data: string) => { consume?: boolean; data?: string } | undefined;

const MODEL_A = { provider: "a", id: "m1" };
const MODEL_B = { provider: "b", id: "m2" };

interface FakeUi {
  /** Every terminal input listener the extension registered. */
  listeners: TerminalInput[];
  unsubscribed: number;
  notify: ReturnType<typeof vi.fn>;
  setStatus: ReturnType<typeof vi.fn>;
}

interface Harness {
  fire: (event: unknown, ctx: ExtensionContext) => Promise<unknown>;
  command: (name: string) => Command | undefined;
  ui: FakeUi;
  state: { model: { provider: string; id: string } | undefined };
  /** "<provider>/<id>" of every pi.setModel the extension asked for. */
  switched: string[];
}

function harness(options: { mode: "tui" | "rpc" }): { pi: Harness; ctx: ExtensionContext } {
  const ui: FakeUi = {
    listeners: [],
    unsubscribed: 0,
    notify: vi.fn(),
    setStatus: vi.fn(),
  };
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const state: { model: { provider: string; id: string } | undefined } = {
    model: { ...MODEL_A },
  };
  const switched: string[] = [];

  const api = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: () => {},
    unregisterProvider: () => {},
    // pi.events: the alias map is published here; this file asserts the
    // fallback/cancel wiring, not the event contract.
    events: { emit: () => {}, on: () => () => {} },
    registerCommand: (name: string, command: Command) => {
      commands.set(name, command);
    },
    setModel: async (model: { provider: string; id: string }) => {
      switched.push(`${model.provider}/${model.id}`);
      state.model = { provider: model.provider, id: model.id };
      return true;
    },
    setThinkingLevel: () => {},
  };

  piFallbackProvider(api as never);

  const ctx = {
    hasUI: true,
    mode: options.mode,
    cwd: "/tmp",
    ui: {
      notify: ui.notify,
      setStatus: ui.setStatus,
      ...(options.mode === "tui"
        ? {
            onTerminalInput: (listener: TerminalInput) => {
              ui.listeners.push(listener);
              return () => {
                ui.unsubscribed += 1;
              };
            },
          }
        : {}),
    },
    get model() {
      return state.model;
    },
    scopedModels: scopedEntries(["a/m1", "b/m2"]),
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      getAvailable: () => [MODEL_A, MODEL_B],
    },
    sessionManager: {
      getBranch: () => [
        { id: "e1", type: "message", message: { role: "assistant", stopReason: "error" } },
      ],
    },
    signal: undefined,
    isIdle: () => false,
    isProjectTrusted: () => true,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
    thinkingLevel: "off",
  } as unknown as ExtensionContext;

  return {
    pi: {
      fire: async (event, fireCtx) => {
        const list = handlers.get("agent_before_settle") ?? [];
        let result: unknown;
        for (const handler of list) result = await handler(event, fireCtx);
        return result;
      },
      command: (name) => commands.get(name),
      ui,
      state,
      switched,
    },
    ctx,
  };
}

/** The error branch the boundary handler turns into a fallback switch. */
function errorEvent() {
  return {
    type: "agent_before_settle",
    outcome: "error",
    entries: [],
    continue: false,
    context: {
      contextEntries: [
        { sourceEntry: { id: "e1" }, messages: [{ role: "assistant", stopReason: "error" }] },
      ],
      canContinue: false,
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Two switches close the first pass; the next boundary waits the delay. */
async function reachWaitingBoundary(pi: Harness, ctx: ExtensionContext): Promise<void> {
  await pi.fire(errorEvent(), ctx);
  await pi.fire(errorEvent(), ctx);
  expect(pi.switched).toHaveLength(2);
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let agentDir: string;
let previousAgentDir: string | undefined;
let previousDelay: string | undefined;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-fallback-cancel-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  previousDelay = process.env.PI_FALLBACK_DELAY_MS;
  process.env.PI_FALLBACK_DELAY_MS = "2000";
  process.env.PI_FALLBACK_MAX_DELAY_MS = "2000";
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousDelay === undefined) delete process.env.PI_FALLBACK_DELAY_MS;
  else process.env.PI_FALLBACK_DELAY_MS = previousDelay;
  delete process.env.PI_FALLBACK_MAX_DELAY_MS;
  rmSync(agentDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// TUI Escape watcher
// ---------------------------------------------------------------------------

describe("Escape stops the waiting switch (TUI)", () => {
  it("settles on Escape without switching, and leaves the key to pi", async () => {
    const { pi, ctx } = harness({ mode: "tui" });
    await reachWaitingBoundary(pi, ctx);
    expect(pi.ui.listeners).toHaveLength(0); // nothing is waiting yet

    const started = Date.now();
    const pending = pi.fire(errorEvent(), ctx);
    await tick();
    expect(pi.ui.listeners).toHaveLength(1);
    const send = pi.ui.listeners[0];

    // Input pi would not read as Escape must not cancel anything.
    expect(send("\x1b[A")).toBeUndefined();
    expect(send("a")).toBeUndefined();
    expect(send("\x1b[27;5u")).toBeUndefined();
    await tick();
    expect(pi.switched).toHaveLength(2);

    // Escape: observed, never consumed or rewritten.
    expect(send("\x1b")).toBeUndefined();
    await expect(pending).resolves.toBeUndefined();

    expect(Date.now() - started).toBeLessThan(1_000); // far below the 2s wait
    expect(pi.switched).toHaveLength(2);
    expect(pi.ui.unsubscribed).toBe(1);
  });

  it("ignores a Kitty key *release* for Escape, like pi does", async () => {
    const { pi, ctx } = harness({ mode: "tui" });
    await reachWaitingBoundary(pi, ctx);

    const pending = pi.fire(errorEvent(), ctx);
    await tick();
    expect(pi.ui.listeners[0]("\x1b[27;1:3u")).toBeUndefined();
    await tick();
    // Still waiting: a spurious cancel would have returned the handler, and the
    // disposer runs on every exit path, so this is the sharp signal.
    expect(pi.ui.unsubscribed).toBe(0);

    pi.ui.listeners[0]("\x1b[27u"); // the press
    await expect(pending).resolves.toBeUndefined();
    expect(pi.ui.unsubscribed).toBe(1);
    expect(pi.switched).toHaveLength(2);
  });

  it("accepts the Kitty encoding of Escape too", async () => {
    const { pi, ctx } = harness({ mode: "tui" });
    await reachWaitingBoundary(pi, ctx);

    const pending = pi.fire(errorEvent(), ctx);
    await tick();
    expect(pi.ui.listeners[0]("\x1b[27u")).toBeUndefined();
    await expect(pending).resolves.toBeUndefined();
    expect(pi.switched).toHaveLength(2);
  });

  it("does not leak the cancel into the next wait", async () => {
    process.env.PI_FALLBACK_DELAY_MS = "100";
    const { pi, ctx } = harness({ mode: "tui" });
    await reachWaitingBoundary(pi, ctx);

    const cancelled = pi.fire(errorEvent(), ctx);
    await tick();
    pi.ui.listeners[0]("\x1b");
    await expect(cancelled).resolves.toBeUndefined();
    expect(pi.switched).toHaveLength(2);

    // Same episode, one more boundary: it waits again and switches.
    const next = pi.fire(errorEvent(), ctx);
    await tick();
    await expect(next).resolves.toMatchObject({ continue: true });
    expect(pi.switched).toHaveLength(3);
    expect(pi.switched[2]).toBe("b/m2");
  });
});

// ---------------------------------------------------------------------------
// /fallback-cancel
// ---------------------------------------------------------------------------

describe("/fallback-cancel", () => {
  it("stops a waiting switch in a mode with no terminal input", async () => {
    const { pi, ctx } = harness({ mode: "rpc" });
    await reachWaitingBoundary(pi, ctx);

    const started = Date.now();
    const pending = pi.fire(errorEvent(), ctx);
    await tick();

    const command = pi.command("fallback-cancel");
    expect(command).toBeDefined();
    await command?.handler("", ctx);
    await expect(pending).resolves.toBeUndefined();

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(pi.switched).toHaveLength(2);
    expect(pi.ui.notify).toHaveBeenCalledWith("Fallback switch cancelled.", "info");
  });

  it("says so when nothing is waiting", async () => {
    const { pi, ctx } = harness({ mode: "rpc" });

    await pi.command("fallback-cancel")?.handler("", ctx);

    expect(pi.ui.notify).toHaveBeenCalledWith("No fallback switch is waiting.", "info");
  });
});

// ---------------------------------------------------------------------------
// watchEscapeKey on its own
// ---------------------------------------------------------------------------

describe("watchEscapeKey", () => {
  function recording() {
    const listeners: TerminalInput[] = [];
    let unsubscribed = 0;
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        onTerminalInput: (listener: TerminalInput) => {
          listeners.push(listener);
          return () => {
            unsubscribed += 1;
          };
        },
      },
    } as unknown as ExtensionContext;
    return { ctx, listeners, get unsubscribed() { return unsubscribed; } };
  }

  it.each(["\x1b", "\x1b[27u", "\x1b[27;1u"])("cancels on %j", (data) => {
    const recorder = recording();
    const onCancel = vi.fn();
    watchEscapeKey(recorder.ctx, onCancel, () => {});
    expect(recorder.listeners[0](data)).toBeUndefined();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it.each(["\x1b[A", "\x1bOP", "\x1ba", "\x1b\r", "a", "\x1b[27;5u", "\x1b[27;1:3u"])(
    "ignores %j (pi would not read it as Escape, or drops it)",
    (data) => {
      const recorder = recording();
      const onCancel = vi.fn();
      watchEscapeKey(recorder.ctx, onCancel, () => {});
      expect(recorder.listeners[0](data)).toBeUndefined();
      expect(onCancel).not.toHaveBeenCalled();
    },
  );

  it("is a no-op outside the TUI", () => {
    const recorder = recording();
    const onCancel = vi.fn();
    const ctx = { ...recorder.ctx, mode: "rpc" } as unknown as ExtensionContext;
    const stop = watchEscapeKey(ctx, onCancel, () => {});
    expect(recorder.listeners).toHaveLength(0);
    expect(() => stop()).not.toThrow();
  });

  it("is a no-op when the build exposes no terminal input", () => {
    const onCancel = vi.fn();
    const ctx = { mode: "tui", hasUI: true, ui: {} } as unknown as ExtensionContext;
    expect(() => watchEscapeKey(ctx, onCancel, () => {})()).not.toThrow();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("survives a build whose subscription throws", () => {
    const onCancel = vi.fn();
    const debug = vi.fn();
    const ctx = {
      mode: "tui",
      hasUI: true,
      ui: {
        onTerminalInput: () => {
          throw new Error("nope");
        },
      },
    } as unknown as ExtensionContext;
    const stop = watchEscapeKey(ctx, onCancel, debug);
    expect(() => stop()).not.toThrow();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("Could not watch Escape"));
  });

  it("cannot break input when the matcher throws", () => {
    const recorder = recording();
    const onCancel = vi.fn();
    const debug = vi.fn();
    // A non-string datum is not a real TUI input; matchesKey throws on it.
    const stop = watchEscapeKey(recorder.ctx, onCancel, debug);
    expect(() => recorder.listeners[0](undefined as unknown as string)).not.toThrow();
    expect(onCancel).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("Escape watcher failed"));
    stop();
  });
});
