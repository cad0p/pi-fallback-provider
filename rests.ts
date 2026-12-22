/**
 * The shared rest store: ONE file per pi agent directory, keyed by account.
 *
 * A rest is a promise to every session on this machine, not to the one that met
 * the limit. Before this store the CLI half kept no rest at all: on 2026-12-22 a
 * laptop started each new agent session by asking the same twelve accounts whose
 * monthly quota was spent until 2027-01-01, and one lane's session asked nineteen
 * before giving up (Goldmine, day-mode finding). The half's durable side already
 * rests accounts in its own state; this is the CLI's, and the two agree because
 * both use policy.ts's helpers and classify.ts's reset parser.
 *
 * The file is JSON: `{ "<account id>": <epoch ms when it is back> }`. Every
 * session writes it the same way — a temp file in the same directory, then a
 * rename, which is atomic on POSIX — so ~twenty sessions writing at once leave
 * one whole file and never a torn one. A missing file is no rests; a file that
 * cannot be parsed is no rests and one warning, never a crash: a rest is an
 * optimisation, and a failed one must cost a retry, not the session.
 *
 * A rest ends by itself: it is a time, and policy.ts's isResting/pruneResting
 * judge it against the caller's clock. Reading the file drops the rests that are
 * over, so the file cannot grow without bound.
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { markResting as markIn, pruneResting } from "./policy";
import type { RestingUntil } from "./policy";

/** The file's name inside the pi agent directory. */
export const RESTS_FILE_NAME = "fallback-rests.json";

/** Where the shared rest store lives for one pi agent directory. */
export function restFilePath(agentDir: string): string {
  return join(agentDir, RESTS_FILE_NAME);
}

/** How a store says something went wrong without throwing (the host's warn). */
export type Warn = (message: string) => void;

let tempCounter = 0;

/**
 * Read a rest file. No file is no rests; a file that cannot be parsed or that
 * holds something that is not an account id → future epoch ms is no rests (and
 * one warning), never an exception. A rest whose time has passed is not a rest.
 */
export function readRestFile(path: string, warn: Warn = () => {}): Record<string, number> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") warn(`fallback rests unreadable: ${String(err)}`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warn(`fallback rests are not JSON (${String(err)}); treating them as none`);
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn("fallback rests are not an object; treating them as none");
    return {};
  }
  const out: Record<string, number> = {};
  for (const [account, until] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof until !== "number" || !Number.isSafeInteger(until) || until <= 0) continue;
    if (account === "" || account.length > 256) continue;
    out[account] = until;
  }
  return out;
}

/**
 * Replace the rest file atomically: a temp file in the same directory, then a
 * rename. A failed write is one warning — a session must never fail because a
 * rest could not be remembered.
 */
export function writeRestFile(path: string, resting: RestingUntil, warn: Warn = () => {}): void {
  tempCounter += 1;
  const temp = `${path}.${String(process.pid)}.${String(tempCounter)}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(resting, null, 2)}\n`, "utf-8");
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is already gone, or was never written.
    }
    warn(`fallback rests not written: ${String(err)}`);
  }
}

/** What a host needs from the store: the rests now, a new one, and a question. */
export interface RestStore {
  /** The accounts resting at `now` (over rests are dropped and the file rewritten). */
  read(now: number): Record<string, number>;
  /** Rest `account` until `until`; a time not in the future clears it instead. */
  mark(account: string, until: number, now: number): void;
  /** Whether `account` is resting at `now`. */
  isResting(account: string, now: number): boolean;
}

/** The store one process uses; every call re-reads the file, so another session's
 * rest is seen at the next settle rather than at the next start. */
export function createRestStore(path: string, warn: Warn = () => {}): RestStore {
  const read = (now: number): Record<string, number> => {
    const held = readRestFile(path, warn);
    const kept: Record<string, number> = {};
    for (const [account, until] of Object.entries(held)) {
      if (until > now) kept[account] = until;
    }
    if (Object.keys(kept).length !== Object.keys(held).length) {
      writeRestFile(path, kept, warn);
    }
    return kept;
  };
  return {
    read,
    mark(account: string, until: number, now: number): void {
      const resting = read(now);
      markIn(resting, account, until, now);
      pruneResting(resting, now);
      writeRestFile(path, resting, warn);
    },
    isResting(account: string, now: number): boolean {
      const until = read(now)[account];
      return until !== undefined && until > now;
    },
  };
}
