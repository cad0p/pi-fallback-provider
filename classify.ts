/**
 * Which model errors another account can fix, what one failure means for the
 * account that answered, and how long an account that ran out should rest
 * (framework-free, Node-free).
 *
 * The durable half only switches accounts after a run has ENDED in
 * `model_error` and only when the error is one a different account can fix:
 * the provider's limit was reached, the account is out of credit, the account
 * is signed out, or the provider refuses the WORKSPACE that account's key
 * belongs to. A bad request, a context overflow, a content filter, a missing
 * model, a network/transport failure or a provider-side 5xx/overload is the
 * same on every account, so it never switches.
 *
 * The patterns come from pi-ai's real error shapes (its
 * NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN and the wording providers send)
 * plus the auth/sign-in errors pi-ai surfaces as `AssistantMessage.errorMessage`.
 * When nothing matches, the answer is null: an unknown error never switches.
 *
 * ZERO pi imports and ZERO Node imports: pure functions only, so every host
 * can import this module.
 */

export type AccountErrorCategory = "limit" | "credit" | "signed-out" | "refused";

/** Rest when the error text names no reset time (limit / out of credit). */
export const DEFAULT_REST_MS = 60 * 60 * 1000;

/**
 * Rest for an account that is OUT OF CREDIT, which is the one reason no clock
 * can end: somebody has to add credit.
 *
 * FIVE MINUTES, NOT AN HOUR (owner, 2026-12-23; measured on pier: two Claude
 * API keys answered 400 "Your credit balance is too low", and Settings showed
 * "At its limit until 06:25" — our own hour-long pause, shown as a fact about
 * the account). An hour of not trying is an hour during which the person's own
 * top-up cannot be used; five minutes costs at most one refused request per
 * five minutes, and "Use it anyway" still clears it at once.
 */
export const CREDIT_REST_MS = 5 * 60 * 1000;

/**
 * Rest for a signed-out account: FIVE MINUTES, as for one out of credit, and for the same reason: signing in again is the
 * person's own act, and nothing tells the other sessions of it. It was a day, and a resting account is never asked, so
 * it can't show that it works: on 2026-12-29 an account that kept answering in the chats already on it was skipped by
 * every switch for 24 hours. An account that is really signed out costs one refused request per five minutes.
 */
export const SIGNED_OUT_REST_MS = 5 * 60 * 1000;

/** What {@link SIGNED_OUT_REST_MS} was until 2026-12-30: stores still hold such rests, and a session that has run since before writes more. */
export const OLD_SIGNED_OUT_REST_MS = 24 * 60 * 60 * 1000;

/**
 * Rest for an account whose WORKSPACE its provider refuses (OpenCode Go's
 * "403 Workspace access denied"), which is a fact about the account and not a
 * burst: only the person can repair the workspace's plan or access.
 *
 * ONE HOUR, NOT A DAY (owner, 2026-12-24; measured on pier: thirteen OpenCode Go
 * accounts of one provider answered 403 "Workspace access denied" on EVERY turn,
 * so a chat spent thirteen refusals — about 6 s — before it reached an account
 * that answered, and did it again on the next turn, because nothing rested
 * them). A day would hide a workspace the person repairs within the hour; an
 * hour costs at most thirteen cheap refusals an hour, and a walk skips a
 * resting account without a request at all.
 */
export const REFUSED_REST_MS = 60 * 60 * 1000;

/** How long a BARE rate limit — a 429, "too many requests" or "rate limit"
 * that names NO reset time — rests an account, and only in the process that
 * saw it (owner rule 5, 2026-12-22: a limit with no time says nothing about a
 * machine-wide rest). */
export const BARE_RATE_LIMIT_REST_MS = 60_000;

type Rule = { readonly category: AccountErrorCategory; readonly pattern: RegExp };

/**
 * Out of credit / billing exhaustion. Checked before limit rules because
 * OpenAI's quota wording also says "billing", and Anthropic sends "credit
 * balance is too low" inside an `invalid_request_error`.
 */
