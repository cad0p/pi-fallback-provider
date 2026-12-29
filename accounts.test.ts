import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  accountIdFor,
  accountNumberOf,
  leadingAccountNumber,
  nextFreeNumber,
  parseAliasId,
  parseNicknameInput,
  usedAccountNumbers,
} from "./accounts";

interface AccountsCases {
  version: number;
  parse: Array<{ id: string; result: { base: string; account: string } | null }>;
  number: Array<{ id: string; base: string; result: number | null }>;
  nextFree: Array<{ base: string; keys: string[]; result: number }>;
  accountId: Array<{ base: string; number: number; nickname?: string; result: string }>;
  nickname: Array<{
    raw: string;
    result: { ok: true; value: string | null } | { ok: false; reason: string };
  }>;
}

const cases = JSON.parse(
  readFileSync(join(__dirname, "accounts.cases.json"), "utf-8"),
) as AccountsCases;

describe("accounts naming cases (shared with the Go relay)", () => {
  it("accounts.cases.json carries every case group", () => {
    expect(cases.version).toBe(1);
    expect(cases.parse.length).toBeGreaterThan(0);
    expect(cases.number.length).toBeGreaterThan(0);
    expect(cases.nextFree.length).toBeGreaterThan(0);
    expect(cases.accountId.length).toBeGreaterThan(0);
    expect(cases.nickname.length).toBeGreaterThan(0);
  });

  it.each(cases.parse)("parseAliasId($id) → $result", ({ id, result }) => {
    expect(parseAliasId(id)).toEqual(result);
  });

  it.each(cases.number)("accountNumberOf($id, $base) → $result", ({ id, base, result }) => {
    expect(accountNumberOf(id, base) ?? null).toBe(result);
  });

  it.each(cases.nextFree)("nextFreeNumber($base, $keys) → $result", ({ base, keys, result }) => {
    expect(nextFreeNumber(base, keys)).toBe(result);
  });

  it.each(cases.accountId)(
    "accountIdFor($base, $number, $nickname) → $result",
    ({ base, number, nickname, result }) => {
      expect(accountIdFor(base, number, nickname)).toBe(result);
    },
  );

  it.each(cases.nickname)("parseNicknameInput($raw) → $result", ({ raw, result }) => {
    const expected =
      result.ok && result.value === null
        ? { ok: true, value: undefined }
        : result;
    expect(parseNicknameInput(raw)).toEqual(expected);
  });

  it("leadingAccountNumber reads only a positive leading whole number", () => {
    expect(leadingAccountNumber("2-work")).toBe(2);
    expect(leadingAccountNumber("02")).toBe(2);
    expect(leadingAccountNumber("0")).toBeUndefined();
    expect(leadingAccountNumber("work")).toBeUndefined();
    expect(leadingAccountNumber("")).toBeUndefined();
  });

  it("usedAccountNumbers sorts and dedups numbers of one base", () => {
    expect(usedAccountNumbers("anthropic", ["anthropic", "anthropic-3", "anthropic-2-api", "opencode-2"])).toEqual([
      1, 2, 3,
    ]);
    expect(usedAccountNumbers("anthropic", ["opencode-2"])).toEqual([]);
  });
});
