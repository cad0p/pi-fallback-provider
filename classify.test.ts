import { describe, expect, it } from "vitest";

import {
  BARE_RATE_LIMIT_REST_MS,
  CREDIT_REST_MS,
  DEFAULT_REST_MS,
  MAX_REST_MS,
  REFUSED_REST_MS,
  SIGNED_OUT_REST_MS,
  accountErrorLabel,
  accountReason,
  classifyAccountError,
  decideFailure,
  isBareRateLimit,
  isSelfFixable,
  isTransportFailure,
  oneLine,
  parseResetAt,
  restFor,
  restUntilFor,
  restingWords,
} from "./classify";

describe("a rest is bounded, and a bare rate limit rests nothing", () => {
  const now = Date.UTC(2026, 11, 22, 15, 8, 0);

  it("clamps every rest at 90 days", () => {
    expect(restUntilFor("resets 9999-01-01 00:00 UTC", "credit", now)).toBe(now + MAX_REST_MS);
    expect(restUntilFor("", "signed-out", now)).toBeLessThanOrEqual(now + MAX_REST_MS);
  });

  it("names a bare rate limit, and only that", () => {
    expect(isBareRateLimit("429 Too Many Requests", now)).toBe(true);
    expect(isBareRateLimit("rate limit exceeded", now)).toBe(true);
    expect(isBareRateLimit("429 from the provider, retry after 60", now)).toBe(false);
    expect(isBareRateLimit("resets 2026-12-23 00:00 UTC", now)).toBe(false);
    // A 402 or a monthly quota is a promise about the account, not a bare burst.
    expect(isBareRateLimit("Mistral API error (402): usage is used up", now)).toBe(false);
    expect(isBareRateLimit("Monthly usage limit reached", now)).toBe(false);
    expect(isBareRateLimit("", now)).toBe(false);
  });
});

describe("isTransportFailure: the network, never the account", () => {
  it.each([
    // What the laptop's agents really printed while the Wi-Fi was off.
    "Connection error.: getaddrinfo EAI_AGAIN api.mistral.ai",
    "fetch failed",
    "Error: connect ENETUNREACH 160.79.104.10:443",
    "connect ECONNREFUSED 127.0.0.1:8317",
    "read ECONNRESET",
    "connect ETIMEDOUT 160.79.104.10:443",
    "getaddrinfo ENOTFOUND api.example.com",
    "socket hang up",
    "request to https://api.example.com/v1/messages failed, reason: getaddrinfo ENOTFOUND",
    "ConnectTimeoutError: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)",
    "network is unreachable",
    "Name resolution failed for api.example.com",
  ])("names %s as a transport failure", (text) => {
    expect(isTransportFailure(text)).toBe(true);
  });

  it.each([
    [""],
    ["   "],
    // A provider answered: an HTTP status is the provider's own word.
    ["Mistral API error (402): usage is used up · resets 2027-01-01 00:00 UTC"],
    ["HTTP 503 Service Unavailable"],
    ["status code: 500 (internal error)"],
    ["429 Too Many Requests"],
    ["401 Unauthorized"],
    ["400 Bad Request: bad tools"],
    ["Overloaded"],
  ])("does not name %s as a transport failure", (text) => {
    expect(isTransportFailure(text)).toBe(false);
  });

  it.each([
    // The relay's own reachability sentence (pc-tenant #5118): the provider could
    // not be opened at all, and pi's client prefixes the relay's 502 status.
    "502 Couldn't reach Anthropic: no answer after 5 seconds. Pick another model, or try again later.",
    "502 Couldn't reach Anthropic: the connection could not be opened. Pick another model, or try again later.",
  ])("names the relay's own reachability sentence as transport: %s", (text) => {
    // THE SENTENCE BEFORE THE STATUS (pier, 2026-12-23): the status prefix is how
    // pi's client composes any HTTP answer, so it must not turn a reachability
    // report into "the provider answered".
    expect(isTransportFailure(text)).toBe(true);
    expect(classifyAccountError(text)).toBeNull();
  });

  it("is out of the account rules' way: a transport failure names no account reason", () => {
    // The two rules answer different questions and must never both answer yes:
    // classify says why another ACCOUNT can fix it, this says the request never
    // left the machine.
    const offline = "Connection error.: getaddrinfo EAI_AGAIN api.mistral.ai";
    expect(classifyAccountError(offline)).toBeNull();
    expect(isTransportFailure(offline)).toBe(true);
  });
});