const CREDIT_RULES: readonly Rule[] = [
  { category: "credit", pattern: /credit balance is too low/i },
  { category: "credit", pattern: /insufficient[_ ]credits?/i },
  { category: "credit", pattern: /out of credits?/i },
  { category: "credit", pattern: /no credits? (?:left|remaining)/i },
  { category: "credit", pattern: /credits? (?:exhausted|depleted|used up)/i },
  { category: "credit", pattern: /(?:purchase|add|buy) credits/i },
  { category: "credit", pattern: /insufficient[_ ](?:balance|funds)/i },
  { category: "credit", pattern: /balance is too low/i },
  { category: "credit", pattern: /available balance/i },
  { category: "credit", pattern: /payment required/i },
  { category: "credit", pattern: /(?<![a-z0-9])402(?![a-z0-9])/ },
  { category: "credit", pattern: /insufficient_quota/i },
  { category: "credit", pattern: /exceeded your current quota/i },
  { category: "credit", pattern: /out of budget/i },
  { category: "credit", pattern: /\bbilling\b/i },
];

/** Rate/usage/plan limits, including the quota patterns pi-ai marks non-retryable. */
const LIMIT_RULES: readonly Rule[] = [
  { category: "limit", pattern: /GoUsageLimitError/ },
  { category: "limit", pattern: /FreeUsageLimitError/ },
  { category: "limit", pattern: /Monthly usage limit reached/i },
  { category: "limit", pattern: /quota exceeded/i },
  { category: "limit", pattern: /quota_exceeded/i },
  { category: "limit", pattern: /usage[_ ]limit/i },
  { category: "limit", pattern: /limit reached/i },
  { category: "limit", pattern: /hit your limit/i },
  { category: "limit", pattern: /reached (?:your monthly|today's) .*?(?:allowance|limit)/i },
  { category: "limit", pattern: /Monthly Google AI Ultra allowance reached/i },
  { category: "limit", pattern: /is not available on the Google AI Ultra plan/i },
  { category: "limit", pattern: /subscription_sharing_usage_limit_exceeded/i },
  { category: "limit", pattern: /subscription_sharing_workplace_individual_usage_limit_exceeded/i },
  { category: "limit", pattern: /"code"\s*:\s*"?1308(?![0-9])/ },
  { category: "limit", pattern: /rate[ _-]?limit/i },
  { category: "limit", pattern: /too many requests/i },
  { category: "limit", pattern: /throttl/i },
  { category: "limit", pattern: /(?<![a-z0-9])429(?![a-z0-9])/ },
  { category: "limit", pattern: /ResourceExhausted/i },
  { category: "limit", pattern: /resource_exhausted/i },
  { category: "limit", pattern: /exceeded your (?:current )?quota/i },
  { category: "limit", pattern: /(?:weekly|daily|monthly|plan) limit/i },
  { category: "limit", pattern: /allowance (?:reached|exhausted)/i },
];

/**
 * A WORKSPACE the provider refuses, which is the account's own standing and not
 * one model's: another account of the same provider may still answer.
 *
 * MEASURED (OpenCode Go, pier, 2026-12-24): the body is
 * `{"type":"error","error":{"type":"permission_error","message":"Workspace access denied"}}`
 * with HTTP 403, and the same key answers it on the inference endpoint, on Zen's
 * metering endpoint and from another machine, so nothing the client sends is
 * involved. OpenCode Console says the same about a workspace whose Go
 * subscription ended or lapsed (anomalyco/opencode#58314, #68520).
 *
 * ONLY WORDS ABOUT THE WORKSPACE OR THE ACCOUNT COUNT: a 403 is also what one
 * MODEL the plan does not include answers ("Model access is disabled", "Model
 * glm-5 is not enabled for this workspace" — which names a workspace and is
 * still about one model), and what one refused request answers. Resting an
 * account for those would hide an account that is fine everywhere else, so
 * there is no rule for a bare 403, none for `permission_error` alone, and none
 * that keys on the type field beside any mention of a workspace (security read,
 * 2026-12-24: it caught the model wording above, and two lookaheads over a long
 * error page went quadratic — 40 KB took 4.3 s).
 */
const REFUSED_RULES: readonly Rule[] = [
  // "Workspace access denied" (OpenCode Go's API) / "Workspace access
  // restricted" (its Console, anomalyco/opencode#58314).
  { category: "refused", pattern: /workspace (?:access )?(?:denied|restricted|suspended)/i },
  // "An active OpenCode Go subscription is required to use Go models": the
  // workspace's plan lapsed or ended, which is the account's, not a model's.
  // One to four words, because the plan's name has two ("OpenCode Go").
  { category: "refused", pattern: /active (?:[\w.-]+ ){1,4}subscription is required/i },
];

/** Signed out / invalid credentials: another account may still be signed in. */
const SIGNED_OUT_RULES: readonly Rule[] = [
  { category: "signed-out", pattern: /invalid[ _-]?api[ _-]?key/i },
  { category: "signed-out", pattern: /incorrect api key/i },
  { category: "signed-out", pattern: /api key not valid/i },
  { category: "signed-out", pattern: /invalid\s+x-api-key/i },
  { category: "signed-out", pattern: /authentication[_ -]?(?:error|failed|required)/i },
  { category: "signed-out", pattern: /unauthenticated/i },
  { category: "signed-out", pattern: /unauthorized/i },
  { category: "signed-out", pattern: /not authenticated/i },
  { category: "signed-out", pattern: /invalid[_ ]credentials?/i },
  { category: "signed-out", pattern: /credentials? (?:expired|invalid|revoked)/i },
  { category: "signed-out", pattern: /sign[ -]?in (?:again|expired|required)/i },
  { category: "signed-out", pattern: /please (?:sign|log) ?in/i },
  { category: "signed-out", pattern: /login (?:expired|required)/i },
  { category: "signed-out", pattern: /re-?authenticate/i },
  { category: "signed-out", pattern: /token (?:has )?expired/i },
  { category: "signed-out", pattern: /expired (?:access |oauth |refresh )?token/i },
  { category: "signed-out", pattern: /invalid_grant/i },
  { category: "signed-out", pattern: /invalid_token/i },
  { category: "signed-out", pattern: /revoked/i },
  { category: "signed-out", pattern: /ACCESS_TOKEN_SCOPE_INSUFFICIENT/i },
  { category: "signed-out", pattern: /failed to refresh (?:the )?token/i },
  { category: "signed-out", pattern: /account (?:is )?(?:disabled|deactivated|suspended)/i },
  { category: "signed-out", pattern: /(?<![a-z0-9])401(?![a-z0-9])/ },
];

// Order is the answer: a credit or limit body is never a standing refusal (it
// may quote a workspace), and a refusal's own words win over the "unauthorized"
// a 403 body sometimes also carries.
const RULES: readonly Rule[] = [...CREDIT_RULES, ...LIMIT_RULES, ...REFUSED_RULES, ...SIGNED_OUT_RULES];

/**
 * Classify one provider error text. Answers the reason another account can
 * fix, or null when the error is not account-fixable (bad request, context
 * overflow, content filter, missing model, network/transport failure,
 * provider overload/5xx, or anything unknown).
 */
export function classifyAccountError(text: string | null | undefined): AccountErrorCategory | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return rule.category;
  }
  return null;
}

/** The words a status line uses for each reason, with no account and no clock
 * (the chat line's own sentence is {@link accountReason}). */
export function accountErrorLabel(category: AccountErrorCategory): string {
  if (category === "credit") return "out of credit";
  if (category === "signed-out") return "signed out";
  if (category === "refused") return "refused by its provider";
  return "limit reached";
}

/** An epoch as the clock a person reads beside a reset: "17:00 UTC" for today,
 * "2027-03-22 12:00 UTC" for any other day. A bare clock for a rest that ends
 * tomorrow is the same half-truth as an invented time: it reads as "in an hour"
 * whatever the day (a monthly quota clamped to MAX_REST_MS printed "resets
 * 12:00 UTC" and nothing said which 12:00). */
function clockOf(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const today = new Date(now);
  const sameDay =
    date.getUTCFullYear() === today.getUTCFullYear() &&
    date.getUTCMonth() === today.getUTCMonth() &&
    date.getUTCDate() === today.getUTCDate();
  if (sameDay) return `${hours}:${minutes} UTC`;
  const day = date.toISOString().slice(0, 10);
  return `${day} ${hours}:${minutes} UTC`;
}

/**
 * Why an account failed, as the one chat line says it AFTER the account's name,
 * with the clock the PROVIDER named when it named one:
 *
 *   "reached its usage limit (resets 17:00 UTC)"
 *   "is out of credit"
 *   "is signed out"
 *   "failed (a provider error)"
 *
 * Two rules, both measured (owner, 2026-12-23; the sandbox's 402 says
 * "usage limit reached · resets 5pm (UTC)"):
 *
 *  - the clock is the one `parseResetAt` reads, never the default hour and never
 *    our own cap: the cap bounds how long THIS half pauses, and a sentence that
 *    printed it as the provider's reset would put a time on the account that its
 *    provider never named;
 *  - a quota that NAMES a reset is told as a usage limit, not as "out of credit".
 *    A window that frees itself at 17:00 is not a bill to pay, and sending a
 *    person to a billing page for it is the wrong advice. "out of credit" is
 *    kept for the credit errors that name no time, which are the ones only the
 *    person's own top-up can fix.
 */
export function accountReason(
  category: AccountErrorCategory | null,
  text: string | null | undefined,
  now: number,
): string {
  // THE PROVIDER'S OWN TIME, NEVER OUR CLAMP: the cap below bounds how long THIS
  // half pauses, and printing the capped value as the provider's reset would put
  // a clock on the account that its own provider never named (found by the
  // maintainer's review, 2026-12-23: a monthly quota clamped to MAX_REST_MS read
  // "resets 12:00 UTC", which was ours, not its).
  const parsed = parseResetAt(text, now);
  const clock = parsed === undefined ? "" : ` (resets ${clockOf(parsed, now)})`;
  if (category === "signed-out") return "is signed out";
  if (category === "refused") return `is refused by its provider${clock}`;
  if (category === "limit") return `reached its usage limit${clock}`;
  if (category === "credit") return parsed === undefined ? "is out of credit" : `reached its usage limit${clock}`;
  return "failed (a provider error)";
}

const UNIT_MS: Readonly<Record<string, number>> = {
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
};

function parseDuration(text: string): number | undefined {
  const pattern = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
  let total = 0;
  let matched = false;
  for (const match of text.matchAll(pattern)) {
    const unit = UNIT_MS[match[2].toLowerCase()];
    if (unit === undefined) continue;
    total += Number(match[1]) * unit;
    matched = true;
  }
  return matched ? total : undefined;
}

function parseClockTime(text: string, now: number): number | undefined {
  const pattern = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(?(UTC|GMT)\)?)?/i;
  const match = pattern.exec(text);
  if (!match) return undefined;
  const hourText = match[1];
  const minuteText = match[2];
  const meridiem = match[3]?.toLowerCase();
  const zone = match[4];
  // Require an explicit clock form so a bare number after "resets" is not a time.
  if (meridiem === undefined && minuteText === undefined && zone === undefined) return undefined;
  let hour = Number(hourText);
  if (!Number.isFinite(hour)) return undefined;
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (!Number.isFinite(minute) || minute < 0 || minute > 59) return undefined;
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return undefined;
    hour = hour % 12;
    if (meridiem === "pm") hour += 12;
  } else if (hour < 0 || hour > 23) {
    return undefined;
  }
  const date = new Date(now);
  const candidate = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    hour,
    minute,
    0,
    0,
  );
  return candidate > now ? candidate : candidate + 86_400_000;
}

