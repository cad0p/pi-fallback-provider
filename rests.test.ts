import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { MAX_REST_MS, SIGNED_OUT_REST_MS } from "./classify";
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

  it("every reason the classifier can name survives its file, refused included", () => {
    // WHYS gates what is read back: a category missing from it is written and
    // then dropped, and the all-resting line says "did not record why" about a
    // cause we had (security read, 2026-12-24 — "refused" was missing).
    const first = createRestStore(dir, warn);
    first.mark("opencode-go-5", Date.UTC(2027, 0, 1), NOW, { why: "refused" });
    expect(first.entries(NOW)).toEqual({ "opencode-go-5": { until: Date.UTC(2027, 0, 1), why: "refused" } });
    // A new process reads the same file and keeps the reason.
    expect(createRestStore(dir, warn).entries(NOW)["opencode-go-5"]?.why).toBe("refused");
  });

  describe("a signed-out rest of the old length, a day", () => {
    const DAY = 86_400_000;
    /** `a`'s file as an older version left it an hour before NOW. */
    const left = (content: object): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(restFile(dir, "a"), JSON.stringify(content), "utf-8");
      const written = new Date(NOW - 3_600_000);
      utimesSync(restFile(dir, "a"), written, written);
    };

    it.each([
      ["without a reason", { a: NOW - 3_600_000 + DAY - 9 }],
      ["with its reason", { about: { why: "signed-out" }, a: NOW - 3_600_000 + DAY }],
    ])("%s is over: no rest, no obstacle to a new one, and prune deletes its file", (_name, content) => {
      left(content);
      const store = createRestStore(dir, warn);
      expect(store.read(NOW)).toEqual({});
      expect(store.entries(NOW)).toEqual({});
      store.mark("a", NOW + SIGNED_OUT_REST_MS, NOW, { why: "signed-out" });
      expect(store.entries(NOW)).toEqual({ a: { until: NOW + SIGNED_OUT_REST_MS, why: "signed-out" } });
      left(content);
      store.prune(NOW);
      expect(existsSync(restFile(dir, "a"))).toBe(false);
    });

    it.each([
      ["a time the provider named", { about: { why: "signed-out", reset: NOW + DAY }, a: NOW + DAY }],
      ["a day of another reason", { about: { why: "limit" }, a: NOW - 3_600_000 + DAY }],
      ["another length without a reason", { a: NOW + 5 * DAY }],
    ])("%s stays", (_name, content) => {
      left(content);
      const store = createRestStore(dir, warn);
      store.prune(NOW);
      expect(store.read(NOW)).toEqual({ a: content.a });
    });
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

  it("two chats of one Pi share a rest and its reason, and an account that answered is free for both", () => {
    const one = createRestStore(dir, warn);
    const two = createRestStore(dir, warn);
    one.mark("a", NOW + 300_000, NOW, { why: "credit" });
    two.mark("b", NOW + 3_600_000, NOW, { why: "limit", reset: NOW + 3_600_000 });
    expect(one.entries(NOW)).toEqual({
      a: { until: NOW + 300_000, why: "credit" },
      b: { until: NOW + 3_600_000, why: "limit", reset: NOW + 3_600_000 },
    });
    two.clear("a");
    expect(Object.keys(one.entries(NOW))).toEqual(["b"]);
  });

  it("the reason is no account to a reader of times, and a mark without one writes the plain file", () => {
    const store = createRestStore(dir, warn);
    store.mark("a", NOW + 300_000, NOW, { why: "limit", reset: NOW + 200_000 });
    expect(readRests(dir, warn, NOW)).toEqual({ a: NOW + 300_000 });
    store.mark("b", NOW + 300_000, NOW);
    expect(readFileSync(restFile(dir, "b"), "utf-8")).toBe(`{\n  "b": ${NOW + 300_000}\n}\n`);
  });

  it("a stale lock does not hang a mark, and the lock is gone afterwards", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${restFile(dir, "a")}.lock`, "", "utf-8");
    // A writer that died ten seconds ago: the stale bound breaks it.
    const old = new Date(Date.now() - 10_000);
    utimesSync(`${restFile(dir, "a")}.lock`, old, old);
    const store = createRestStore(dir, warn);
    const started = Date.now();
    store.mark("a", NOW + 3_600_000, NOW);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(readRests(dir, warn, NOW)).toEqual({ a: NOW + 3_600_000 });
    expect(existsSync(`${restFile(dir, "a")}.lock`)).toBe(false);
  });

  it("imports the one-map file it replaced, once, and deletes it", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "fb-agent-"));
    const legacy = join(agentDir, "fallback-rests.json");
    // THE FIXTURE'S TIMES COME FROM THE CLOCK IT IS RUN AT: an absolute date that was "future" when this was written went
    // red on 2027-01-01, because the file is imported and read with the machine's own time. One `now` keeps both meanings
    // (a past rest and a future one) and the arithmetic of the clamp fixed, whatever day the suite runs.
    const now = Date.now();
    const live = now + 30 * 24 * 3_600_000;
    writeFileSync(legacy, JSON.stringify({ old: now - 86_400_000, live, huge: Date.UTC(9999, 0, 1) }), "utf-8");
    // The store imports the legacy file when it is created, so the file is written first.
    const said: string[] = [];
    const store = createRestStore(restsDir(agentDir), (m) => said.push(m));
    // A past rest is dropped; a future one is kept; a year-9999 one is clamped.
    expect(store.read(now)).toEqual({ live, huge: now + MAX_REST_MS });
    expect(existsSync(legacy)).toBe(false);
    expect(said.join(" ")).toMatch(/imported 2/);
    // Once: a second store finds no legacy file and imports nothing.
    said.length = 0;
    createRestStore(restsDir(agentDir), (m) => said.push(m));
    expect(said).toEqual([]);
  });

  it("a lock that cannot be removed lets the mark return, and the rest holds in memory", () => {
    // A DIRECTORY named like the lock: it can be stat'ed, never unlinked. The
    // loop's deadline ends the wait; the mark is kept in memory with one warning
    // (owner review, 2026-12-22: a bare retry spun here and froze pi).
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, "a.json.lock"), { recursive: true });
    const said: string[] = [];
    const store = createRestStore(dir, (m) => said.push(m));
    const started = Date.now();
    store.mark("a", NOW + 3_600_000, NOW);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(store.read(NOW)).toEqual({ a: NOW + 3_600_000 });
    expect(said.join(" ")).toMatch(/kept in memory/);
  });

  it("a mark reads and writes ONLY its own account's file", () => {
    // A single map had to read everyone's rest to rewrite it — and that read is
    // what lost another process's mark. This one never looks.
    writeRest(dir, "a", Date.UTC(2027, 0, 1), warn, NOW);
    writeFileSync(join(dir, "poison.json"), "{not json", "utf-8");
    const said: string[] = [];
    const store = createRestStore(dir, (m) => said.push(m));
    store.mark("x", NOW + 3_600_000, NOW);
    expect(said).toEqual([]);
    expect(readRests(dir, () => {}, NOW)).toEqual({ a: Date.UTC(2027, 0, 1), x: NOW + 3_600_000 });
  });

  it("two sessions marking at once keep every rest", () => {
    const first = createRestStore(dir, warn);
    const second = createRestStore(dir, warn);
    for (let i = 0; i < 300; i += 1) {
      first.mark(`a-${i}`, NOW + 3_600_000, NOW);
      second.mark(`b-${i}`, NOW + 3_600_000, NOW);
    }
    const rests = readRests(dir, warn, NOW);
    expect(Object.keys(rests)).toHaveLength(600);
    expect(readdirSync(dir)).toHaveLength(600);
  });

});