describe("classifyAccountError: errors another account can fix", () => {
  it.each([
    // quota / usage / plan limits (pi-ai NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN + provider shapes)
    ["GoUsageLimitError", "limit"],
    ["FreeUsageLimitError", "limit"],
    ["Monthly usage limit reached", "limit"],
    ['{"code":"1308","message":"The plan usage limit has been reached"}', "limit"],
    ["You have reached your monthly allowance limit", "limit"],
    ["Monthly Google AI Ultra allowance reached", "limit"],
    ["This model is not available on the Google AI Ultra plan", "limit"],
    ["subscription_sharing_usage_limit_exceeded", "limit"],
    ["subscription_sharing_workplace_individual_usage_limit_exceeded", "limit"],
    ["quota exceeded", "limit"],
    ["You've hit your limit · resets 5pm (UTC)", "limit"],
    ["Rate limit reached for claude-sonnet-4 in organization org-123", "limit"],
    ["429 Too Many Requests", "limit"],
    ['{"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}', "limit"],
    ["ResourceExhausted: quota exceeded", "limit"],
    ["ThrottlingException: Rate exceeded", "limit"],
    // out of credit / billing
    [
      '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
      "credit",
    ],
    ["insufficient_quota", "credit"],
    ["You exceeded your current quota, please check your plan and billing details.", "credit"],
    ["You do not have enough available balance to use this model", "credit"],
    ["out of budget", "credit"],
    ["insufficient_credits: add credits to continue", "credit"],
    ["Your account is out of credits", "credit"],
    ["402 Payment Required", "credit"],
    ["billing hard limit reached", "credit"],
    // signed out / credentials
    ["401 Unauthorized", "signed-out"],
    ["invalid_api_key", "signed-out"],
    ["Incorrect API key provided: sk-ant-...", "signed-out"],
    ["invalid x-api-key", "signed-out"],
    ["authentication_error: invalid credentials", "signed-out"],
    ["API key not valid. Please pass a valid API key.", "signed-out"],
    ["Your sign-in expired. Please sign in again.", "signed-out"],
    ["OAuth token refresh failed: invalid_grant", "signed-out"],
    ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "signed-out"],
    ["The access token has expired", "signed-out"],
    ["account deactivated", "signed-out"],
  ])("classifies %j as %s", (text, expected) => {
    expect(classifyAccountError(text)).toBe(expected);
  });
});

