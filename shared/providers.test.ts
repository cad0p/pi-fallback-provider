import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { PI_ID_SQL, PROVIDER_ROWS_SQL, keptThingId, modelChoiceOf, providerNaming, readProviderNaming, switchModel } from "./providers.ts";

/** The Pi of a real sandbox on 2026-12-23 (pinned build 202612210324), and the ids it gave its two providers. */
const PI = "01a2a475-05f3-700f-8cd7-0ca81cfb0f5f";
const COMPATIBLE = "pi.providers.compatible";
const FAKE = "802f7ddb-0d89-54c6-b7a2-230b10c82bc4";
const FAKE_2 = "25650aa8-c0cf-5018-85a0-6bc35f0e1dc8";
const kept = (kind: string, key: string) => ({ kind, thing: keptThingId(PI, kind, key) });

describe("readProviderNaming (the store of the Pi whose worker asks)", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A Pi served from a folder of its own, as a slice's is: its store, and one session worker's folder. */
  const SESSION = "01a2a501-51b4-7685-b39a-d6413a3700a3";
  const servedPi = (
    rows: readonly { thing: string; kind: string; keptFile?: string; archivedAt?: number; place?: string }[],
    above: readonly string[] = [],
    madeFrom?: string,
  ): string => {
    const pi = mkdtempSync(join(tmpdir(), "served-pi-"));
    made.push(pi);
    mkdirSync(join(pi, "server"));
    const db = new DatabaseSync(join(pi, "server", "store.sqlite"));
    db.exec('create table "pi.things.store:pi.things.workspaces" (workspace text, kind text, pathText text)');
    db.exec('create table "pi.things.store:pi.things.places" (thing text, workspace text)');
    db.exec('create table "pi.things.store:pi.things.switches" (workspace text, itemKey text, shown integer)');
    db.exec('create table "pi.things.store:pi.things.things" (thing text, kind text, name text, keptFile text, archivedAt integer)');
    const place = db.prepare('insert into "pi.things.store:pi.things.workspaces" values (?, ?, ?)');
    place.run(PI, "pi.things.pi", PI + "/");
    for (const project of ["one", "two", "shared"]) place.run(project, "pi.coding.project", PI + "/" + project + "/");
    place.run(SESSION, "pi.sessions.session", [PI, ...above, SESSION, ""].join("/"));
    if (madeFrom !== undefined) db.prepare('insert into "pi.things.store:pi.things.switches" values (?, ?, 1)').run(above[0]!, "thing/project:" + madeFrom);
    const add = db.prepare('insert into "pi.things.store:pi.things.things" values (?, ?, ?, ?, ?)');
    for (const row of rows) add.run(row.thing, row.kind, row.thing, row.keptFile ?? "models.json", row.archivedAt ?? 0);
    const put = db.prepare('insert into "pi.things.store:pi.things.places" values (?, ?)');
    for (const row of rows) put.run(row.thing, row.place ?? PI);
    db.close();
    const worker = join(pi, "workers", SESSION);
    mkdirSync(worker, { recursive: true });
    return worker;
  };

  it("names the accounts of a Pi served from any folder", () => {
    const first = kept("pi.providers.anthropic", "anthropic");
    const second = kept("pi.providers.anthropic", "anthropic-2");
    const naming = readProviderNaming(servedPi([first, second]), ["anthropic", "anthropic-2"]);
    expect(naming.nameOf(second.thing)).toBe("anthropic-2");
    expect(naming.idOf("anthropic")).toBe(first.thing);
  });

  it("leaves out an archived entry and a provider the file did not make", () => {
    const archived = { ...kept(COMPATIBLE, "fake"), archivedAt: 1 };
    const own = { ...kept(COMPATIBLE, "fake-2"), keptFile: "other.json" };
    const naming = readProviderNaming(servedPi([archived, own]), ["fake", "fake-2"]);
    expect([naming.idOf("fake"), naming.idOf("fake-2")]).toEqual([undefined, undefined]);
  });

  it("has a project's account only for that project's chats, and for a shared chat made from it", () => {
    const rows = [kept(COMPATIBLE, "fake"), { ...kept(COMPATIBLE, "fake-2"), place: "one" }];
    const has = (...where: [above?: readonly string[], madeFrom?: string]) => {
      const naming = readProviderNaming(servedPi(rows, ...where), ["fake", "fake-2"]);
      return ["fake", "fake-2"].filter((account) => naming.idOf(account) !== undefined);
    };
    expect(has(["one"])).toEqual(["fake", "fake-2"]);
    expect(has(["one", "a-chat"])).toEqual(["fake", "fake-2"]);
    expect(has(["two"])).toEqual(["fake"]);
    expect(has()).toEqual(["fake"]);
    expect(has(["shared"], "one")).toEqual(["fake", "fake-2"]);
    expect(has(["shared"], "two")).toEqual(["fake"]);
  });

  it("throws on a store that is not there, and makes none", () => {
    const worker = join(tmpdir(), "no-such-pi", "workers", "one");
    expect(() => readProviderNaming(worker, ["fake"])).toThrow();
  });
});

