/**
 * The shared rest store: ONE SMALL FILE PER ACCOUNT under one directory in the
 * pi agent directory, so every session on the machine reads the same rests.
 *
 * A rest is a promise to every session, not to the one that met the limit.
 * Before this store the CLI half kept no rest at all: on 2026-12-22 a laptop
 * started each new agent session by asking the same twelve accounts whose
 * monthly quota was spent until 2027-01-01, and four reviewers died on it. The
 * durable half already rests accounts in its own state; this is the CLI's, and
 * the two agree because both use policy.ts's helpers and classify.ts's parser.
 *
 * WHY ONE FILE PER ACCOUNT (owner review, 2026-12-22): a single JSON map makes
 * every mark a read-modify-write, and two sessions marking at once lose each
 * other's rests (two processes with 300 marks each kept 24). Here a mark writes
 * only ITS account's file — temp file, then rename, atomic on POSIX — so no
 * writer can overwrite another's rest, and `read()` never writes at all.
 *
 * `<account>.json` holds `{ "<account id>": <epoch ms when it is back> }`, and
 * both halves also write `"about": { "why": "credit", "reset": <the provider's own time> }`
 * when the cause is known, for the all-resting sentence that says why an account
 * rests (the CLI wrote none before 2026-12-28). A file without one is a rest whose
 * reason nobody recorded. A
 * missing directory is no rests; a file that cannot be parsed or that names
 * something else is no rest and one warning, never a crash: a rest is an
 * optimisation, and a failed one must cost a retry, not the session. Every rest
 * is clamped to at most MAX_REST_MS (90 days) when it is written and when it is
 * read, so no typo or hostile date can hold an account for years. A rest ends by
 * itself: it is a time, judged against the caller's clock. It ends sooner when the
 * account answers in any session, and a signed-out rest of the old length, a day,
 * is over as soon as it is read (standing()).
 *
 * TO CLEAR ONE BY HAND: delete that account's file (or empty the directory to
 * forget every rest). Nothing else is needed; the next read sees no rest.
 */

import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { clampedUntil, OLD_SIGNED_OUT_REST_MS } from "./classify.ts";
import type { RestWhy } from "./classify.ts";
import { isOldSignedOutRest, markResting as markIn, restEntry } from "./policy.ts";
import type { RestingEntry, RestingStored } from "./policy.ts";

/** The directory of per-account rests inside the pi agent directory. */
export const RESTS_DIR_NAME = "fallback-rests";

/** Where the shared rests live for one pi agent directory. */
export function restsDir(agentDir: string): string {
  return join(agentDir, RESTS_DIR_NAME);
}

/** One account's file. The name is the account id, percent-encoded for a filesystem. */
export function restFile(dir: string, account: string): string {
  return join(dir, `${encodeURIComponent(account)}.json`);
}

/** How a store says something went wrong without throwing (the host's warn). */
export type Warn = (message: string) => void;

let tempCounter = 0;

/** The name the store had before 2026-12-22, when every rest lived in one map. */
const LEGACY_FILE_NAME = "fallback-rests.json";

/** A sleep that does not need a promise (the lock is taken synchronously). */
/** How old a lock file may be before it is a dead writer's. */
const STALE_LOCK_MS = 1_500;
/** How long a live writer (or a lock that cannot be removed) may hold this write
 * before it gives up on the shared file and keeps the rest in memory. */
const LOCK_WAIT_MS = 1_500;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `critical` while holding `<path>.lock`, so two sessions marking the SAME
 * account cannot lose each other's later time (owner re-check, 2026-12-22: a
 * plain read-then-write lost 1 of 120 races). The lock is a file created with
 * "wx"; a lock older than two seconds is stale (a crashed writer) and is taken
 * over, so no session can hang on a dead one. The wait is bounded.
 */
