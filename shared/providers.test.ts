import { describe, expect, it } from "vitest";

import { PROVIDER_ROWS_SQL, modelChoiceOf, providerNaming } from "./providers";

describe("providerNaming (the two namings of a Roam model provider)", () => {
  it("translates the person's name and the thing's id both ways", () => {
    // The rows a real sandbox's Pi held on 2026-12-23 (pinned build 202612210324).
    const naming = providerNaming([
      { thing: "f691b9ac-1c52-59be-b30b-ca389fd2c632", name: "fake" },
      { thing: "25da1001-ceb5-558a-899c-fb1954f0e303", name: "fake-2" },
    ]);
    expect(naming.idOf("fake-2")).toBe("25da1001-ceb5-558a-899c-fb1954f0e303");
    expect(naming.nameOf("f691b9ac-1c52-59be-b30b-ca389fd2c632")).toBe("fake");
    expect(naming.idOf("fake-3")).toBeUndefined();
    expect(naming.nameOf("compatible")).toBeUndefined();
  });

  it("drops a row nobody could name, and keeps the first of a repeated name", () => {
    const naming = providerNaming([
      { thing: "", name: "nameless" },
      { thing: "id-a", name: "" },
      { thing: "id-b", name: "dup" },
      { thing: "id-c", name: "dup" },
    ]);
    expect(naming.idOf("nameless")).toBeUndefined();
    expect(naming.idOf("dup")).toBe("id-b");
    expect(naming.nameOf("id-c")).toBe("dup");
  });

  it("builds the model choice a switch writes, with the level the chat has", () => {
    expect(modelChoiceOf("25da1001-ceb5-558a-899c-fb1954f0e303", "sandbox-fake", "high")).toEqual({
      provider: "25da1001-ceb5-558a-899c-fb1954f0e303",
      model: "sandbox-fake",
      thinking: "high",
    });
    // A chat whose level nobody wrote still needs one: p4's ModelChoice requires it.
    expect(modelChoiceOf("p", "m", undefined).thinking).toBe("medium");
    expect(modelChoiceOf("p", "m", "").thinking).toBe("medium");
  });

  it("asks only for the providers a models.json entry keeps, archived ones left out", () => {
    expect(PROVIDER_ROWS_SQL).toContain("keptFile = 'models.json'");
    expect(PROVIDER_ROWS_SQL).toContain("kind like 'pi.providers.%'");
    expect(PROVIDER_ROWS_SQL).toContain("archivedAt = 0");
  });
});
