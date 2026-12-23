import { describe, expect, it } from "vitest";

import { PI_ID_SQL, PROVIDER_ROWS_SQL, keptThingId, modelChoiceOf, piStoreFile, providerNaming, switchModel } from "./providers";

/** The Pi of a real sandbox on 2026-12-23 (pinned build 202612210324), and the ids it gave its two providers. */
const PI = "01a2a475-05f3-700f-8cd7-0ca81cfb0f5f";
const COMPATIBLE = "pi.providers.compatible";
const FAKE = "802f7ddb-0d89-54c6-b7a2-230b10c82bc4";
const FAKE_2 = "25650aa8-c0cf-5018-85a0-6bc35f0e1dc8";
const kept = (kind: string, key: string) => ({ kind, thing: keptThingId(PI, kind, key) });

describe("piStoreFile", () => {
  it("finds the store of the Pi whose worker asks, wherever that Pi is served from", () => {
    expect(piStoreFile("/var/lib/pc-roam/pi-4/workers/01a2a501-51b4-7685-b39a-d6413a3700a3")).toBe(
      "/var/lib/pc-roam/pi-4/server/store.sqlite",
    );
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