describe("classifyAccountError: errors another account cannot fix", () => {
  it.each([
    // bad request / context / content / model
    ["400 Bad Request", null],
    ['{"type":"error","error":{"type":"invalid_request_error","message":"messages: text content blocks must be non-empty"}}', null],
    ["invalid_request_error", null],
    ["context_length_exceeded", null],
    ["This model's maximum context length is 128000 tokens. However, you requested 200000 tokens.", null],
    ["prompt is too long: 210000 tokens > 200000 maximum", null],
    ["content_filter", null],
    ["Your request was rejected by the safety system", null],
    ["model_not_found: The model `gpt-99` does not exist", null],
    ["404 Not Found", null],
    ["validation error: invalid parameter max_tokens", null],
    // network / transport
    ["fetch failed", null],
    ["read ECONNRESET", null],
    ["connect ETIMEDOUT 1.2.3.4:443", null],
    ["socket hang up", null],
    ["network error", null],
    ["The request timed out", null],
    ["stream ended without message_stop", null],
    ["Anthropic stream ended before message_stop", null],
    ["WebSocket closed", null],
    ["http2 request did not get a response", null],
    ["connection reset by peer", null],
    ["ENOTFOUND api.anthropic.com", null],
    // server / capacity
    ["overloaded_error: Overloaded", null],
    ["500 Internal Server Error", null],
    ["502 Bad Gateway", null],
    ["503 Service Unavailable", null],
    ["The server is temporarily unavailable", null],
    ["The provider returned error", null],
    ['"type":"api_error"', null],
    ["provider finish_reason: error", null],
    ["model is at capacity", null],
    // not an error
    ["", null],
    ["error", null],
    ["Unknown error", null],
    ["Aborted", null],
  ])("does not classify %j as account-fixable", (text, expected) => {
    expect(classifyAccountError(text)).toBe(expected);
  });

  it("accepts undefined and null", () => {
    expect(classifyAccountError(undefined)).toBeNull();
    expect(classifyAccountError(null)).toBeNull();
    expect(classifyAccountError("   ")).toBeNull();
  });

  it("names the three reasons the chat line says", () => {
    expect(accountErrorLabel("limit")).toBe("limit reached");
    expect(accountErrorLabel("credit")).toBe("out of credit");
    expect(accountErrorLabel("signed-out")).toBe("signed out");
  });

  it("says why in a sentence, with the clock the provider named", () => {
    const now = Date.UTC(2026, 11, 22, 12, 0, 0);
    // The sandbox's own 402 (and the shape a real quota sends): a window that
    // frees itself at 17:00 is a usage limit, not a bill to pay.
    expect(accountReason("credit", "402: {\"type\":\"insufficient_quota\",\"message\":\"usage limit reached · resets 5pm (UTC)\"}", now)).toBe(
      "reached its usage limit (resets 17:00 UTC)",
    );
    expect(accountReason("limit", "You've hit your limit · resets 5pm (UTC)", now)).toBe(
      "reached its usage limit (resets 17:00 UTC)",
    );
    // A credit error that names NO time is the person's own top-up, and says so.
    expect(accountReason("credit", "Your credit balance is too low", now)).toBe("is out of credit");
    // A limit that names no time promises no clock: the default rest is ours, not the provider's.
    expect(accountReason("limit", "Monthly usage limit reached", now)).toBe("reached its usage limit");
    expect(accountReason("signed-out", "401 Unauthorized", now)).toBe("is signed out");
    expect(accountReason(null, "400 Bad Request: bad tools", now)).toBe("failed (a provider error)");
    // THE CLOCK IS THE PROVIDER'S, UNCAPPED (maintainer review, 2026-12-23): the
    // MAX_REST_MS clamp bounds how long THIS half pauses, and printing the capped
    // instant as the account's own reset put a time on it that its provider never
    // named. A monthly quota therefore reads the day it really says.
    expect(accountReason("limit", "resets 2027-06-01T00:00:00Z", now)).toBe(
      "reached its usage limit (resets 2027-06-01 00:00 UTC)",
    );
    // The PAUSE is still capped: our own rest never outlasts MAX_REST_MS, and the
    // provider's instant is carried whole beside it.
    expect(restUntilFor("resets 2027-06-01T00:00:00Z", "limit", now)).toBe(now + MAX_REST_MS);
    expect(restFor("resets 2027-06-01T00:00:00Z", "limit", now).reset).toBe(Date.UTC(2027, 5, 1, 0, 0, 0));
  });
});

describe("a rest remembers why, and the provider's clock only when it named one", () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);

  it("an account out of credit says so, with no time, and rests five minutes", () => {
    // The measured sentence (pier, 2026-12-23): Pier's two Claude API keys
    // answered 400 "Your credit balance is too low to access the Anthropic API",
    // and every surface showed "At its limit until 06:25" instead.
    const rest = restFor("400 invalid_request_error: Your credit balance is too low to access the Anthropic API", "credit", now);
    expect(rest).toEqual({ until: now + CREDIT_REST_MS, why: "credit" });
    expect(rest.reset).toBeUndefined();
    expect(restingWords(rest, now)).toBe("is out of credit");
    expect(isSelfFixable("credit")).toBe(true);
  });

  it("a rate limit keeps the clock the provider named", () => {
    const rest = restFor("You've hit your limit · resets 5pm (UTC)", "limit", now);
    expect(rest).toEqual({ until: Date.UTC(2026, 11, 22, 17, 0, 0), why: "limit", reset: Date.UTC(2026, 11, 22, 17, 0, 0) });
    expect(restingWords(rest, now)).toBe("is at its limit until 17:00 UTC");
  });

  it("a limit that names no time invents none", () => {
    const rest = restFor("Monthly usage limit reached", "limit", now);
    expect(rest.reset).toBeUndefined();
    expect(rest.until).toBe(now + DEFAULT_REST_MS);
    expect(restingWords(rest, now)).toBe("is at its limit, and the provider named no reset time");
  });

  it("a credit answer that DOES name a reset is a window, not a bill", () => {
    const rest = restFor("402 usage limit reached · resets 5pm (UTC)", "credit", now);
    expect(restingWords(rest, now)).toBe("is at its limit until 17:00 UTC");
  });

  it("a clock on another day says which day", () => {
    const rest = restFor("resets 2026-12-25T09:00:00Z", "limit", now);
    expect(restingWords(rest, now)).toBe("is at its limit until 2026-12-25 09:00 UTC");
  });

  it("signed out and an unnamed failure say their own words", () => {
    expect(restingWords(restFor("401 Unauthorized", "signed-out", now), now)).toBe("is signed out");
    expect(isSelfFixable("signed-out")).toBe(true);
    expect(restingWords(restFor("400 Bad Request: bad tools", null, now), now)).toBe("failed (a provider error)");
    expect(isSelfFixable("error")).toBe(false);
    expect(isSelfFixable("limit")).toBe(false);
  });
});