/**
 * Parse when an account comes back from the error text, or undefined when the
 * text names no usable future time. Shapes seen in provider errors:
 *   "You've hit your limit · resets 5pm (UTC)"
 *   "Resets in 5h 18m" / "resets in 2d 4h"
 *   "Please try again in 20s" / "retry after 30 seconds" / "retry-after: 120"
 *   "resets at 2026-12-23T00:00:00Z"
 */
export function parseResetAt(text: string | null | undefined, now: number): number | undefined {
  if (typeof text !== "string" || text.trim() === "" || !Number.isFinite(now)) return undefined;
  let candidate: number | undefined;
  // The FIRST form that names a usable future time wins, in this order. A form
  // that names only a time already gone does not stop the search (owner review,
  // 2026-12-22: "usage limit reached (log 2026-12-22); resets in 21 days" used to
  // fall through to the default hour because the stray date was taken first).
  const consider = (value: number | undefined): void => {
    if (candidate === undefined && value !== undefined && Number.isFinite(value) && value > now + 1000) {
      candidate = value;
    }
  };

  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(text);
  if (iso) consider(Date.parse(iso[1]));

  // A calendar date, the shape a spent monthly plan names: "resets 2027-01-01
  // 00:00 UTC", "resets at 2027-01-01", "resets on 2027-03-05 09:30 UTC". ANCHORED
  // TO "resets" (owner review): a date anywhere else in an error ("403 prefix
  // 2027-09-09 rate limit") is not a promise about when the account is back. The
  // clock and the zone are both optional; a bare date means midnight UTC.
  const calendar = /\bresets?\s+(?:at\s+|on\s+)?(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?(?:\s*(?:Z|UTC|GMT))?\b/i.exec(text);
  if (calendar) {
    const [, year, month, day, hour, minute, second] = calendar;
    const y = Number(year);
    const mo = Number(month) - 1;
    const d = Number(day);
    const h = Number(hour ?? 0);
    const mi = Number(minute ?? 0);
    const s = Number(second ?? 0);
    const plausible =
      Number.isFinite(y) && Number.isFinite(mo) && Number.isFinite(d) &&
      mo >= 0 && mo <= 11 && d >= 1 && d <= 31 &&
      h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && s >= 0 && s <= 59;
    if (plausible) consider(Date.UTC(y, mo, d, h, mi, s));
  }

  const relative = /(?:resets?\s+in|try\s+again\s+in|retry\s+(?:in|after))\s*:?\s*([^.;,\n]+)/i.exec(text);
  if (relative) {
    const duration = parseDuration(relative[1]);
    consider(duration === undefined ? undefined : now + duration);
  }

  // "retry-after: 120", "retry after 60", "retry-after: 2 minutes".
  const retryAfter = /retry[-\s]?after\s*:?\s*(\d+)\s*([a-z]+)?/i.exec(text);
  if (retryAfter) {
    const value = Number(retryAfter[1]);
    const unit = retryAfter[2] !== undefined ? UNIT_MS[retryAfter[2].toLowerCase()] : 1000;
    consider(Number.isFinite(value) && unit !== undefined ? now + value * unit : undefined);
  }

  consider(parseClockTime(text, now));

  return candidate;
}

/** The longest a rest may last: 90 days (owner review, 2026-12-22). A provider
 * that names a year, or a typo that names 9999, must not hold an account — for
 * every session on the machine — beyond a quarter. */
export const MAX_REST_MS = 90 * 24 * 60 * 60 * 1000;

/** The future time a rest may name: never past `until`, never past the 90-day cap. */
export function clampedUntil(until: number, now: number): number | undefined {
  if (!Number.isFinite(until) || until <= now) return undefined;
  return Math.min(until, now + MAX_REST_MS);
}

/** Why an account rests: the categories, plus the plain "error" of a failure
 * nothing names (which still rests, so a repeated error cannot pull the run
 * back to the same account on the next turn). */
export type RestWhy = AccountErrorCategory | "error";

/**
 * One account's rest, as it is STORED and as a panel or a chat line reads it:
 *
 *   until   epoch ms this machine will not try the account again (our pause);
 *   why     the reason, which decides the words;
 *   reset   epoch ms the PROVIDER named, and ABSENT when it named none — the
 *           only clock a sentence may print as a fact about the account.
 *
 * The two times are different facts and must never be merged (measured on pier
 * 2026-12-23: an hour of our own pause was shown as "At its limit until 06:25",
 * a promise nobody made). `until` is ours; `reset` is the provider's.
 */
export type Rest = { readonly until: number; readonly why: RestWhy; readonly reset?: number };

/**
 * The rest one failed attempt earns. `reset` is set only when the provider
 * named a usable time; otherwise the pause is by reason, and out of credit
 * earns the short one because a top-up is the person's own act
 * ({@link CREDIT_REST_MS}).
 */
export function restFor(text: string | null | undefined, category: AccountErrorCategory | null, now: number): Rest {
  const why: RestWhy = category ?? "error";
  const parsed = parseResetAt(text, now);
  if (parsed !== undefined) {
    // `until` is OURS (capped, and ending early is always allowed); `reset` is the
    // provider's, kept whole so the one sentence that may print a clock prints ITS
    // time and not the cap (maintainer review, 2026-12-23).
    return { until: Math.min(parsed, now + MAX_REST_MS), why, reset: parsed };
  }
  const pause =
    why === "signed-out"
      ? SIGNED_OUT_REST_MS
      : why === "credit"
        ? CREDIT_REST_MS
        : why === "refused"
          ? REFUSED_REST_MS
          : DEFAULT_REST_MS;
  return { until: Math.min(now + pause, now + MAX_REST_MS), why };
}

/** Epoch ms an account that failed with `category` rests until, never more than
 * MAX_REST_MS from `now` (clamped here, and again when the rest is stored). */
export function restUntilFor(text: string | null | undefined, category: AccountErrorCategory, now: number): number {
  return restFor(text, category, now).until;
}

/**
 * What a RESTING account says, and a clock ONLY when the provider named one:
 *
 *   "is out of credit"
 *   "is at its limit until 17:00 UTC"
 *   "is at its limit, and the provider named no reset time"
 *   "is signed out"
 *   "is refused by its provider"
 *   "failed (a provider error)"
 *
 * This is the same table {@link accountReason} reads (a quota that NAMES a
 * reset is a usage limit, not a bill; a credit error that names none is a bill,
 * not a window), applied to a STORED rest: after a restart there is no error
 * text left to re-read, so the reason and the provider's clock have to travel
 * with the rest. ONE vocabulary, two renderers: {@link accountReason} composes
 * a switch line ("reached its usage limit (resets 17:00 UTC)"), this composes
 * the words a resting account is described by, which is what a panel and a
 * resting line show.
 */
export function restingWords(rest: Rest, now: number): string {
  if (rest.why === "signed-out") return "is signed out";
  if (rest.why === "refused") return "is refused by its provider";
  if (rest.why === "error") return "failed (a provider error)";
  const clock = rest.reset === undefined ? "" : ` until ${clockOf(rest.reset, now)}`;
  if (rest.why === "credit" && rest.reset === undefined) return "is out of credit";
  if (clock === "") return "is at its limit, and the provider named no reset time";
  return `is at its limit${clock}`;
}

/** Whether a reason is one only the person can end (a top-up, a new sign-in, a
 * workspace repaired in the provider's console), which is what makes the
 * sentence carry advice instead of a time. */
export function isSelfFixable(why: RestWhy): why is "credit" | "signed-out" | "refused" {
  return why === "credit" || why === "signed-out" || why === "refused";
}

/**
 * Whether the request never reached a provider at all.
 *
 * An offline machine answers every host the same way — `fetch failed`,
 * `getaddrinfo EAI_AGAIN`, `ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT` — and
 * those words say nothing about the ACCOUNT that happened to be in front of
 * them (owner report, 2026-12-22: a laptop's Wi-Fi was off for 15 minutes and
 * every running agent walked the whole candidate ring about seven times, ~110
 * errors per account). A transport failure is therefore never a reason to rest
 * an account, and never a reason to move off it while the network is out.
 *
 * The patterns are what Node's fetch/undici, its DNS layer, and pi's own
 * wrapper ("Connection error.") actually print. A text that NAMES an HTTP
 * status is not one of these: the provider answered, so the failure is about it
 * and the ordinary account rules own it (see {@link classifyAccountError}).
 */
const TRANSPORT_RULES: readonly RegExp[] = [
  /fetch failed/i,
  /\b(?:EAI_AGAIN|ENOTFOUND|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|EADDRNOTAVAIL)\b/,
  /\bUND_ERR_[A-Z_]+\b/,
  /getaddrinfo/i,
  /\bconnect(?:ion)? (?:error|refused|reset|timed out|closed|aborted)\b/i,
  /\bsocket (?:hang up|error|closed)\b/i,
  /\bnetwork (?:error|failure|is (?:down|unreachable)|unreachable)\b/i,
  /\b(?:dns|name) (?:lookup|resolution) (?:failed|error)\b/i,
  /\bcould not (?:resolve|connect to)\b/i,
  /\brequest to \S+ failed\b/i,
];

/** An HTTP status in the words: the provider answered, so this is its own fault. */
const HTTP_STATUS = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s*code)?)\s*[:=]?\s*[1-5]\d\d\b/i;

