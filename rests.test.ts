import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { createRestStore, readRestFile, restFilePath, writeRestFile } from "./rests";

// The store every session on one machine reads: one file per pi agent directory,
// keyed by account. A rest is a promise to every session, not to the one that met
// the limit (2026-12-22: twelve dead accounts asked again by each new session).
describe("the shared rest store", () => {
  let dir: string;
  let file: string;
  const warn = () => {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fb-rests-"));
    file = restFilePath(dir);
  });

  it("answers no rests when no session has written one", () => {
    expect(readRestFile(file, warn)).toEqual({});
    expect(existsSync(file)).toBe(false);
  });

  it("a rest one session writes is what the next session reads", () => {
    const first = createRestStore(file, warn);
    first.mark("mistral-3-polimi", Date.UTC(2027, 0, 1), Date.UTC(2026, 11, 22));
    const second = createRestStore(file, warn);
    expect(second.read(Date.UTC(2026, 11, 22, 15, 8, 0))).toEqual({ "mistral-3-polimi": Date.UTC(2027, 0, 1) });
    expect(second.isResting("mistral-3-polimi", Date.UTC(2026, 11, 22, 15, 8, 0))).toBe(true);
  });

  it("a rest that is over is dropped when it is read, and the file is rewritten", () => {
    writeRestFile(file, { old: Date.UTC(2026, 11, 22, 9, 0, 0) }, warn);
    const store = createRestStore(file, warn);
    expect(store.read(Date.UTC(2026, 11, 22, 15, 0, 0))).toEqual({});
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({});
  });

  it("a file it cannot parse is no rests, never a thrown error", () => {
    writeFileSync(file, "{not json", "utf-8");
    const said: string[] = [];
    expect(readRestFile(file, (m) => said.push(m))).toEqual({});
    expect(said.length).toBe(1);
    writeFileSync(file, JSON.stringify({ a: "soon", b: -1, c: 1.5, ok: Date.UTC(2027, 0, 1) }), "utf-8");
    expect(readRestFile(file, warn)).toEqual({ ok: Date.UTC(2027, 0, 1) });
  });

  it("writes atomically: the temp file never outlives the write", () => {
    writeRestFile(file, { a: Date.UTC(2027, 0, 1), b: Date.UTC(2027, 1, 1) }, warn);
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(dir)).toEqual(["fallback-rests.json"]);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ a: Date.UTC(2027, 0, 1), b: Date.UTC(2027, 1, 1) });
  });

  it("a time not in the future clears the rest instead of writing it", () => {
    const store = createRestStore(file, warn);
    store.mark("a", Date.UTC(2027, 0, 1), Date.UTC(2026, 11, 22));
    store.mark("a", Date.UTC(2026, 11, 22), Date.UTC(2026, 11, 22));
    expect(store.read(Date.UTC(2026, 11, 22, 1, 0, 0))).toEqual({});
  });
});
