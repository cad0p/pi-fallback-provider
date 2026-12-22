// The Pi Roam adapter's pure reads: the accounts/order/auto a root-owned
// /etc/pi/accounts.json carries for each provider row (the follow-up to the
// row-id-only /etc/pi/models.json), parsed into the durable half's account
// groups. No p4 or pi imports, so the parser can be tested on its own.
//
// Accepted shapes (tolerant, so a small generator change does not break the
// plugin):
//   { "providers": { "anthropic": { "order": ["anthropic","anthropic-2"], "auto": true,
//                                    "accounts": [{ "id": "anthropic", "servable": true }, ...] } } }
//   { "rows": { ... } } or the root object itself as the row map;
//   accounts as an array of strings/objects or an object keyed by account id.

export const ACCOUNTS_FILE = "/etc/pi/accounts.json";

export type PiAccountInfo = { readonly id: string; readonly servable?: boolean };
export type PiAccountGroup = {
  readonly base: string;
  readonly order: readonly string[];
  readonly auto: boolean;
  readonly accounts: readonly PiAccountInfo[];
};

type RawEntry = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseAccounts(raw: unknown): PiAccountInfo[] {
  const out: PiAccountInfo[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item !== "") {
        out.push({ id: item, servable: true });
      } else {
        const record = asRecord(item);
        const id = typeof record?.id === "string" ? record.id : "";
        if (id === "") continue;
        out.push({ id, servable: record?.servable !== false });
      }
    }
    return out;
  }
  const map = asRecord(raw);
  if (map) {
    for (const [id, value] of Object.entries(map)) {
      if (id === "") continue;
      const record = asRecord(value);
      out.push({ id, servable: record?.servable !== false && value !== false });
    }
  }
  return out;
}

/** Parse one /etc/pi/accounts.json document into account groups; a malformed entry is skipped. */
export function parseAccountsJson(text: string): PiAccountGroup[] {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  const record = asRecord(root);
  if (!record) return [];
  const providers = asRecord(record.providers) ?? asRecord(record.rows) ?? record;
  const groups: PiAccountGroup[] = [];
  for (const [base, raw] of Object.entries(providers)) {
    if (base === "" || base === "providers" || base === "rows") continue;
    const entry = asRecord(raw);
    if (!entry) continue;
    const accounts = parseAccounts(entry.accounts);
    const orderRaw = Array.isArray(entry.order) ? entry.order : [];
    const order: string[] = [];
    for (const id of orderRaw) {
      if (typeof id === "string" && id !== "" && !order.includes(id)) order.push(id);
    }
    if (order.length === 0) {
      for (const account of accounts) if (!order.includes(account.id)) order.push(account.id);
    }
    if (order.length === 0) continue;
    const known = new Map(accounts.map((account) => [account.id, account]));
    const filled = order.map((id) => known.get(id) ?? { id, servable: true });
    groups.push({ base, order, auto: entry.auto !== false, accounts: filled });
  }
  return groups;
}
