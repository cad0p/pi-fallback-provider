/**
 * The accounts pi-usage knows to be used up, and until when: it writes `<agent dir>/used-up/<account>.json` with every
 * usage read it makes anyway, one file per account for the same reason as the rests (rests.ts). A provider's bare 429
 * names no time, so without this every new chat on a used-up account tried it several times before it went on.
 *
 * TWO USES. Such an account is no candidate for a switch, and a chat that is on one asks it once and then goes on. It is
 * still asked that once: the person may have picked it, or it works again and nobody has looked since.
 *
 * IT IS NO REST (rests.ts), and is never stored as one: the next read of the usage removes the file of an account that
 * works again, before its time. So a host reads it anew each time and adds it to the rests only to choose
 * (policy.ts, withUsedUp). No file, one that can't be read, or one older than a day is as if nobody knew.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { clampedUntil } from "./classify.ts";
import type { RestingEntry } from "./policy.ts";

export const USED_UP_DIR = "used-up";

/** After a day without a read, too much can have changed: a new plan, a limit the provider lifted. */
export const USED_UP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The accounts of one agent directory that are used up at `now`, as entries of the rests' own shape. */
export function readUsedUp(agentDir: string, now: number): Record<string, RestingEntry> {
  const dir = join(agentDir, USED_UP_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return {};
  }
  const out: [string, RestingEntry][] = [];
  for (const name of names) {
    let entry: { account?: unknown; until?: unknown; at?: unknown } | null;
    try {
      entry = JSON.parse(readFileSync(join(dir, name), "utf-8")) as typeof entry;
    } catch {
      continue; // broken, or just removed by a read that found the account working
    }
    const { account, until, at } = entry ?? {};
    if (typeof account !== "string" || typeof until !== "number" || typeof at !== "number") continue;
    if (now - at > USED_UP_MAX_AGE_MS) continue;
    const held = clampedUntil(until, now);
    if (held !== undefined) out.push([account, { until: held, why: "limit", reset: until }]);
  }
  return Object.fromEntries(out);
}