describe("providerNaming (the two namings of a Roam model provider)", () => {
  it("derives the ids a real Pi gave its providers", () => {
    const rows = [
      { thing: FAKE, kind: COMPATIBLE },
      { thing: FAKE_2, kind: COMPATIBLE },
    ];
    const naming = providerNaming(PI, rows, ["fake", "fake-2", "fake-3"]);
    expect(naming.idOf("fake-2")).toBe(FAKE_2);
    expect(naming.nameOf(FAKE)).toBe("fake");
    expect(naming.idOf("fake-3")).toBeUndefined();
    expect(naming.nameOf("compatible")).toBeUndefined();
  });

  it("gives an account the picker's name, and none that two accounts share", () => {
    const named = (key: string, name: string) => ({ ...kept(COMPATIBLE, key), name });
    const rows = [named("a", "Anthropic"), named("a-4", "Anthropic 4"), named("b", "Same"), named("b-2", "Same")];
    const naming = providerNaming(PI, rows, ["a", "a-4", "b", "b-2"]);
    expect(["a", "a-4", "b", "b-2", "gone"].map((account) => naming.labelOf(account))).toEqual([
      "Anthropic",
      "Anthropic 4",
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("names a slice's entries: a built-in provider, an account of it, and a relay row", () => {
    const mistral = kept("pi.providers.mistral", "mistral");
    const second = kept("pi.providers.mistral", "mistral-2");
    const maple = kept(COMPATIBLE, "pc-relay-maple");
    const naming = providerNaming(PI, [mistral, second, maple], ["mistral", "mistral-2", "maple"]);
    expect([mistral, second, maple].map((row) => naming.nameOf(row.thing))).toEqual(["mistral", "mistral-2", "maple"]);
    expect(naming.idOf("maple")).toBe(maple.thing);
  });

  it("never takes the plan row for the API row of the same kind, listed in the document or not", () => {
    const api = kept("pi.providers.mistral", "mistral");
    const plan = kept("pi.providers.mistral", "mistral-plan");
    const naming = providerNaming(PI, [plan, api], []);
    expect(naming.nameOf(api.thing)).toBe("mistral");
    expect(naming.nameOf(plan.thing)).toBe("mistral-plan");
  });

  it("names nothing it cannot derive: an unknown entry, another Pi's id, or no Pi id at all", () => {
    const rows = [kept("pi.providers.mistral", "mistral-2")];
    expect(providerNaming(PI, rows, []).nameOf(rows[0]!.thing)).toBeUndefined();
    expect(providerNaming(FAKE, rows, ["mistral-2"]).nameOf(rows[0]!.thing)).toBeUndefined();
    expect(providerNaming(undefined, rows, ["mistral-2"]).idOf("mistral-2")).toBeUndefined();
  });

  it("asks only for the providers a models.json entry keeps, archived ones left out, and for the root", () => {
    expect(PROVIDER_ROWS_SQL).toContain("keptFile = 'models.json'");
    expect(PROVIDER_ROWS_SQL).toContain("kind like 'pi.providers.%'");
    expect(PROVIDER_ROWS_SQL).toContain("archivedAt = 0");
    expect(PI_ID_SQL).toContain("kind = 'pi.things.pi'");
  });
});

describe("modelChoiceOf", () => {
  it("builds the model choice a switch writes, with the level the chat has", () => {
    expect(modelChoiceOf(FAKE_2, "sandbox-fake", "high")).toEqual({ provider: FAKE_2, model: "sandbox-fake", thinking: "high" });
    // A chat whose level nobody wrote still needs one: p4's ModelChoice requires it.
    expect(modelChoiceOf("p", "m", undefined).thinking).toBe("medium");
    expect(modelChoiceOf("p", "m", "").thinking).toBe("medium");
  });
});

describe("switchModel (a switch waits for the harness to take the model)", () => {
  /** A session whose harness takes the row's model `after` reads (never: undefined). */
  const session = (after: number | undefined) => {
    let inUse = { provider: "old", modelId: "m", thinking: "high" };
    let row = inUse;
    let reads = 0;
    const written: unknown[] = [];
    return {
      written,
      inUse: () => inUse,
      door: {
        setModel: async (choice: { provider: string; model: string; thinking: string }) => {
          written.push(choice);
          row = { provider: choice.provider, modelId: choice.model, thinking: choice.thinking };
        },
        read: async () => {
          if (written.length > 0 && after !== undefined && ++reads >= after) inUse = row;
          return inUse;
        },
      },
    };
  };

  it("resolves only once the conversation is on the new account's model, keeping its level", async () => {
    const one = session(3);
    await switchModel(one.door, "new", "m", 1_000, 1);
    expect(one.inUse()).toEqual({ provider: "new", modelId: "m", thinking: "high" });
    expect(one.written).toEqual([{ provider: "new", model: "m", thinking: "high" }]);
  });

  it("rejects when the harness never takes it, and puts the row back so the chat does not move later", async () => {
    const one = session(undefined);
    await expect(switchModel(one.door, "new", "m", 5, 1)).rejects.toThrow("did not take the model");
    expect(one.written.at(-1)).toEqual({ provider: "old", model: "m", thinking: "high" });
  });

  it("does not take another model of the new account for the one asked for", async () => {
    const door = { setModel: async () => {}, read: async () => ({ provider: "new", modelId: "other" }) };
    await expect(switchModel(door, "new", "m", 5, 1)).rejects.toThrow("did not take the model");
  });
});