/**
 * The relay's own reachability sentence, in its two measured shapes:
 * "Couldn't reach <Row>: no answer after 5 seconds." and "Couldn't reach <Row>:
 * the connection could not be opened." (pc-tenant #5118). It is a fact about the
 * ENDPOINT — no account did anything wrong — and pi's client composes every
 * answer as "<status> <body>", so it arrives behind a 502.
 */
const UNREACHABLE = /\bcouldn't reach\b|\bthe connection could not be opened\b|\bno answer after \d+ seconds?\b/i;

/**
 * Whether a failure is one of transport (the network, not the account). See
 * {@link TRANSPORT_RULES}; empty text, and a text that names an HTTP status,
 * are not transport failures — EXCEPT the relay's own reachability sentence,
 * which is checked FIRST because the client hangs its status prefix on it
 * ("502 Couldn't reach Anthropic: ..."): a provider that could not be opened
 * never answered, whatever the prefix says.
 */
export function isTransportFailure(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.trim() === "") return false;
  if (UNREACHABLE.test(text)) return true;
  if (HTTP_STATUS.test(text)) return false;
  return TRANSPORT_RULES.some((rule) => rule.test(text));
}

/**
 * Whether a failure is a bare rate limit: the provider said "429", "rate limit"
 * or "too many requests" and named NO reset time. The owner's ruling
 * (2026-12-22): a bare 429 is not written to the shared rest file at all — the
 * turn switches away from it, and the next turn may ask again, because a rate
 * limit with no time says nothing about a machine-wide rest. A 429 with a
 * retry-after is not bare and rests for exactly that long; a 402 or a usage
 * limit keeps its shared rest.
 */