describe("a refused workspace rests its account, a refused model does not", () => {
  const now = Date.UTC(2026, 11, 24, 19, 3, 44);

  // The exact body pier's relay recorded for thirteen OpenCode Go keys on
  // 2026-12-24, with HTTP 403, and the same key answered it from the owner's own
  // laptop on Zen's metering endpoint — nothing the client sent was involved.
  const workspaceDenied =
    '403: {"type":"error","error":{"type":"permission_error","message":"Workspace access denied"}}';

  it("names a workspace refusal, and rests the account for an hour", () => {
    expect(classifyAccountError(workspaceDenied)).toBe("refused");
    const rest = restFor(workspaceDenied, "refused", now);
    expect(rest).toEqual({ until: now + REFUSED_REST_MS, why: "refused" });
    expect(REFUSED_REST_MS).toBe(60 * 60 * 1000);
    expect(restingWords(rest, now)).toBe("is refused by its provider");
    expect(isSelfFixable("refused")).toBe(true);
  });

  it("says the same in a switch line and a label", () => {
    expect(accountReason("refused", workspaceDenied, now)).toBe("is refused by its provider");
    expect(accountErrorLabel("refused")).toBe("refused by its provider");
  });

  it("reads the workspace's lapsed plan as the account's own", () => {
    expect(
      classifyAccountError(
        '403: {"error":{"type":"server_error","message":"Upstream request failed: An active OpenCode Go subscription is required to use Go models."}}',
      ),
    ).toBe("refused");
  });

  it("a 403 about ONE MODEL is not the account's", () => {
    // OpenCode Zen answers this for a model the plan does not include, on a key
    // whose other models work: resting the account would hide it everywhere.
    expect(
      classifyAccountError('403: {"type":"error","error":{"type":"permission_error","message":"Model access is disabled"}}'),
    ).toBeNull();
  });

  it("a 403 that NAMES a workspace but is about one model rests nothing", () => {
    // The security read's counter-example: the first draft keyed on
    // "permission_error" beside any mention of a workspace, which caught this.
    expect(
      classifyAccountError('403: {"type":"permission_error","message":"Model glm-5 is not enabled for this workspace"}'),
    ).toBeNull();
  });

  it("a bare 403, or permission_error with no workspace, rests nothing", () => {
    expect(classifyAccountError("403 Forbidden")).toBeNull();
    expect(classifyAccountError('403: {"type":"permission_error","message":"not allowed"}')).toBeNull();
    expect(classifyAccountError('permission_error: the request was refused')).toBeNull();
    expect(decideFailure({ text: "403 Forbidden", account: "opencode-go-5", now }).rest).toBeNull();
  });

  it("a credit or limit body that mentions a workspace keeps its own reason", () => {
    // The order of the rules: a refusal's words never outrank a bill or a window.
    expect(classifyAccountError('402: {"type":"permission_error","message":"workspace out of credits"}')).toBe("credit");
    expect(classifyAccountError('429: {"type":"permission_error","message":"workspace rate limit"}')).toBe("limit");
  });

  it("carries the reason into the verdict that moves the chat", () => {
    const verdict = decideFailure({ text: workspaceDenied, account: "opencode-go-5", now });
    expect(verdict.category).toBe("refused");
    expect(verdict.transport).toBe(false);
    expect(verdict.bareRateLimit).toBe(false);
    // SHARED, not process: a refusal is a fact about the account, so every chat
    // of the session skips it, which is what stops the next turn paying it again.
    expect(verdict.rest).toEqual({ account: "opencode-go-5", until: now + REFUSED_REST_MS, placement: "shared" });
  });
});

