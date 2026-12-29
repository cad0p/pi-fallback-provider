/**
 * Account naming helpers (framework-free, Node-free).
 *
 * One naming rule is shared by the pi CLI extension's auth.json sibling slots
 * (aliases.ts, login-picker.ts), durable continuation hosts and the model
 * relay (which pins a copy of accounts.cases.json and runs the same cases in
 * Go). An account is a base provider id for account 1 and
 * `<base>-<number>[-<nickname>]` for every other account; an entry splits at
 * the FIRST `-<digit>` boundary. Non-numeric suffixes are not account
 * suffixes (`opencode-personal` is not an account of `opencode`).
 *
 * ZERO pi imports and ZERO Node imports: pure functions only, so every host
 * can import this module.
 */

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/**
 * Split an entry id at the FIRST `-<digits>` boundary.
 *
 *   opencode-2-work → { base: "opencode", account: "2-work" }
 *   opencode-go-2   → { base: "opencode-go", account: "2" }
 *   opencode-personal → null (non-numeric suffix, not recognized)
 *   opencode          → null (no suffix)
 */
export function parseAliasId(entryId: string): { base: string; account: string } | null {
  for (let i = 0; i < entryId.length - 1; i++) {
    if (entryId[i] === "-" && isDigit(entryId[i + 1])) {
      const base = entryId.slice(0, i);
      if (!base) return null;
      return { base, account: entryId.slice(i + 1) };
    }
  }
  return null;
}

/** Leading positive whole number of an account suffix ("2-work" → 2). */
export function leadingAccountNumber(account: string): number | undefined {
  const match = /^\d+/.exec(account);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Account number of one entry id for `base`: the bare base id counts as
 * account 1, a sibling id ("opencode-2-work") as its leading integer.
 * Undefined when the id is not a slot of that base.
 */
export function accountNumberOf(entryId: string, base: string): number | undefined {
  if (entryId === base) return 1;
  const parsed = parseAliasId(entryId);
  if (!parsed || parsed.base !== base) return undefined;
  return leadingAccountNumber(parsed.account);
}

/** Account numbers already used by ANY slot of `base`, credential type aside. */
export function usedAccountNumbers(base: string, authKeys: readonly string[]): number[] {
  const used = new Set<number>();
  for (const key of authKeys) {
    const number = accountNumberOf(key, base);
    if (number !== undefined) used.add(number);
  }
  return [...used].sort((a, b) => a - b);
}

/**
 * Smallest unused account number for `base`, where the bare base id counts
 * as 1. A blank account-number reply lands on the lowest free slot instead of
 * clobbering an account, and a deleted number is never handed out twice.
 */
export function nextFreeNumber(base: string, authKeys: readonly string[]): number {
  const used = new Set(usedAccountNumbers(base, authKeys));
  let candidate = 1;
  while (used.has(candidate)) candidate += 1;
  return candidate;
}

/**
 * Provider id for an account: number 1 without a nickname IS the base id;
 * everything else becomes `<base>-<n>[-<nick>]`. No automatic suffix — a slot
 * only carries what the person typed.
 */
export function accountIdFor(base: string, number: number, nickname?: string): string {
  const nick = nickname !== undefined && nickname.trim() !== "" ? nickname.trim() : undefined;
  if (number === 1 && nick === undefined) return base;
  return `${base}-${number}${nick === undefined ? "" : `-${nick}`}`;
}

export type ParsedInput<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Optional nickname reply: empty means "no nickname" (undefined), otherwise
 * lowercased and limited to `[a-z0-9-]+`. Dashes are NOT auto-suffixed onto
 * the account number — the caller joins id and nickname.
 */
export function parseNicknameInput(raw: string): ParsedInput<string | undefined> {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  const lower = trimmed.toLowerCase();
  if (!/^[a-z0-9-]+$/.test(lower)) {
    return { ok: false, reason: "a nickname may only contain lowercase letters, digits and dashes" };
  }
  return { ok: true, value: lower };
}