export function isBareRateLimit(text: string | null | undefined, now: number): boolean {
  if (typeof text !== "string" || text.trim() === "") return false;
  if (parseResetAt(text, now) !== undefined) return false;
  return /(?<![a-z0-9])429(?![a-z0-9])|too many requests|rate[ _-]?limit/i.test(text);
}

// ---------------------------------------------------------------------------
// What one failure means: the decision every host makes the same way
// ---------------------------------------------------------------------------

/**
 * Where a rest is written. `"shared"` is the host's own store — the CLI's
 * machine-wide rest files (rests.ts), a durable host's `resting` document — so
 * every session on the machine honours it. `"process"` is this process's
 * memory only, and dies with it: a bare rate limit is no machine-wide fact.
 */
export type RestPlacement = "shared" | "process";

/** The rest one failure earns: whose, until when, and where it is written. */
export interface RestVerdict {
  readonly account: string;
  readonly until: number;
  readonly placement: RestPlacement;
}

/**
 * The endpoints a failure could be about, when the host can say: the one the
 * failing model/account reaches, and the one every candidate would reach.
 *
 * The host supplies these because only it knows its own routes — the CLI's
 * account ids collapse to a base provider (sibling accounts are one host), and a
 * slice's rows all reach the same relay. The RULE that reads them lives in
 * {@link decideFailure}, so no host gets an opinion of its own.
 */