describe("reset time parsing", () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0); // 2026-12-22T12:00:00Z

  it("parses a clock time with UTC (Anthropic usage limit)", () => {
    expect(parseResetAt("You've hit your limit · resets 5pm (UTC)", now)).toBe(Date.UTC(2026, 11, 22, 17, 0, 0));
    // The shape a spent monthly plan really sends (Mistral, 402, 2026-12-22): a
    // calendar date, a clock and a zone, with no "T" and no "at". An account that
    // is out until January must rest until January, not for the default hour.
    expect(
      parseResetAt(
        'Mistral API error (402): {"message":"Your plan\'s monthly included Vibe usage is used up · resets 2027-01-01 00:00 UTC. Enable pay-as-you-go to keep going."}',
        now,
      ),
    ).toBe(Date.UTC(2027, 0, 1, 0, 0, 0));
    expect(parseResetAt("resets at 2027-01-01", now)).toBe(Date.UTC(2027, 0, 1));
    expect(parseResetAt("resets on 2027-03-05 09:30 UTC", now)).toBe(Date.UTC(2027, 2, 5, 9, 30));
    // A date already gone names no usable future time.
    expect(parseResetAt("resets 2020-01-01 00:00 UTC", now)).toBeUndefined();
    // ANCHORED TO "resets" (owner review): a date elsewhere is not a promise.
    expect(parseResetAt("403 prefix 2027-09-09 rate limit", now)).toBeUndefined();
    expect(parseResetAt("usage limit reached (log 2026-12-22); resets in 21 days", now))
      .toBe(now + 21 * 86_400_000);
    // ... and a stray PAST date must not hide the real, relative reset.
    expect(parseResetAt("usage limit reached (log 2020-01-01); resets in 21 days", now))
      .toBe(now + 21 * 86_400_000);
    // A bare retry-after with no hyphen is seconds too.
    expect(parseResetAt("429 from the provider, retry after 60", now)).toBe(now + 60_000);
    expect(parseResetAt("You've hit your limit · resets 5pm (UTC)", Date.UTC(2026, 11, 22, 18, 0, 0))).toBe(
      Date.UTC(2026, 11, 23, 17, 0, 0),
    );
    expect(parseResetAt("resets at 00:30 UTC", now)).toBe(Date.UTC(2026, 11, 23, 0, 30, 0));
  });

  it("parses a relative duration", () => {
    expect(parseResetAt("Resets in 5h 18m", now)).toBe(now + (5 * 3600 + 18 * 60) * 1000);
    expect(parseResetAt("resets in 2d 4h", now)).toBe(now + (2 * 24 + 4) * 3600 * 1000);
    expect(parseResetAt("Please try again in 20s", now)).toBe(now + 20_000);
    expect(parseResetAt("Rate limit reached. Please retry after 30 seconds.", now)).toBe(now + 30_000);
    expect(parseResetAt("retry-after: 120", now)).toBe(now + 120_000);
  });

  it("parses an ISO timestamp", () => {
    expect(parseResetAt("resets at 2026-12-23T00:00:00Z", now)).toBe(Date.UTC(2026, 11, 23, 0, 0, 0));
  });

  it("returns undefined when the text has no usable reset time", () => {
    expect(parseResetAt("insufficient_quota", now)).toBeUndefined();
    expect(parseResetAt("resets in 0s", now)).toBeUndefined();
    expect(parseResetAt(undefined, now)).toBeUndefined();
    expect(parseResetAt(null, now)).toBeUndefined();
  });

  it("rests until the parsed reset, else a default by reason", () => {
    expect(restUntilFor("You've hit your limit · resets 5pm (UTC)", "limit", now)).toBe(Date.UTC(2026, 11, 22, 17, 0, 0));
    expect(restUntilFor("quota exceeded", "limit", now)).toBe(now + DEFAULT_REST_MS);
    // Out of credit is not waited out for an hour: a top-up is the person's own
    // act, and an hour of not trying cannot be used by it (pier, 2026-12-23).
    expect(restUntilFor("credit balance is too low", "credit", now)).toBe(now + CREDIT_REST_MS);
    expect(restUntilFor("sign-in expired", "signed-out", now)).toBe(now + SIGNED_OUT_REST_MS);
    expect(restUntilFor("resets in 0s", "limit", now)).toBe(now + DEFAULT_REST_MS);
  });
});

