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

import { readFileSync } from "node:fs";

export const ACCOUNTS_FILE = "/etc/pi/accounts.json";

/**
 * Where the document is READ from: the slice's own path, unless PC_ACCOUNTS_FILE
 * names another. The seam exists for the one host that has no root — a throwing
 * sandbox (`tools/roam-sandbox --accounts`) — so a switch can be exercised
 * without becoming root on pier. A slice never sets it, and an empty value is no
 * seam at all.
 */
export function accountsFilePath(env: { readonly [name: string]: string | undefined } = process.env): string {
  const override = typeof env.PC_ACCOUNTS_FILE === "string" ? env.PC_ACCOUNTS_FILE.trim() : "";
  return override === "" ? ACCOUNTS_FILE : override;
}

export type PiAccountInfo = { readonly id: string; readonly servable?: boolean };
export type PiAccountGroup = {
  readonly base: string;
  readonly order: readonly string[];
  readonly auto: boolean;
  readonly accounts: readonly PiAccountInfo[];
  /** The accounts that are for one project of the Pi each. They stand beside the list ("projects": {"<project>": [ids]}),
   * so nothing offers one to a chat that did not ask `withOwn` first. */
  readonly own?: readonly string[];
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
    // The document's own top-level settings are not provider rows: "models"
    // carries the ordered model list, whose entries would otherwise read as one
    // row of accounts named by model ids.
    if (base === "" || base === "providers" || base === "rows" || base === "models") continue;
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
    const own = [...new Set(Object.values(asRecord(entry.projects) ?? {}).flat())].filter(
      (id): id is string => typeof id === "string" && id !== "" && !order.includes(id),
    );
    if (order.length === 0 && own.length === 0) continue;
    const known = new Map(accounts.map((account) => [account.id, account]));
    const filled = order.map((id) => known.get(id) ?? { id, servable: true });
    groups.push({ base, order, auto: entry.auto !== false, accounts: filled, ...(own.length === 0 ? {} : { own }) });
  }
  return groups;
}

/** The groups as one chat has them: the accounts of its own project first, then everybody's. `here` says whether the
 * chat can use an account; one that is for another project is left out, whatever the document says. */
export function withOwn(groups: readonly PiAccountGroup[], here: (account: string) => boolean): PiAccountGroup[] {
  return groups.flatMap(({ base, order, auto, accounts, own = [] }) => {
    const mine = own.filter(here);
    if (mine.length + order.length === 0) return [];
    return [{ base, auto, order: [...mine, ...order], accounts: [...mine.map((id) => ({ id, servable: true })), ...accounts] }];
  });
}

/** The person's ordered MODEL list, as the same document carries it: what the
 * half may go on with once a provider's accounts are spent. Entries are
 * "<row>/<model-id>" in the person's own order, and auto is OFF unless the
 * document says true (a cross-model move hands the conversation to another
 * provider). */
export type PiModelScope = { readonly order: readonly string[]; readonly auto: boolean };

/** One entry of the list: a row id (a "*" in it names several rows), a slash,
 * and a model id pi-ai's catalogs carry (openrouter's own ids carry slashes too). */
const MODEL_ENTRY = /^[a-z0-9*][a-z0-9*._-]{0,127}\/[A-Za-z0-9._:@+~-][A-Za-z0-9._:@+~/-]{0,199}$/;

/** Parse the model list out of one /etc/pi/accounts.json document. Absent or
 * empty is NO list (the behaviour every slice had before models); a malformed
 * entry costs that entry, never the list; a duplicate is one entry. */
export function parseModelScope(text: string): PiModelScope | undefined {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return undefined;
  }
  const models = asRecord(asRecord(root)?.models);
  if (!models) return undefined;
  const order: string[] = [];
  for (const entry of Array.isArray(models.order) ? models.order : []) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!MODEL_ENTRY.test(trimmed) || order.includes(trimmed)) continue;
    order.push(trimmed);
  }
  if (order.length === 0) return undefined;
  return { order, auto: models.auto === true };
}

export const MODEL_LIST_FILE = "/etc/pi/model-list.json";

/** Where the person's resolved scoped models are read from; PC_MODEL_LIST_FILE is a sandbox's seam, as
 * PC_ACCOUNTS_FILE is for the accounts. */
export function modelListFilePath(env: { readonly [name: string]: string | undefined } = process.env): string {
  return env.PC_MODEL_LIST_FILE?.trim() || MODEL_LIST_FILE;
}

/** The person's scoped models out of one model-list.json document: { "order": ["<account>/<model-id>[:<level>]", ...] },
 * every entry one account, already resolved by the CLI's own resolver. An entry whose account the accounts document
 * doesn't know is dropped. With none left, `unusable` has the entries as the person wrote them ("patterns"): a chat never
 * goes on with an account outside the list, also while nothing in it can be used. Undefined is a person without a list. */
export function parseModelList(text: string, groups: readonly PiAccountGroup[]): { readonly order: readonly string[]; readonly unusable?: readonly string[] } | undefined {
  const document = asRecord(JSON.parse(text));
  const order = parseModelScope(JSON.stringify({ models: { order: document?.order } }))?.order ?? [];
  const known = new Set(groups.flatMap((group) => [...group.order, ...group.accounts.map(({ id }) => id)]));
  // models.json calls a provider that is not built in "pc-relay-<account>".
  const named = order.map((entry) => (known.has(entry.split("/", 1)[0]!) ? entry : entry.replace(/^pc-relay-/, "")));
  const usable = named.filter((entry) => known.has(entry.split("/", 1)[0]!));
  if (usable.length > 0) return { order: usable };
  const written = Array.isArray(document?.patterns) ? document.patterns.filter((entry): entry is string => typeof entry === "string") : [];
  return written.length === 0 ? undefined : { order: [], unusable: written };
}

/** The person's scoped models as they stand now. Undefined only when there is no list file. A file that is there and
 * can't be read, or accounts nobody can read, THROWS: neither says "no list" nor "nothing in it can be used". */
export function readModelList(listPath: string = modelListFilePath(), accountsPath: string = accountsFilePath()): ReturnType<typeof parseModelList> {
  let text: string;
  try {
    text = readFileSync(listPath, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
  const groups = parseAccountsJson(readFileSync(accountsPath, "utf8"));
  if (groups.length === 0) throw new Error(`${accountsPath} names no account`);
  return parseModelList(text, groups);
}

/** The model list at path; a file that is absent, unreadable or says nothing
 * about models is no list. Read at each run end, so a change needs no restart. */
export function readModelScope(path: string = accountsFilePath()): PiModelScope | undefined {
  try {
    return parseModelScope(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