export interface EndpointsLike {
  /** The endpoint the failing model/account reaches. */
  readonly failed: string;
  /** The endpoint each candidate would reach; empty is "there are none". */
  readonly candidates: readonly string[];
}

/** What one failed turn means for the account that answered. */
export interface FailureVerdict {
  /** The reason another account can fix, or null when nothing names one. */
  readonly category: AccountErrorCategory | null;
  /** The network, not the account: no rest, and never an account's fault. */
  readonly transport: boolean;
  /** A rate limit that named no reset time ({@link isBareRateLimit}). Answered
   * only once a reason was named at all: it describes the rest this verdict
   * chose, and is not the standalone answer to "is this a bare 429?". */
  readonly bareRateLimit: boolean;
  /** The rest this failure earns, or null when it rests nothing. */
  readonly rest: RestVerdict | null;
  /**
   * For a TRANSPORT failure: whether trying the next candidate can teach
   * anything — true only when some candidate reaches an endpoint other than the
   * one that did not answer.
   *
   * The owner's ruling (2026-12-23) is ONE rule for every surface: move once, to
   * learn whether another endpoint answers. That move teaches nothing when every
   * candidate is the same endpoint — a slice's sibling accounts are behind the
   * one relay that did not answer — so there the same rule says hold: wait (the
   * CLI's offline wait) or say so once (a durable host) instead of walking to an
   * account that reaches the dead host too. This is a property of the ROUTES, not
   * of the surface: the CLI, bb and Pi Roam read the same field, and a host that
   * cannot name its endpoints leaves it true (the move-once rule, unchanged).
   *
   * Always false for a failure that is not transport: the ordinary switch owns
   * the move, not this.
   */
  readonly anotherEndpoint: boolean;
}