// WHAT ONE FAILURE MEANS is one decision for every host (owner ruling
// 2026-12-22: the CLI's behaviour IS the behaviour), so these cases are the CLI's
// own rules — boundary.test.ts runs the same ones through the extension, and
// durable.test.ts through the slice, and neither may answer differently.
describe("decideFailure: what one failure means for the account", () => {
  const now = Date.UTC(2026, 11, 22, 12, 0, 0);

  it("rests an account that ran out until the reset it named, in the shared store", () => {
    const verdict = decideFailure({
      text: "You've hit your limit · resets 5pm (UTC)",
      account: "account 1",
      now,
    });
    expect(verdict).toEqual({
      category: "limit",
      transport: false,
      bareRateLimit: false,
      rest: { account: "account 1", until: Date.UTC(2026, 11, 22, 17, 0, 0), placement: "shared" },
      anotherEndpoint: false,
    });
    // OUT OF CREDIT RESTS FIVE MINUTES, NOT AN HOUR (#74): an hour is an hour a
    // top-up cannot be used in.
    expect(decideFailure({ text: "credit balance is too low", account: "account 1", now }).rest?.until).toBe(
      now + CREDIT_REST_MS,
    );
    expect(decideFailure({ text: "sign-in expired", account: "account 1", now }).rest?.until).toBe(
      now + SIGNED_OUT_REST_MS,
    );
  });

  it("rests a bare rate limit in this process only, because it names no time", () => {
    const verdict = decideFailure({ text: "429 Too Many Requests", account: "account 1", now });
    expect(verdict.bareRateLimit).toBe(true);
    expect(verdict.rest).toEqual({
      account: "account 1",
      until: now + BARE_RATE_LIMIT_REST_MS,
      placement: "process",
    });
  });

  it("shares a 429 that names a reset time, for exactly that long", () => {
    const verdict = decideFailure({ text: "429 Too Many Requests, retry after 60", account: "account 1", now });
    expect(verdict.bareRateLimit).toBe(false);
    expect(verdict.rest).toEqual({ account: "account 1", until: now + 60_000, placement: "shared" });
  });

  it("rests nothing for an error every account would repeat", () => {
    const verdict = decideFailure({ text: "400 Bad Request: unsupported tool schema", account: "account 1", now });
    expect(verdict).toEqual({ category: null, transport: false, bareRateLimit: false, rest: null, anotherEndpoint: false });
  });

  it("rests nothing for an unreachable host, and blames the network", () => {
    const verdict = decideFailure({ text: "fetch failed", account: "account 1", now });
    expect(verdict.transport).toBe(true);
    expect(verdict.category).toBeNull();
    expect(verdict.rest).toBeNull();
  });

  it("says whether a move could teach anything, from the host's routes", () => {
    // OWNER RULING 2026-12-23: ONE rule, the CLI's — move once to learn whether
    // another endpoint answers — and the rule itself says a move to the SAME
    // endpoint teaches nothing (a slice's siblings are behind one relay).
    const t = (text: string, endpoints?: { failed: string; candidates: readonly string[] }) =>
      decideFailure({ text, account: "account 1", now, ...(endpoints === undefined ? {} : { endpoints }) }).anotherEndpoint;

    // A bare 429 is not transport, so this field is never about it.
    expect(t("429 Too Many Requests")).toBe(false);
    // Transport with no route facts keeps the CLI's move-once behaviour.
    expect(t("fetch failed")).toBe(true);
    // Every candidate is the same endpoint: moving would land on the dead host.
    expect(t("fetch failed", { failed: "relay", candidates: ["relay", "relay"] })).toBe(false);
    // One candidate on another endpoint is worth one move.
    expect(t("fetch failed", { failed: "relay", candidates: ["relay", "elsewhere"] })).toBe(true);
    // No candidates is not "the same endpoint": the no-candidate path owns it.
    expect(t("fetch failed", { failed: "relay", candidates: [] })).toBe(true);
  });

  it("answers the reason with no account to rest", () => {
    const verdict = decideFailure({ text: "quota exceeded", now });
    expect(verdict.category).toBe("limit");
    expect(verdict.rest).toBeNull();
    // An account-less transport failure is still the network's.
    expect(decideFailure({ text: "getaddrinfo EAI_AGAIN", now }).transport).toBe(true);
  });

  it("names no reason and rests nothing for empty or missing text", () => {
    for (const text of [undefined, null, "", "   "]) {
      expect(decideFailure({ text, account: "account 1", now })).toEqual({
        category: null,
        transport: false,
        bareRateLimit: false,
        rest: null,
        anotherEndpoint: false,
      });
    }
  });
});

describe("oneLine", () => {
  it("collapses whitespace and newlines to one line", () => {
    expect(oneLine("  rate limit\n  reached\t now  ")).toBe("rate limit reached now");
  });

  it("truncates long text with an ellipsis", () => {
    const long = "a".repeat(300);
    const result = oneLine(long, 40);
    expect(result.length).toBe(40);
    expect(result.endsWith("…")).toBe(true);
    expect(oneLine("short", 40)).toBe("short");
  });
});