function withLock<T>(path: string, warn: Warn, critical: () => T): T | undefined {
  const lock = `${path}.lock`;
  // The directory is made first: the lock is created with "wx", and a missing
  // directory would otherwise look like a lock failure and drop the mark.
  try {
    mkdirSync(dirname(lock), { recursive: true });
  } catch (err) {
    warn(`fallback rest directory not made for ${path}: ${String(err)}`);
    return undefined;
  }
  const started = Date.now();
  let held = false;
  while (!held) {
    // THE DEADLINE AND THE SLEEP COME BEFORE EVERY RETRY, including a retry
    // after a stale lock that could not be removed (owner review, 2026-12-22):
    // a bare `continue` there spun forever on a read-only directory, a lock
    // owned by another user, or a DIRECTORY named like the lock — and pi froze
    // on the first mark.
    if (Date.now() - started > LOCK_WAIT_MS) {
      warn(
        `fallback rest lock for ${path} not free after ${String(LOCK_WAIT_MS)}ms; the rest is kept in memory only`,
      );
      return undefined;
    }
    try {
      closeSync(openSync(lock, "wx"));
      held = true;
      continue;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "EEXIST") {
        warn(`fallback rest lock for ${path} not taken: ${String(err)}`);
        return undefined;
      }
    }
    // A lock older than STALE_LOCK_MS is a writer that died holding it.
    let age: number;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      age = STALE_LOCK_MS + 1; // it vanished between open and stat: retry now
    }
    if (age > STALE_LOCK_MS) {
      try {
        unlinkSync(lock);
      } catch {
        // It cannot be removed (read-only, another owner, or a directory): the
        // loop's deadline is what ends this, not a blind retry.
      }
    }
    sleepSync(5);
  }
  try {
    return critical();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone (a stale takeover): nothing to do.
    }
  }
}

/**
 * Import the one-map file this store replaced (`<agent dir>/fallback-rests.json`)
 * and delete it: its future rests are written as per-account files, clamped like
 * every other rest; its past ones are dropped. Runs once, from createRestStore.
 */
export function migrateLegacyRestFile(dir: string, warn: Warn = () => {}, now: number = Date.now()): void {
  const legacy = join(dirname(dir), LEGACY_FILE_NAME);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(legacy, "utf-8"));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") warn(`fallback rests of ${LEGACY_FILE_NAME} unreadable (${String(err)}); left as they are`);
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn(`fallback rests of ${LEGACY_FILE_NAME} are not an object; left as they are`);
    return;
  }
  let imported = 0;
  for (const [account, until] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof until !== "number" || !Number.isSafeInteger(until)) continue;
    if (account === "" || account.length > 256) continue;
    if (clampedUntil(until, now) === undefined) continue;
    writeRest(dir, account, until, warn, now);
    imported += 1;
  }
  try {
    unlinkSync(legacy);
  } catch (err) {
    warn(`fallback rests of ${LEGACY_FILE_NAME} imported (${String(imported)}) but not removed: ${String(err)}`);
    return;
  }
  warn(`fallback rests: imported ${String(imported)} from ${LEGACY_FILE_NAME} and removed it`);
}

/** One account's rest in `dir`, or undefined when its file is absent, unreadable
 * or names a time not in the future. Reads that ONE file: a mark never touches
 * another account's rest, which is what makes two sessions safe at once. */
export function readRest(dir: string, account: string, warn: Warn = () => {}, now: number = Date.now()): number | undefined {
  const path = restFile(dir, account);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") warn(`fallback rest unreadable for ${account} (${String(err)}); treating it as none`);
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    warn(`fallback rest for ${account} is not an object; treating it as none`);
    return undefined;
  }
  const until = (parsed as Record<string, unknown>)[account];
  if (typeof until !== "number" || !Number.isSafeInteger(until)) return undefined;
  return standing(path, parsed, until, now);
}

/** How far a file's own time may lie from the moment its rest was counted from. */
const WRITE_SLACK_MS = 60_000;

/**
 * When the rest in `path` ends, clamped, or undefined when it is over. A signed-out rest of a day is over whatever its
 * time says (policy.ts, isOldSignedOutRest). Before 2026-12-28 the CLI wrote no reason, and a session that has run since
 * then still writes none: there, a rest that ends a day after its file was written is taken for a signed-out one. Taking
 * another for it costs one request, and the answer to that one writes the rest anew.
 */
