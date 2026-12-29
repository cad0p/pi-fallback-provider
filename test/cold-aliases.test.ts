import { describe, expect, it } from "vitest";
import { registerColdAliases } from "../aliases";

/** A cold start: no alias cache, auth.json holds two slots of one provider. */
function deps(sections: Record<string, unknown>, registered: Array<[string, unknown]> = [], logs: string[] = []) {
  return {
    readAuthKeys: () => ["deepseek", "deepseek-2"],
    readAuthTypes: () => ({ deepseek: "api_key", "deepseek-2": "api_key" }),
    readSection: (id: string) => sections[id] as never,
    register: (aliasId: string, config: unknown) => {
      registered.push([aliasId, config]);
    },
    warn: (m: string) => logs.push(m),
    debug: (m: string) => logs.push(m),
  };
}

describe("registerColdAliases", () => {
  it("registers the second account from models.json before the scoped list is read", () => {
    // The bug this covers (2026-12-22, reproduced live on a first start): with
    // no alias cache the factory registered nothing, pi dropped the alias id
    // from enabledModels ("No models match pattern"), and the first failed turn
    // answered "No fallback models available" while deepseek-2 sat in auth.json.
    const registered: Array<[string, unknown]> = [];
    const ids = registerColdAliases(
      deps({ deepseek: { baseUrl: "http://x/v1", models: [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }] } }, registered),
    );
    expect(ids).toEqual(["deepseek-2"]);
    expect(registered).toHaveLength(1);
    const config = registered[0][1] as { name?: string; models?: Array<{ id: string }> };
    expect(config.name).toBe("deepseek (2)");
    expect(config.models?.map((m) => m.id)).toEqual(["deepseek-v4-pro"]);
  });

  it("registers nothing when models.json names no models, and says so at debug", () => {
    // pi's own catalog has no models.json section: there is nothing to clone in
    // the factory, so those aliases still wait for session_start (and the
    // boundary's line says what is missing).
    const logs: string[] = [];
    const ids = registerColdAliases(deps({ deepseek: { baseUrl: "http://x/v1" } }, [], logs));
    expect(ids).toEqual([]);
    expect(logs.join("\n")).toContain("models.json names no models for \"deepseek\"");
  });

  it("registers nothing when there are no sibling slots", () => {
    const ids = registerColdAliases({
      readAuthKeys: () => ["deepseek"],
      readSection: () => ({ models: [{ id: "m" }] }) as never,
      register: () => {
        throw new Error("must not register");
      },
    });
    expect(ids).toEqual([]);
  });
});