/**
 * Decide what ONE provider failure means for the account that answered it.
 *
 * This is the decision the pi CLI has always made `agent_before_settle`, and it
 * is the decision every other host follows — not a second opinion (owner ruling
 * 2026-12-22: "The cli approach is tried and tested don't reinvent the wheel
 * reuse it. It has worked well."). Both halves of this package call it, so a
 * failure cannot mean one thing in the CLI and another on a slice:
 *
 *  - the reason is the classify table's ({@link classifyAccountError});
 *  - when nothing names a reason and the words are transport's
 *    ({@link isTransportFailure}), the network is to blame and no account rests
 *    — an unreachable host is nobody's account;
 *  - only a reason another account can fix rests the account AT ALL. A bad
 *    request, a context overflow or a content filter repeats on every account,
 *    so it is switched away from and rests nothing;
 *  - a bare rate limit rests `process` for {@link BARE_RATE_LIMIT_REST_MS}, so
 *    two accounts that both answer 429 cannot switch back and forth, while a
 *    429 WITH a reset time is not bare and rests `shared` for exactly that long;
 *  - every other account-fixable reason rests `shared` until the reset the
 *    provider named (or the reason's own default), clamped by
 *    {@link restUntilFor}.
 *
 * A host that names no `account` still gets `category`, `transport` and
 * `bareRateLimit`, and `rest` is null because there is nobody to rest.
 *
 * A transport failure also answers {@link FailureVerdict.anotherEndpoint}: a
 * host that names its `endpoints` gets "move, or hold" from the route fact, and
 * one that cannot gets the move-once rule the CLI has always followed.
 *
 * ZERO pi imports and ZERO Node imports: pure functions only.
 */