function standing(path: string, parsed: object, until: number, now: number): number | undefined {
  const held = clampedUntil(until, now);
  if (held === undefined) return undefined;
  const about = aboutOf(parsed);
  if (isOldSignedOutRest({ until: held, ...about }, now)) return undefined;
  if (about.why !== undefined || about.reset !== undefined) return held;
  try {
    return Math.abs(until - statSync(path).mtimeMs - OLD_SIGNED_OUT_REST_MS) < WRITE_SLACK_MS ? undefined : held;
  } catch {
    return undefined; // another session ended it just now
  }
}

/** Why an account rests, when its file says it. */
type About = { readonly why?: RestWhy; readonly reset?: number };

// EVERY reason a rest can carry belongs here, or a file is written with one and
// read back without it: a chat that read it then said "is resting, and this
// piercloud did not record why" about a cause we had (security read, 2026-12-24
// — "refused" was missing).
const WHYS: ReadonlySet<unknown> = new Set<RestWhy>(["limit", "credit", "signed-out", "refused", "error"]);

/** The `about` of one account's file; a file without one, or one that can't be read, says nothing. */
function readAbout(dir: string, account: string): About {
  try {
    return aboutOf(JSON.parse(readFileSync(restFile(dir, account), "utf-8")));
  } catch {
    return {}; // readRest and readRests warn about a broken file
  }
}

function aboutOf(parsed: unknown): About {
  const about = (parsed as { about?: unknown } | null)?.about;
  if (about === null || typeof about !== "object") return {};
  const { why, reset } = about as { why?: unknown; reset?: unknown };
  return {
    ...(WHYS.has(why) ? { why: why as RestWhy } : {}),
    ...(typeof reset === "number" && Number.isSafeInteger(reset) ? { reset } : {}),
  };
}

/**
 * Every rest in `dir` that is still in the future at `now`, clamped to the cap.
 * Pure: it reads, and writes nothing (owner review: a read that rewrites loses
 * another process's mark). A file it cannot use is one warning and no rest.
 */
export function readRests(dir: string, warn: Warn = () => {}, now: number = Date.now()): Record<string, number> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") warn(`fallback rests unreadable: ${String(err)}`);
    return {};
  }
  const out: Record<string, number> = {};
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
    const path = join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf-8"));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "ENOENT") continue; // another session ended it just now
      warn(`fallback rest unreadable in ${name} (${String(err)}); treating it as none`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      warn(`fallback rest in ${name} is not an object; treating it as none`);
      continue;
    }
    for (const [account, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof until !== "number" || !Number.isSafeInteger(until)) continue;
      if (account === "" || account.length > 256) continue;
      const held = standing(path, parsed, until, now);
      if (held === undefined) continue;
      const existing = out[account];
      out[account] = existing !== undefined && existing > held ? existing : held;
    }
  }
  return out;
}

/**
 * Write ONE account's rest atomically (temp file in the same directory, then
 * rename). A time not in the future, or one past the cap, is written as the cap;
 * a time not in the future at all deletes the file instead. A failed write is
 * one warning — a session must never fail because a rest could not be remembered.
 */
