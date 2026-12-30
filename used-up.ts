/**
 * The accounts pi-usage knows to be used up, and until when: it writes `<agent dir>/used-up.json` with every usage read
 * it makes anyway. A provider's bare 429 names no time, so without this every new chat on a used-up account tried it five
 * times before it went on.
 *
 * TWO USES. Such an account is no candidate for a switch, and a chat that is on one asks it once and then goes on. It is
 * still asked that once: the person may have picked it, or it works again and nobody has looked since.
 *
 * IT IS NO REST (rests.ts), and is never stored as one: the next read of the usage takes an account that works again out
 * of the file, before its time. So a host reads it anew each time and adds it to the rests only to choose
 * (policy.ts, withUsedUp). No file, one that can't be read, or an entry older than a day is as if nobody knew.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { clampedUntil } from "./classify.ts";
import type { RestingEntry } from "./policy.ts";

export const USED_UP_FILE = "used-up.json";

/** After a day without a read, too much can have changed: a new plan, a limit the provider lifted. */
export const USED_UP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The accounts of one agent directory that are used up at `now`, as entries of the rests' own shape. */
export function readUsedUp(agentDir: string, now: number): Record<string, RestingEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(agentDir, USED_UP_FILE), "utf-8"));
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, RestingEntry> = {};
  for (const [account, entry] of Object.entries(parsed as Record<string, { until?: unknown; at?: unknown } | null>)) {
    const { until, at } = entry ?? {};
    if (typeof until !== "number" || typeof at !== "number" || now - at > USED_UP_MAX_AGE_MS) continue;
    const held = clampedUntil(until, now);
    if (held !== undefined) out[account] = { until: held, why: "limit", reset: until };
  }
  return out;
}