export function decideFailure(input: {
  readonly text: string | null | undefined;
  readonly account?: string | undefined;
  readonly now: number;
  /** The route facts, when the host knows them (see {@link EndpointsLike}). */
  readonly endpoints?: EndpointsLike | undefined;
}): FailureVerdict {
  const { text, account, now } = input;
  const category = classifyAccountError(text);
  const transport = category === null && isTransportFailure(text);
  // MOVING MUST TEACH SOMETHING (owner ruling 2026-12-23): a transport failure is
  // worth one move only if another endpoint can answer. No candidate list is not
  // "the same endpoint" — there is simply nothing to move to, and the ordinary
  // no-candidate path owns that — so an empty list, like an absent one, keeps the
  // move-once rule.
  const anotherEndpoint =
    transport &&
    (input.endpoints === undefined ||
      input.endpoints.candidates.length === 0 ||
      input.endpoints.candidates.some((endpoint) => endpoint !== input.endpoints!.failed));
  if (category === null) {
    // Nothing another account can fix: no rest, whether the network is to blame
    // or the error repeats on every account.
    return { category, transport, bareRateLimit: false, rest: null, anotherEndpoint };
  }
  const bareRateLimit = isBareRateLimit(text, now);
  if (account === undefined) {
    return { category, transport, bareRateLimit, rest: null, anotherEndpoint: false };
  }
  const rest: RestVerdict = bareRateLimit
    ? { account, until: now + BARE_RATE_LIMIT_REST_MS, placement: "process" }
    : { account, until: restUntilFor(text, category, now), placement: "shared" };
  return { category, transport, bareRateLimit, rest, anotherEndpoint: false };
}

/** One line, whitespace collapsed, truncated with an ellipsis when longer than `max`. */
export function oneLine(text: string | null | undefined, max = 140): string {
  const collapsed = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (max <= 0) return "";
  if (collapsed.length <= max) return collapsed;
  if (max === 1) return "…";
  return collapsed.slice(0, max - 1).trimEnd() + "…";
}
