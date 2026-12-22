import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { beforeEach, describe, expect, it } from "vitest";

import { MAX_REST_MS } from "./classify";
import { clearRest, createRestStore, pruneRests, readRests, restFile, restsDir, writeRest } from "./rests";

// The store every session on one machine reads: one file per account, so a mark
// writes only what it owns and no other writer can lose it (owner review,
// 2026-12-22: a single map lost 276 of 600 concurrent marks).
describe("the shared rest store", () => {
  let dir: string;
  const warn = () => {};
  const NOW = Date.UTC(2026, 11, 22, 15, 8, 0);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fb-rests-"));
    dir = restsDir(dir);
  });

  it("answers no rests when no session has written one, and writes nothing", () => {
    expect(readRests(dir, warn, NOW)).toEqual({});
    expect(existsSync(dir)).toBe(false);
  });

  it("one file per account: a rest one session writes is what the next one reads", () => {
    const first = createRestStore(dir, warn);
    first.mark("mistral-3-polimi", Date.UTC(2027, 0, 1), NOW);
    first.mark("mistral-6-api", Date.UTC(2027, 0, 2), NOW);
    expect(readdirSync(dir).sort()).toEqual(["mistral-3-polimi.json", "mistral-6-api.json"].sort());
    const second = createRestStore(dir, warn);
    expect(second.read(Date.UTC(2026, 11, 22, 16, 0, 0))).toEqual({
      "mistral-3-polimi": Date.UTC(2027, 0, 1),
      "mistral-6-api": Date.UTC(2027, 0, 2),
    });
    expect(second.isResting("mistral-3-polimi", NOW)).toBe(true);
  });

  it("a rest that is over is not a rest, and prune deletes its file", () => {
    writeRest(dir, "old", Date.UTC(2026, 11, 22, 9, 0, 0), warn, Date.UTC(2026, 11, 22, 8, 0, 0));
    expect(readRests(dir, warn, NOW)).toEqual({});
    // Reading never writes: the dead file is still there until a prune.
    expect(existsSync(restFile(dir, "old"))).toBe(true);
    pruneRests(dir, NOW, warn);
    expect(existsSync(restFile(dir, "old"))).toBe(false);
  });

  it("deleting an account's file clears its rest", () => {
    writeRest(dir, "a", Date.UTC(2027, 0, 1), warn, NOW);
    expect(readRests(dir, warn, NOW)).toEqual({ a: Date.UTC(2027, 0, 1) });
    clearRest(dir, "a", warn);
    expect(readRests(dir, warn, NOW)).toEqual({});
  });

  it("a file it cannot use is no rest and one warning, never a thrown error", () => {
    writeRest(dir, "a", Date.UTC(2027, 0, 1), warn, NOW);
    writeFileSync(join(dir, "broken.json"), "{not json", "utf-8");
    writeFileSync(join(dir, "foreign.json"), JSON.stringify({ b: "soon", c: -1, d: 1.5 }), "utf-8");
    const said: string[] = [];
    expect(readRests(dir, (m) => said.push(m), NOW)).toEqual({ a: Date.UTC(2027, 0, 1) });
    expect(said.length).toBe(1);
  });

  it("writes atomically: the temp file never outlives the write", () => {
    writeRest(dir, "a", Date.UTC(2027, 0, 1), warn, NOW);
    expect(readdirSync(dir)).toEqual(["a.json"]);
    expect(JSON.parse(readFileSync(restFile(dir, "a"), "utf-8"))).toEqual({ a: Date.UTC(2027, 0, 1) });
  });

  it("clamps at 90 days: a provider that names 9999 cannot hold an account for years", () => {
    writeRest(dir, "a", Date.UTC(9999, 0, 1), warn, NOW);
    expect(readRests(dir, warn, NOW)).toEqual({ a: NOW + MAX_REST_MS });
    // ... and a file written by something else is clamped on the way in too.
    writeFileSync(join(dir, "b.json"), JSON.stringify({ b: Date.UTC(9999, 0, 1) }), "utf-8");
    expect(readRests(dir, warn, NOW).b).toBe(NOW + MAX_REST_MS);
  });

  it("a later, shorter rest never shortens one already there", () => {
    const store = createRestStore(dir, warn);
    store.mark("a", NOW + 21 * 86_400_000, NOW);
    store.mark("a", NOW + 3_600_000, NOW);
    expect(store.read(NOW)).toEqual({ a: NOW + 21 * 86_400_000 });
  });

  it("two processes marking at once lose nothing", async () => {
    // The same shape the reviewer's probe used: 300 marks in each of two
    // processes, on one directory. A single JSON map kept 24 of 600.
    const script = join(dir, "..", "marker.mjs");
    writeFileSync(
      script,
      [
        `import { createRestStore } from ${JSON.stringify(join(process.cwd(), "rests.ts"))};`,
        "const [dir, prefix] = process.argv.slice(2);",
        "const store = createRestStore(dir);",
        "const now = Date.now();",
        "for (let i = 0; i < 300; i += 1) store.mark(`${prefix}-${i}`, now + 3_600_000, now);",
      ].join("\n"),
      "utf-8",
    );
    const run = (prefix: string) =>
      new Promise<number>((resolve) => {
        const child = spawn(process.execPath, ["--experimental-strip-types", script, dir, prefix], { stdio: "ignore" });
        child.on("exit", (code) => resolve(code ?? 1));
      });
    const codes = await Promise.all([run("a"), run("b")]);
    expect(codes).toEqual([0, 0]);
    const rests = readRests(dir, warn, Date.now());
    expect(Object.keys(rests)).toHaveLength(600);
    for (const prefix of ["a", "b"]) {
      for (let i = 0; i < 300; i += 1) expect(rests[`${prefix}-${i}`]).toBeDefined();
    }
  });
});
