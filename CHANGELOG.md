# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### 🐛 Bug Fixes

- **The clock a sentence prints is the provider's own, never our cap, and the advice is the act
  that ends the cause.** The maintainer's review of the rest change found the words still outrunning
  the facts in four places: a parsed reset was clamped to `MAX_REST_MS` and the CLAMPED instant was
  printed as the provider's (a monthly quota said "resets 12:00 UTC", which was ours); the all-resting
  line carried this half's pause as `data.until`, and a host that drew it said "the first one is back
  at 06:19" about an account nobody had topped up; a signed-out account was told to "add credit"; and
  an account could vanish from the list when the person's order did not name it. `reset` is now the
  provider's whole instant beside `until` (the capped pause), the top-level pause is gone from the
  line, the advice follows each cause, and the failed account is always appended.

- **A rest says WHY it happened, and a clock only when the provider named one.** Measured on a
  slice on 2026-12-23: two Claude API keys answered `400 invalid_request_error: Your credit balance
  is too low to access the Anthropic API`, and the chat said "Every anthropic account is resting;
  stopped. Next one is back in 5h0m0s" while the panel said "At its limit until 06:25" — our own
  hour of pause, printed as a promise about the account, plus advice ("add an account") for a
  failure only a top-up can fix. The rest a failed attempt earns is now a `Rest`
  ({until, why, reset}) instead of a bare epoch: `why` is the reason, `reset` exists ONLY when
  `parseResetAt` read a time out of the provider's own words, and `until` is our pause. An
  out-of-credit account rests {@link CREDIT_REST_MS} five minutes instead of an hour — an hour of
  not trying is an hour a top-up cannot be used in — and the rest store accepts both shapes, so a
  store written before this change still rests (its entries are said as "resting, and this
  piercloud did not record why", never guessed as a limit). `restingWords` composes what a
  resting account says — "is out of credit", "is at its limit until 17:00 UTC", "is at its limit,
  and the provider named no reset time", "is signed out" — and the all-resting line names each
  account's own cause, adds "Add credit with the provider, or add another account" when one is out
  of credit or signed out, and prints no clock unless a provider did.
- **A clock on another day says which day.** `clockOf` printed "12:00 UTC" for a rest clamped to
  90 days out, which reads as "in an hour" whatever the day; it now prints the date too when the
  instant is not on today's UTC day.
- **The chat line says the reason, and the clock the provider named.** The switch sentence
  ended in `because out of credit` for a quota that said "usage limit reached · resets 5pm (UTC)",
  and appended the provider's raw error when it had one (`because out of credit: 402:
  {"type":"insufficient_quota"…}`). The sentence is now composed once, by `classify.ts`'s
  `accountReason`: "Switched from <account> to <account>: <account> reached its usage limit
  (resets 17:00 UTC)." — the clock is the one `parseResetAt` reads and the rest uses, never the
  default hour; a quota that names a reset is told as a usage limit rather than as "out of credit"
  (which sends a person to a billing page for a window that frees itself); the raw error stays in
  `data.detail`.
- **A chat that ran out with automatic switching off said nothing.** `auto: false` returned
  before any line was written, so the page showed only pi's "The run ended without an answer" —
  the same words a network outage shows — and nothing said the account was at its limit or that a
  switch exists at all. The half now writes one `fallback.accounts-auto-off` line
  ("Stopped: <account> reached its usage limit (resets 17:00 UTC). Automatic switching is off.")
  with the same `requestId` discipline (`fallback-auto-off:<taskId>`).
- **Pi Roam: the account switch never ran.** A Roam's composed pi-ai models carry the
  provider TYPE (`compatible`), never the model provider thing's id, so the durable half
  read every failure as "the chat moved since this run failed" and switched nothing — and
  even past that guard, the document's account names had no bridge to the provider ids
  `configure()` needs. The host may now name the conversation's account
  (`accounts.accountOf`) and resolve an account to a model (`accounts.modelFor`); the Roam
  adapter answers from the Pi's kept model providers (name ↔ thing id, read-only), and a
  move is measured by the MODEL id, which the failed message does carry. Measured in a
  throwaway sandbox on build 202612210324.

## [0.2.0] - 2026-09-07

<!-- USER-EDITABLE SECTION START -->
- Multi account support! Just add another account in `auth.json` for the same provider, for example for `openrouter`, you can add `openrouter-2` or `openrouter-2-personal`. The models will appear automatically at the next pi instance. Add them to scoped models like normal to achieve automatic fallback. Only api keys supported, not OAuth for now.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Multi-account support via auth.json sibling slots (closes #10)

### ⚙️ Miscellaneous Tasks

- Add pnpm install-check (pi-napkin pattern) ([#7](https://github.com/cad0p/pi-fallback-provider/pull/7))
- Pin node to pi's minimum (22.19) — pi-coding-agent engines >=22.19.0 ([#8](https://github.com/cad0p/pi-fallback-provider/pull/8))
- Wire npm publish pipeline ([#9](https://github.com/cad0p/pi-fallback-provider/pull/9))