export function writeRest(
  dir: string,
  account: string,
  until: number,
  warn: Warn = () => {},
  now: number = Date.now(),
  about: About = {},
): void {
  const held = clampedUntil(until, now);
  const path = restFile(dir, account);
  if (held === undefined) {
    clearRest(dir, account, warn);
    return;
  }
  tempCounter += 1;
  const temp = `${path}.${String(process.pid)}.${String(tempCounter)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    const said = about.why === undefined && about.reset === undefined ? {} : { about: { why: about.why, reset: about.reset } };
    writeFileSync(temp, `${JSON.stringify({ ...said, [account]: held }, null, 2)}\n`, "utf-8");
    renameSync(temp, path);
  } catch (err) {
    try {
      unlinkSync(temp);
    } catch {
      // The temp file is already gone, or was never written.
    }
    warn(`fallback rest for ${account} not written: ${String(err)}`);
  }
}

/** Forget one account's rest (the person's pick, a new credential, a reset). */
export function clearRest(dir: string, account: string, warn: Warn = () => {}): void {
  try {
    unlinkSync(restFile(dir, account));
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") warn(`fallback rest for ${account} not cleared: ${String(err)}`);
  }
}

/**
 * Delete the rest files that are over at `now` (standing()). Such a
 * file is dead weight; this is the only place a read-shaped operation deletes
 * anything, and it deletes only what has already expired.
 */
export function pruneRests(dir: string, now: number, warn: Warn = () => {}): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".tmp")) continue;
    const path = join(dir, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf-8"));
    } catch {
      continue; // unreadable files are left for the read path's warning
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const file = parsed;
    const alive = Object.values(file).some((until) => typeof until === "number" && Number.isSafeInteger(until) && standing(path, file, until, now) !== undefined);
    if (alive) continue;
    try {
      unlinkSync(path);
    } catch (err) {
      warn(`fallback rest ${name} not pruned: ${String(err)}`);
    }
  }
}

/** What a host needs from the store: the rests now, a new one, and a question. */
export interface RestStore {
  /** The accounts resting at `now`; over rests are left out (and never rewritten). */
  read(now: number): Record<string, number>;
  /** The same with why each one rests, where its file says so. */
  entries(now: number): Record<string, RestingEntry>;
  /** Rest `account` until `until` (clamped); a time not in the future clears it. */
  mark(account: string, until: number, now: number, about?: About): void;
  /** Forget `account`'s rest: it answered. */
  clear(account: string): void;
  /** Whether `account` is resting at `now`. */
  isResting(account: string, now: number): boolean;
  /** Delete the rest files that are over at `now`. */
  prune(now: number): void;
}

/** The store one process uses. Every call re-reads the directory, so another
 * session's rest is honoured at the next settle, not at the next start. */
export function createRestStore(dir: string, warn: Warn = () => {}): RestStore {
  migrateLegacyRestFile(dir, warn);
  // A mark the shared file could not take (a read-only directory, a lock that
  // cannot be broken) still holds FOR THIS PROCESS: the session behaves the
  // same and the next one retries the write (owner review, 2026-12-22).
  const memory: Record<string, RestingEntry> = {};
  const merged = (now: number): Record<string, number> => {
    const out = readRests(dir, warn, now);
    for (const [account, { until }] of Object.entries(memory)) {
      if (until <= now) {
        delete memory[account];
        continue;
      }
      const existing = out[account];
      out[account] = existing !== undefined && existing > until ? existing : until;
    }
    return out;
  };
  return {
    read: (now: number): Record<string, number> => merged(now),
    entries(now: number): Record<string, RestingEntry> {
      const out: Record<string, RestingEntry> = {};
      for (const [account, until] of Object.entries(merged(now))) {
        out[account] = memory[account]?.until === until ? memory[account] : { until, ...readAbout(dir, account) };
      }
      return out;
    },
    mark(account: string, until: number, now: number, about: About = {}): void {
      // KEEP THE LATER (owner review): this account's own file is read, and a
      // shorter, dateless limit never shortens a rest already there. No other
      // account's file is read or written, so two sessions cannot lose each
      // other's marks; and the read+write pair holds the account's lock, so two
      // sessions marking the SAME account cannot lose the later one either.
      const written = withLock(restFile(dir, account), warn, () => {
        const resting: Record<string, RestingStored> = {};
        const existing = readRest(dir, account, warn, now);
        if (existing !== undefined) resting[account] = { until: existing, ...readAbout(dir, account) };
        markIn(resting, account, until, now, about.why, about.reset);
        const kept = restEntry(resting, account);
        if (kept === undefined) clearRest(dir, account, warn);
        else writeRest(dir, account, kept.until, warn, now, kept);
        return true;
      });
      if (written === undefined) {
        const held = clampedUntil(until, now);
        if (held === undefined) delete memory[account];
        else if ((memory[account]?.until ?? 0) <= held) memory[account] = { ...about, until: held };
      }
    },
    clear(account: string): void {
      delete memory[account];
      clearRest(dir, account, warn);
    },
    isResting(account: string, now: number): boolean {
      const until = merged(now)[account];
      return until !== undefined && until > now;
    },
    prune(now: number): void {
      pruneRests(dir, now, warn);
    },
  };
}
