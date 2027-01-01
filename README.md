# pi-fallback-provider

When a model or an account is used up, your chat goes on with the next one, by itself.

It works in two places, and a little differently in each:

| Where | What comes next |
|---|---|
| **the pi CLI** | the next **model** of your own list, which may be the same model on another account |
| **Pi Roam** | the next **account of the same provider**; the chat keeps its model |

**[bb](https://getbb.app):** not supported.

## Pi Roam

Needs Pi Roam 1.12 or newer. Install it with:

```bash
pi-roam plugin install npm:@cad0p/pi-fallback-provider
```

Then:

1. Sign in twice to the same provider under Model providers, for example with two Anthropic accounts.
2. Open **Fallback accounts** in Settings, switch on the accounts a chat may use, and put them in your order (the dots
   beside each one).

Until you switch accounts on, nothing changes. After that, when a request fails for good on one account, the chat goes on
with the next one that is on. Mostly that is because the account reached its limit, ran out of credit or was signed out,
but any other error that is left after Pi Roam's own retries moves the chat too, each account at most once per message.
When the network is down, the chat stays on its account: it waits, or stops and says so. A line in the chat says which account it left, which one it
took and why.

An account that is used up is left alone until the provider's reset time, or for a while if the provider named none. When
none is left, the chat stops and says so, with the time the first one is back if the provider named it.

Good to know:

- **Only the account changes, never the model.** Going on with another model, as in the pi CLI, comes later — with one
  exception the piercloud makes itself: a chat on a profile (a pool of providers and accounts) whose account is taken away
  goes on with the next entry of that pool before the message is sent, and one line says so (see *Durable account
  switching* below).
- **The chat stays on the account it moved to.** It doesn't go back by itself. The first time, it takes the top one of your
  order; after that, the one below the account it moved to, and after the last one the top again (after a restart it
  begins at the top). So a chat can reach an
  account further down while one above it is free again.
- **An API key costs money for each use.** The page says beside each sign-in whether it is an API key or a sign-in with
  a subscription or an account. Switch on only those you want used without being asked.
- **A chat on a sign-in that is off moves too**: when a request fails for good on it, the chat goes on with the first
  one that is on.
- **The sign-ins of a project aren't listed**, and a chat that uses one stays on it. Endpoints you added by their address
  aren't listed either, because Pi Roam doesn't say which provider is behind one.
- **Your keys stay in Pi Roam.** The plugin never asks for them. It knows your sign-ins by name and stores only their
  order and which of them are used up.

The rest of this page is about the pi CLI, and, further down, about how other hosts use the same code.

## The problem

When an LLM provider fails (rate limit, context overflow, content policy, etc.), pi's built-in retry handles transient errors (429, 5xx). But when retries are exhausted — or the error isn't retryable — the agent just stops. You have to manually switch models and continue from the current context.

## How this extension helps

Instead of classifying errors or intercepting at the transport layer, this
extension rides pi's settle boundary:

```
terminal error
  → pi's own recovery runs: retries, auto-compaction, queued continuations
  → agent_before_settle fires (no automatic recovery left)
  → omit the failed assistant attempt via a model-context edit
  → wait the inter-attempt backoff (from the second consecutive failure)
  → switch to the next authenticated model
  → pi continues from the same context point — no message is appended
```

- **No error classification** — works for any error type
- **Waits for pi's own recovery** — fires only after retries, auto-compaction,
  and queued continuations are exhausted; the only wait it adds is the
  inter-attempt backoff on repeated failures
- **Pre-announce banner** — after an errored turn, the footer shows
  `⚠ error — next: <provider>/<id> if retries fail` while pi retries. From the
  second consecutive errored turn it carries the episode count and elapsed
  time, e.g. `⚠ error #37 · retrying for 12h35m15s — next: <provider>/<id>`
  (the count includes pi's own internal retries). After a switch it says
  `2 attempts failed · now on <account>`, with the model where that changed,
  until the first piece of the answer. It clears on a successful or
  completed turn, a fresh prompt, when no candidate exists, and on session shutdown; all status updates are UI-gated
- **Paced fallbacks** — the first full cursor cycle over the scoped models is
  immediate (every account is tried once back-to-back); the first switch of the
  second cycle waits the base (2s) and each further switch doubles the wait
  (`… → 4s → 8s`, capped at 60s), so a quota window is paced instead of
  hammered at provider speed. Escape stops a waiting switch at once and no
  model is switched after it; `/fallback-cancel` does the same in sessions with
  no terminal key (RPC hosts and in-process child sessions). Print mode runs its
  prompts serially with no concurrent input channel, so a wait there runs to
  completion. See
  [Configuration](#configuration)
- **Appends nothing** — the failed attempt is omitted from future model
  context via an append-only `context_edit`; a `continue` message is never
  injected
- **Aborts are not triggers** — `"aborted"` (ESC) turns never start a
  fallback. ESC during pi's retry backoff cancels that retry, but the
  settlement boundary still switches models. Pressing Escape again while a
  switch waits stops that wait, so pi's abort has nothing left to cancel and
  no model is switched after it
- **Scoped ordering** — when `enabledModels` is configured, cycles through
  that list in order

## Install

Requires pi **>= v0.87.0** (settlement boundaries and model-context edits
both shipped in 0.87.0; the fallback triggers at the settle boundary). On an
older pi the extension doesn't switch, and says so when pi starts.

Install the latest released version:

```bash
pi install npm:@cad0p/pi-fallback-provider
```

Or install the latest prerelease from the `next` dist-tag:

```bash
pi install npm:@cad0p/pi-fallback-provider@next
```

For local development, install from the current git checkout:

```bash
pi install git:github.com/cad0p/pi-fallback-provider@main # or feature branch
```

## Upgrading from 0.2.0

0.3.0 is the first official release since 0.2.0.

- **pi 0.87 or newer is required.** On an older pi the extension no longer switches accounts; it says so when pi starts. This is the one thing to check before you update.
- **The command that cycled the model by hand is gone.** It sent "continue" after switching. pi's own model picker still changes the model; the changelog names the removed command. (This README may not name it: `regression.test.ts` refuses that, so a stale offer of it can't come back.)
- **A switch happens sooner:** as soon as pi's own retries are over, not after a twenty-second wait.
- **In Pi Roam the extension does less than in the pi CLI:** it changes only the account, never the model (the one exception is Pi Roam's own move to the next model of a profile's list, which this package only *says*: see *Durable account switching*), and it leaves out a project's sign-ins and providers added by their address. The package also has to be installed there with `pi-roam plugin install npm:@cad0p/pi-fallback-provider`.

What else changed is at the top of [CHANGELOG.md](./CHANGELOG.md).

## Configuration

No extra configuration — it cycles through the models in your pi scope (`enabledModels` / `--models`) that you have authenticated in pi.

Set `PI_FALLBACK_DEBUG=true` for verbose logging:

```bash
PI_FALLBACK_DEBUG=true pi
```

Inter-attempt pacing is on by default. The first full cursor cycle over the
scoped models is immediate; from the second cycle each consecutive failure
doubles the wait before the next switch (`2s, 4s, 8s, …`) up to the cap. Tune
or disable it with:

| Variable | Default | Meaning |
|---|---|---|
| `PI_FALLBACK_DELAY_MS` | `2000` | Backoff base in milliseconds for the second and later passes; `0` disables the delay |
| `PI_FALLBACK_MAX_DELAY_MS` | `60000` | Backoff cap in milliseconds; `0` disables the delay too |

```bash
# Pace faster than the default, or disable pacing entirely
PI_FALLBACK_DELAY_MS=500 pi
PI_FALLBACK_DELAY_MS=0 pi
```

### Cancelling a wait

While a switch waits between attempts, **Escape** stops it: the extension only
watches the key (it never consumes or rewrites terminal input), so pi still
handles the same Escape — aborting the run, dismissing a dialog, or the
double-Escape tree/fork when idle — and no model is switched afterwards. The
key is matched with pi's own parser, so arrow keys, `alt+<key>`, and Kitty
CSI-u sequences pi would not read as Escape are ignored here too, as are key
*release* events (pi drops those before the editor as well).

Sessions without a terminal key can send `/fallback-cancel`; it stops the same
wait, and pi then settles the run. Print mode (`pi -p`) takes its prompts
serially and exposes no concurrent input channel, so nothing can reach a wait
that is already running — keep `PI_FALLBACK_MAX_DELAY_MS` low if that matters
to your host. Neither path commits a context edit: the failed
attempt stays in the transcript, exactly as it does after a normal Escape
abort, and pi-ai never replays it — `transformMessages` skips every assistant
message whose `stopReason` is `error` or `aborted` (`pi-ai`
`dist/api/transform-messages.js`), partial content included. The omission draft
only exists to make the projected tail continuable when the extension asks for
a continuation.

pi itself exposes no abort signal at this boundary, so the wait cannot be
cancelled from the extension API
([earendil-works/pi#10928](https://github.com/earendil-works/pi/issues/10928),
still open in 1.7.0). Without Escape or `/fallback-cancel`, an RPC or headless
session waits the delay out; keep `PI_FALLBACK_MAX_DELAY_MS` low if that
matters to your host.

## Manual alias refresh

Use `/fallback-refresh` to manually re-sync multi-account alias providers
from `auth.json` and the live model catalog (same code path `session_start`
runs automatically).

## How it decides which model to try next

When `enabledModels` is configured in pi settings, this extension walks that list in order and skips the current model. Without `enabledModels`, it currently has no fallback candidates to try.

## Multi-account support (auth.json sibling slots)

The fallback loop can rotate across **accounts**, not just models. Any
`auth.json` entry shaped `<provider>-<n>[...]` becomes a first-class alias
provider with the base provider's model catalog, so failover also works when
quota/rate-limit failures are per-account. There is nothing to configure:
add the sibling credential entry and list the alias models in
`enabledModels` in whatever account-vs-model order you want.

On current pi, aliases are registered as native clones of the base provider
and share its auth, so an OAuth sibling (e.g. a second Claude subscription
in `anthropic-2`) authenticates and is refreshed by pi under the alias id,
exactly like a built-in provider — and model names carry the account as a
suffix so pickers can tell accounts apart. A pi build without
`getProvider` falls back to the legacy registration, which only
authenticates API-key slots.

### Sibling convention

An entry id is a sibling slot when it splits at the FIRST `-<digits>`
boundary:

| `auth.json` entry | Base | Alias account |
|---|---|---|
| `opencode-2` | `opencode` | `2` |
| `opencode-2-work` | `opencode` | `2-work` |
| `opencode-go-2` | `opencode-go` | `2` |

Non-numeric suffixes are NOT recognized (`opencode-personal` is ignored).
Unknown bases (typo slots, removed providers) warn and skip — they never
break session boot.

### Creating an account slot with /login

`/login` creates the slots; there is no need to hand-edit `auth.json`:

- **The first login for a provider asks nothing** — pi stores under its own
  id (`anthropic`). That entry is **account 1** in the picker's numbering.
- **Every later login that could overwrite an account** asks `Which account
  is this login for?` inside pi's own login dialog — that is, when pi's own
  entry already holds a credential (of either type), or another slot of the
  provider holds one of the same type. pi keeps one credential per provider
  id, so an API-key login over a stored subscription is asked too, never
  passed through:
  - `Replace 1` (pi's entry), `Replace 2`, `Replace 2-work`, … — one per
    stored slot of that provider **with the same credential type**: an OAuth
    login lists only OAuth slots, an API-key login only key slots;
  - `Add new account…` asks for an **account number** (placeholder = lowest
    free number, so a blank reply never clobbers an account) and then an
    **optional nickname** (`[a-z0-9-]+`, lowercased). A name that already
    holds the *other* credential type (typing `1` for the subscription
    during an API-key login) is refused and asked again.
- **Naming:** number `1` with no nickname is pi's own id; everything else is
  `<provider>-<number>[-<nickname>]`. Nothing is appended automatically — an
  account is called exactly what you typed. A used number with a different
  nickname is an Add (`anthropic-2-api`), never a Replace.
- The credential is stored under the new id, the alias cache is rewritten
  (same path as `/fallback-refresh`) and pi names the `enabledModels`
  pattern to add:

  ```
  Saved account anthropic-2-api. Add "anthropic-2-api/*" to enabledModels in
  settings.json to include it in the fallback scope (current model:
  "anthropic-2-api/claude-sonnet-4").
  ```

  (It is shown just after pi's own "Saved API key for …" line, which
  replaces the previous status message.)

  `settings.json` is never edited for you.
- Cancelling the question cancels the login exactly like pi's own dialogs
  (the rejection propagates unchanged).
- **Use the in-session `/login`, not the `pi auth login` CLI.** The CLI
  builds its own bare `ModelRuntime` and never loads extensions, so the
  picker does not exist there: `pi auth login anthropic` behaves exactly as
  pi ships it and **overwrites the bare provider id**. Create and replace
  accounts from inside a running session.
- A prompt-less caller (SDK, `-p`) has nothing to ask in, so its login runs
  exactly as pi ships it. A headless session never takes the picker over
  from a live UI session, so a pi-subagents child starting or ending
  mid-session cannot change what `/login` does.
- Only `auth.json` **keys and credential types** are read — never a
  credential value, and nothing secret is logged.

### Two-phase registration and the model cache

- **Phase 1 (load):** the extension registers aliases from the MODELS-ONLY
  cache file `<agentDir>/pi-fallback-alias-models.json`, re-applying fresh
  `models.json` inheritance per alias.
- **Phase 2 (`session_start`):** on current pi it registers each alias as
  a native clone of the composed base provider (the base's own login
  method objects, catalog followed live, even while that catalog is still
  empty). The clone exposes **only the login method its slot stores**: an
  API-key account (`anthropic-1-api`) is listed in `/login` only under
  "Sign in with an API key", a subscription (`anthropic-2`) only under
  "Sign in with an account", so a login through the account's own entry
  re-signs that same account and never replaces it with the other kind of
  credential (pi keeps one credential per provider id). A login aimed at an
  account of the other type is refused, for every caller. Do not put an
  `apiKey` in an account's own `models.json` section: pi then adds an
  API-key method to that copy, and it reappears under "Sign in with an API
  key". Accounts are named after the base's
  display name: `Anthropic (1-api)`, `Mistral (9-dev2)`. On a pi build
  without `getProvider` it live-clones the base catalogs from
  `ctx.modelRegistry.getAll()` into legacy provider configs. Either way
  base `models.json` upserts/overrides transfer automatically, same-id
  re-registration replaces the Phase-1 entries, and the cache is rewritten —
  pruning aliases whose slots disappeared and unregistering their providers.
  Phase 1 in turn skips an id only when the runtime its registration is
  about to land in already holds that native clone. pi reuses a runtime
  across `/reload` (and an in-process child session shares its parent's),
  but builds a **fresh** one for `/new`, `/resume` and `/fork`; the fresh
  runtime has no clones, so Phase 1 registers there instead of leaving the
  alias out of the catalog (which would make an `enabledModels` entry for it
  fail to resolve). Skipping on a reused runtime is what keeps `/reload`
  from downgrading an alias back to the config path (and its OAuth stub).

First launch with no cache registers nothing and heals on `session_start`
(a warn is logged only when `auth.json` actually holds sibling slots; a
bare missing cache is debug). The cache stores models only — never
keys/credentials; only `auth.json` *keys* are ever read.

A native clone captures the composed base **at sync time**: a `models.json`
edit made mid-session reaches the alias at the next `session_start` (or when
you run `/fallback-refresh`), not immediately.

### OAuth in the two phases

On current pi, aliases are native clones, so an OAuth sibling (a second
Claude subscription in `anthropic-2`) authenticates and is refreshed by pi
under the alias id like any built-in provider. Before the first
`session_start` of a launch — and on a pi build without
`modelRegistry.getProvider`, which is what the native path needs — the
Phase-1 registration of an OAuth slot carries a **stub `oauth` block**. It performs no flow: its `login`/`refreshToken` reject with a clear
message, and its `getApiKey` only forwards the stored access token. Its job
is that pi counts the alias as *configured* when it resolves
`enabledModels`, which happens before `session_start`; the stub is replaced
by the native clone before any request.

### models.json inheritance

On current pi the native registration needs no inheritance: the base
section is already baked into the composed base provider being cloned, and
pi composes the alias's own section on top itself. The merge below is what
the extension applies in the legacy registration path (a pi build without
`getProvider`) and the Phase-1 cache rebuild, which stay config-based.

Per field, the extension-built alias config wins when set; else the
`models.json` ALIAS section wins; else the BASE section fills the gap:

| Field | Alias section wins | Base fills gap | Never inherited |
|---|---|---|---|
| `headers` | ✅ (replace, not merge) | ✅ | — |
| `authHeader` | ✅ | ✅ | — |
| `compat` | ✅ | ✅ | — |
| `baseUrl` (top level) | ✅ | ✅ | — |
| `name` | only when the built config lacks one (the builder always sets `"<base> (<account>)"`) | ✅ | — |
| `apiKey` / `oauth` | — | — | ✅ never copied |

Limitations (all by design, matching pi's provider composition):

1. **Alias-section custom `models` are dropped** — when extension
   `config.models` is present, pi replaces the whole catalog, so custom
   entries cannot survive. Clones always come from the live base catalog.
2. **Header merge is replace-not-merge** — winning `headers` replace the
   field wholesale; keys are never unioned across sections.
3. **Base overrides apply to every alias** — base-section `models` /
   `modelOverrides` bake into the composed base catalog before cloning, so
   an alias can only diverge via a counter-`modelOverrides` entry (which
   itself transfers to all clones of that base).

### Per-model settings on alias models

Alias providers register their models under the alias id
(`opencode-go-2/deepseek-v4.1-flash`), so a setting keyed by
`provider/modelId` only reaches the provider id it names. Two cases:

- **pi's `compaction.modelOverrides`** — still exact, and **not covered** by
  this extension. pi builds the lookup key as `${model.provider}/${model.id}`
  and looks it up verbatim (`settings-manager.js`,
  `getCompactionTokenSetting`), and the extension API can neither write
  settings nor hook that lookup (`getSettings()` returns a copy;
  `session_before_compact` fires after `shouldCompact`). Covering it needs
  a base-provider link on alias registrations in **pi core**; it stays out of
  scope here, and this extension never mirrors keys into `settings.json`.
- **Other extensions** — covered by the event contract below, for any
  extension that resolves per-model settings the same way (for example
  pi-tree-navigator's `modelOverrides["<provider>/<modelId>"]`).

#### `pi-fallback-provider:aliases` (public contract)

Event on `pi.events`. Payload:

```json
{ "aliases": { "opencode-go-2": "opencode-go", "opencode-go-2-work": "opencode-go" } }
```

`aliases` maps every alias provider id this extension currently has
registered (account copies included) to the base provider id it clones. Every
payload is the **full current map** — `{}` when no alias is registered —
never a delta. Entries are recorded where a registration is made, with the
base that config or clone was built from.

Emitted:

- after **Phase 1** registers the cached alias providers (extension load);
- after every **Phase 2** sync that changes the registered set
  (`session_start`, `/fallback-refresh`, the post-login refresh) — a
  same-set re-registration publishes nothing;
- when `/login` creates an account slot mid-session, right away: that
  pre-registration happens before the post-login sync, which would find the
  alias already mapped and publish nothing — and again when a failed or
  cancelled login rolls that slot back;
- whenever `pi-fallback-provider:aliases:request` arrives (no payload).

`pi.events` keeps no history, so a consumer loaded later subscribes at load
and asks once on its own `session_start`:

```ts
const aliasBases = new Map<string, string>();
pi.events.on("pi-fallback-provider:aliases", (data) => {
  aliasBases.clear();
  for (const [aliasId, base] of Object.entries((data as { aliases: Record<string, string> }).aliases)) {
    aliasBases.set(aliasId, base);
  }
});
pi.on("session_start", () => {
  pi.events.emit("pi-fallback-provider:aliases:request", undefined);
});
```

Lookup rule for consumers: try the exact `provider/modelId` key first; only
when there is no exact entry **and** the provider is in the alias map, retry
`<base>/modelId`. An alias-specific key therefore still wins over the base
one.

### Shared modules for other hosts

The extension's account naming and fallback policy live in two framework-free
modules with their own package entry points, so a durable continuation host or
a model relay can follow the same rules without depending on pi's extension
API or on Node:

- `@cad0p/pi-fallback-provider/accounts` — `parseAliasId`,
  `leadingAccountNumber`, `accountNumberOf`, `usedAccountNumbers`,
  `nextFreeNumber`, `accountIdFor`, `parseNicknameInput`.
- `@cad0p/pi-fallback-provider/classify` — which provider errors another
  account can fix (`classifyAccountError`, `accountErrorLabel`), what one
  failure means for the account (`decideFailure`: the reason, whether the
  network is to blame, and the rest it earns — shared, process-only or none)
  and reset-time parsing (`parseResetAt`, `restUntilFor`, `oneLine`).
- `@cad0p/pi-fallback-provider/policy` — scoped-model ordering
  (`parseModelEntry`, `buildModelOrder`, `indexOfScoped`), inter-attempt
  pacing and the error episode (`buildDelayPolicy`, `fallbackDelayMs`,
  `sleepAbortable`, `formatPreAnnounceBanner`, `formatDuration`), and
  ordered-account selection with resting accounts (`nextAccount`,
  `earliestRestEnd`, `markResting`, `isResting`, `clearResting`,
  `pruneResting`).
- `@cad0p/pi-fallback-provider/providers` — the names a person writes
  (`opencode-go-2`) to Pi Roam's own provider ids and back

The deciding itself is one piece of code, not one per surface: the CLI
extension (`boundary.ts`) and the durable half (`durable/index.ts`, loaded by
pi-durable, Pi Roam and pc-agentd) call the same `settle.ts`
(`isTerminalError`, `runSettleSwitch`) for *whether* to switch and the same
`decideFailure` for *what the failure means*. Only the resume differs, because
the hosts run an agent differently: the CLI omits the failed attempt from model
context and pi continues, while a durable half submits one idempotent
`continue`. A host that answers a different rule for either question is a bug,
not a variation.

`accounts.cases.json` records the naming cases behind `accounts.ts`;
`accounts.test.ts` runs them and a host in another language can pin a copy
and run the same cases.

### A provider row that spends a plan (`mistral-plan`)

Mistral reads which budget a request spends from its body: with
`metadata.call_source: "vibe_code"` it bills the account's Le Chat plan, without
it the API budget. The key and the headers decide nothing. So the choice is a
provider row: requests of a provider called `mistral-plan`, and of its accounts
(`mistral-plan-2`), carry the field, and those of `mistral` never do. Both halves
ask the same function (`billing.ts`): the CLI in `before_provider_request`, the
durable half in `pi.generation`'s `beforeProviderRequest`. The package defines no
such provider; it is there when your `models.json` (or your host's) has it, with
`api: "mistral-conversations"`.

A person whose rows have other names can say the same in a file, and the durable
half follows it:

```json
{ "marks": [{ "providers": "^mistral(-|$)", "except": "-api$", "body": { "metadata": { "call_source": "vibe_code" } } }] }
```

`providers` and `except` are regular expressions on the account's name, and
`body` is merged into the chat request, one level deep. Pi Roam reads
`/etc/pi/request-marks.json` (or the file `PC_REQUEST_MARKS_FILE` names) at each
request; another host hands the rules over as `AccountsHost.requestMarks`. A
missing file or a rule that cannot be read marks nothing and stops no request.
The CLI half doesn't read the file.

### Durable account switching (pi-durable and Pi Roam)

The durable half lives at `@cad0p/pi-fallback-provider/durable` (default
export `(host) => Extension`). It observes the end of every generation run
through a `pi.generation` `onRunEnd` hook and, on hosts without that hook,
through `host.on("run_end", event)`. It switches accounts only when:

- the run has **ended** in `model_error` (pi's own retries come first) and the
  conversation is idle (no live run);
- automatic switching is on for the provider's account group.

**WHETHER a failure switches is the pi CLI's rule, not a rule of its own**
(`settle.ts`'s `isTerminalError`, owner ruling 2026-12-22: "The cli approach is
tried and tested don't reinvent the wheel reuse it."): any error pi settled on
moves the run — a bad request or a context overflow too, which every account
repeats, so one turn tries each account at most once and then writes one
`fallback.accounts-exhausted` line instead of cycling. A person's stop never
switches. The pacing (the inter-attempt delay), the candidate walk and the
episode count are the same `settle.ts` loop the CLI runs.

**WHAT a failure means for the account** is one decision too
(`classify.ts`'s `decideFailure`), the same one the CLI makes:

- a reason another account can fix — the provider's limit was reached, the
  account is out of credit, or the account is signed out — marks the failed
  account resting until the reset time in the error text (`Resets in 5h 18m`,
  `resets 5pm (UTC)`, `try again in 20s`, `retry-after: 120`, ISO timestamps;
  else one hour, or five minutes for an account that is out of credit or signed out);
- a **bare rate limit** — a 429 or "too many requests" naming no reset time —
  rests `process` for one minute and writes nothing to the host's store, so two
  accounts that both answer 429 cannot switch back and forth (owner rule 5);
- an error every account would repeat (a bad request, a context overflow, a
  content filter), an unreachable host, and anything unknown rest **nothing**:
  they are switched away from, not rested, so the person's order is untouched.

It then configures the next servable account in the person's order with the
same model id, writes **one passive chat line** saying from which account, to
which, and why, and submits a continue. When every account is resting it writes
one clear `fallback.accounts-resting` line and continues nothing, so it never
loops. A successful run clears its account's shared rest (a bare rate limit's
minute in memory is left to expire, as the CLI leaves it).

**The line is one plain sentence, and it names the clock the provider named.**
The provider's own error text is kept in the entry's `data.detail` (and the
failed answer above already carries it) and is never appended to the words a
person reads:

```text
Switched from anthropic to anthropic-2: anthropic reached its usage limit (resets 17:00 UTC).
Switched model from anthropic/claude-sonnet-4 to openai/gpt-5.1: anthropic reached its usage limit (resets 17:00 UTC).
```

The reason is `classify.ts`'s `accountReason`, in the same module as the rest it
describes, and it follows two rules: the clock is the one the error actually
named (never the default rest — a sentence must not promise a time the provider
never said), and a quota that names a reset is told as a **usage limit**, not as
"out of credit": a window that frees itself at 17:00 is not a bill to pay, so
`is out of credit` is kept for the credit errors that name no time. A
signed-out account says so; an error no reason names says `failed (a provider
error)`.

With automatic switching off for the row (`auto: false`) nothing moves and one
`fallback.accounts-auto-off` line still says why the run stopped —
`Stopped: anthropic reached its usage limit (resets 17:00 UTC). Automatic
switching is off.` Without it a chat that ran out of credit looked exactly like
one whose network was down.

**Going on with the next model.** When the account walk of the current model's
provider has nowhere left to go — every account of that row is resting or tried,
there is only the one, or every account of it failed this turn — the half walks
the conversation's ordered model scope, if the host supplies one
(`host.modelScope(conversationId)`: the person's list, or the agent file's own
`scoped_models` for a helper and for a chat that runs as that agent): `policy.ts` `buildModelOrder` at the CLI's
cursor (the list from its first entry, and once the chat has switched, from the one
after the entry it went on with; wrapping, the current model skipped, each
model at most once per turn; a row's accounts are walked the same way), with the same pacing. It runs for an error
`classify` names nothing for too — a provider that cannot be reached is exactly
the case another provider may answer — and it skips any model whose own row has
no account awake (every one of them resting, or no account of that row in the
person's list at all). It then configures the conversation on that model, on the
first awake account of that model's row in the person's order (falling through
to the next one if a configure is refused), writes one `fallback.model-switch`
line naming both models, the account and the reason, and submits the same one
continue. The list is OFF unless it says `auto: true`: a cross-model move changes
who receives the conversation, so it never happens on its own. An entry may end
in a thinking level (`openai-codex/gpt-5.1-codex:high`), and its provider may
carry a `*` (`mistral*/devstral` is every row it names, in the account list's
order); an entry with a `*` in the model id is left out. The switch
configures that one conversation and nothing else, so a new chat still starts on
the default once the first model's accounts are back. Turning automatic
switching off for a provider (`auto: false` on its account group) also stops the
model walk for a conversation on that provider: "do not move my chat" is one
answer, not two.

**A move made before anything is sent.** A chat on a list of models (a Pi Roam profile: a pool of providers and
accounts) can have the model it picked taken away — the account behind it removed from the piercloud, or that model no
longer composed here — and Pi Roam then goes on with the next entry of that list *before the message goes out*. Nothing
failed, so this half never hears it on its own (`onRunEnd` is a run that ENDED), and the move used to be silent. Pi Roam
asks it whether anyone says the move before it moves, through one symbol in the process the two share (the shape of
`pi.goes-on`):

```ts
const MODEL_MOVED = Symbol.for("pi.model-moved"); // registered by this half, called by the harness
type ModelMoved = {
  conversation: string;                 // the chat, as Durable's id text
  id: string;                           // the send's own request id: one entry per send
  from: { provider: string; model: string };
  to: { provider: string; model: string };
};
```

The half writes `saysModelMoved`'s one `fallback.model-switch` entry, in the same words as its other model switches:

```text
Switched model from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex: the account it was on was removed.
```

and, when its own accounts document still names the account the chat was on and the model is what is not composed any
more (dropped, renamed out of its provider, or the provider narrowed in Settings), the same sentence with that as the
reason:

```text
Switched model from anthropic/claude-sonnet-4 to openai-codex/gpt-5.1-codex: the model it was on is no longer offered here.
```

WHICH of the two it says is read from that document, never taken from the harness: Pi Roam only knows it does not compose
the model the chat was on (an account removed, a model dropped or renamed out of its provider, a provider narrowed in
Settings), so a reason named there would say "removed" for states that are not removals. A row that keeps another account
is still in the document while the account the chat was on is gone, so the ACCOUNT is what is looked for, not just its
row; a document that answers nothing at all gets the weaker reason ("not offered"), because a read that said nothing is no
witness that anything was removed.

The account is not named: one that is gone is a name Settings cannot show. The line carries `why` in its `data`
(`"removed"` or `"not-offered"`) instead of a `detail` or a `taskId`, because no run failed behind it. A build
whose harness does not call the seam is exactly as it was, and a host that asks and hears nothing keeps its own sentence
and moves nothing: a move nobody says is a chat running on a model it never showed.

The failed attempt is never replayed: pi-ai's `transformMessages` skips
assistant messages whose `stopReason` is `error`/`aborted`, and the durable
half injects no user message and edits no context. Switching provider id also
makes pi-ai drop the previous account's signed thinking / encrypted reasoning
blocks (and rewrite foreign tool-call ids), so the next request is valid — the
prior thinking is simply not replayed.

Restart safety: the continue and the chat line use deterministic request ids
(`fallback-continue:<taskId>`, `fallback-line:<taskId>`,
`fallback-model-line:<taskId>`, `fallback-resting:<taskId>`,
`fallback-own:<taskId>`, `fallback-outside-list:<conversationId>`; the moved line of a chat whose model Pi Roam moved
carries the SEND's own id instead, `fallback-moved:<conversationId>:<send id>`, and `recover()` does nothing for it:
there is no run behind it to resume), and a host calls `recover(host, conversationIds)`
on start. A crash before the hook ran resumes the switch; a restart after it
ran finds the conversation busy or the request id already present and neither
doubles the continue nor the line.

The host contract (implemented per harness; nothing shared depends on one):

```ts
type AccountsHost = {
  accounts?: { groups(): AccountGroup[] | Promise<AccountGroup[]> }; // read only
  conversation?: (id) => {
    entries(query?, limit?, cursor?): Promise<{ items: EntryLike[]; next?: unknown }>;
    live(): Promise<{ run?: unknown; runFailure?: { taskId?: string; reason?: string; detail?: string } }>;
    model(): Promise<{ provider: string; modelId: string } | undefined>;
    configure(change: { model: { provider: string; modelId: string }; thinking?: string }): Promise<void>;
    continue(requestId: string): Promise<"placed" | "duplicate" | "busy">;
    line(line: ChatLine): Promise<void>;
  };
  resting?: { load(): RestingUntil; save(resting: RestingUntil): void };
  // One conversation's ordered model scope, read at each run end: ["<row>/<model-id>[:<level>]", ...]
  // off unless auto === true; own: nothing outside the list is tried; once: each entry once between two answers;
  // unusable: the entries as written, when none can be used now (order is empty then). Throws: the chat goes on with none.
  modelScope?(conversationId): { order: readonly string[]; auto?: boolean; own?: boolean; once?: boolean; unusable?: readonly string[] } | undefined;
  on?(event: "run_end", handler: (event: RunEndSignal) => unknown): unknown;
  now?(): number;
  log?(message: string): void;
};
```

`AccountGroup` is `{ base, order: string[], auto?, accounts?: { id, servable? }[] }`.
`ChatLine` carries `kind` (`fallback.account-switch`,
`fallback.model-switch`, `fallback.accounts-resting`,
`fallback.accounts-exhausted`, `fallback.provider-unreachable`,
`fallback.accounts-auto-off` or `fallback.outside-list`), a `requestId`,
`text`, and `data` (`text`, `short`, `from`, `to`, `why`, `detail`, `taskId` for a
switch; `text`, `short`, `from`, `to`, `toProvider`, `why`, `detail`, `taskId` for a
model switch, where `from` and `to` are `<row>/<model-id>` and `toProvider` is
the account it landed on, and `why` is `"removed"` or `"not-offered"` for a move made before anything was sent — a
different vocabulary from a switch's failure category, on the same kind; `short` says where the chat went on, "now on Anthropic 3",
for a host that shows the failed tries in one row and leaves the line out; `text`, `base`, `accounts`, `taskId`, `detail` for
the all-resting stop; `text`, `from`, `base`, `why`, `detail`,
`taskId` when automatic switching is off; `text`, `model` and, where the
host knows it, `account` for a new chat's start outside the list). The host writes the
line as a passive entry (no model messages) and never calls a relay: the relay
only stores and serves accounts; the harness switches.

The Pi Roam plugin is `pc.fallback-accounts`, laid in two ways around the same
`roam-host.ts`. `roam/plain/` is what npm gives any Pi Roam: its accounts are Pi
Roam's own sign-ins, in the order set on the plugin's page. The release's archive
(`plugin.json`, `plugin.ts`, `worker.ts`, `shared/pi.ts`) is for a host that has
its accounts in files: it contributes the extension through
`HarnessPlugins`, reads account groups from `/etc/pi/accounts.json`
(`{ "providers": { "<row>": { "order": [...], "auto": true, "accounts": [...] } } }`,
or the root object as the row map; a row's
`"projects": { "<project's id>": ["<account>", ...] }` are accounts of one project
each: only its chats have them, before the row's own order) and the model scope from the same
document's
`"models": { "order": ["<row>/<model-id>", ...], "auto": false }`.
`/etc/pi/model-list.json` (or the file `PC_MODEL_LIST_FILE` names),
`{ "order": ["<account>/<model-id>:<level>", ...] }`, is the person's
`enabledModels` already resolved to one account per entry. With it a chat goes
on through that list in the CLI's order, and the accounts document's order and
`models` don't count. `"patterns"` beside it are the entries as the person wrote
them: when none of them can be used now, a chat whose model fails says so and
stops, and never goes on with an account outside the list. A new chat then
begins with the host's own default, as in the CLI, and says that before its
first answer (`fallback.outside-list`). A list that is there and can't be read
stops the chat too. Unlike the CLI, which goes round with growing waits until
Escape, it tries each entry once between two answers and then says why every one
failed. When nothing answers it asks one other endpoint of the list, then waits
for the network inside the run, where Stop ends it. A chat on a row with `auto: false` stops when its account fails. The wrapper
translates the documents' names to the Pi's own provider ids
(`shared/providers.ts`).

**Why a translation at all (measured 2026-12-23, pinned build 202612210324,
throwaway sandbox).** On a Roam every kept `models.json` entry is a *model
provider thing*, with a UUIDv5 for an id.
The pi-ai model composed from it carries the provider TYPE — `"compatible"` —
never the thing, so a failed assistant message says `provider: "compatible"` for
EVERY account of every compatible provider. A host that took that field for the
account (which is right for the CLI and pc-agentd, whose providers ARE the
document's rows) found no row for `compatible`, or read the chat as moved, and
did nothing: measured live, the chat stopped on the 402 and no switch happened.

So the host may answer two questions instead — `accounts.accountOf(model)` and
`accounts.modelFor(account, modelId)` — and the Roam adapter answers them from
the Pi's own store, read-only through `node:sqlite`. The match is by id, not by
name: the Pi derives a kept thing's id from its own id, the provider's kind and
the entry's key in the file, so the adapter derives the same id for each account
(the key is the account id, or `pc-relay-<id>` when it is no built-in
provider's). A thing's name is only what the picker shows ("Mistral"). The model id never changes in a switch, so
no model is crossed; `accountOf` is what makes "the person picked another model
meanwhile" answerable at all. A store it cannot read is no provider: then nothing
is configured and nothing is claimed.

A switch there also waits until the conversation is really on the new account:
the session's `setModel` writes the session's row and the harness takes it on a
later pass, so a `continue` sent at once ran on the account that had just run
out, and its second failure was put down to the new one.

`pnpm pack:pc` builds the reproducible `pi-fallback-provider-<version>-pc.tar.gz`
carrying `pc.json`, the durable half, the shared modules, and the plugin files.

### Compatibility with pi internals

The `/login` account picker wraps `ModelRuntime.login`, reached through
`ModelRegistry`'s private `runtime` field. That is an undocumented internal,
so it is feature-detected at `session_start`: when either half is missing,
the picker is skipped with a one-time notice and `/login` stays exactly as pi
ships it. Nothing else in the extension depends on it, and a throwing picker
never breaks session start.

The overwrite guard is deliberately **fail-closed**. Providers are resolved
through the `ModelRuntime` captured when the picker was installed, so it keeps
working after the session that installed it is gone; if a lookup cannot be
answered at all (no runtime `getProvider` and no live session), "cannot tell"
is never treated as "unknown provider" — the question is still asked, and an
`Add new account` that cannot be prepared fails with an error instead of
falling through to a plain pi login that would overwrite the account. That
guard covers the in-session `/login` only; the `pi auth login` CLI never
loads extensions, so nothing wraps its login.

`test/compat/pi-internals.test.ts` pins each internal the picker relies on
(the private `runtime` holding the *same* `ModelRuntime` instance pi's login
calls, `login`'s signature, `getProvider`, the native
`registerProvider(provider)` overload, the `select`/`text` prompts, and a
shared vocabulary for stored credential types and `AuthType`). The
`upstream-probe` workflow runs typecheck, the suite and that row daily
against the latest pi release and files one `upstream-probe` issue when
something breaks.

### Coexistence with pi-multi-account

If you also run a multi-account router extension, exclude the alias ids
from its failover (e.g. via its `neverFailoverProviders` setting) so the
two loops don't fight over the same account slots.

## Shared rests (an account that is out stays out)

When an account fails for a reason another account can fix — a monthly quota, a
402, a sign-in — the extension rests it until the reset time its own error named
(never more than 90 days) and writes that rest to disk, so the next session on
this machine does not ask it again. The rests live in the pi agent directory
(`$PI_CODING_AGENT_DIR`, by default `~/.pi/agent`), one small file per account:

```
~/.pi/agent/fallback-rests/<account-id>.json
```

Each file holds `{ "<account id>": <epoch ms when it is back> }` and, when the
cause is known, `"about": { "why": "limit" | "credit" | "signed-out" | "refused" | "error", "reset": <the provider's own epoch ms when it named one> }`
— both the CLI and Pi Roam's half write it, so the sentence said when every
account rests can name each account's reason and what ends it. **To clear a
rest, delete that account's file** (or the whole `fallback-rests` directory to
forget them all); nothing else is needed. You should not have to: a rest ends by
itself at its time, and at once when the account answers in any session, and an
account that is signed out or out of credit is asked again after five minutes. A
missing or unreadable file is simply no rest. A bare rate limit (a 429 or "too
many requests" with no reset time) is never written there: it only moves the
current turn to the next account.

### Accounts that are known to be used up

[pi-usage](https://github.com/cad0p/pi-usage) writes
`~/.pi/agent/used-up/<account>.json` whenever it reads the accounts' usage: one
small file for each account that is used up, saying until when. With
it, a chat on such an account asks it once and goes on with the next, where pi
would have retried a 429 that names no time three more times. A switch never
goes to such an account, and the sentence for "every account rests" can say when
it is back. The files are only read here, and no rest is made of it: an account
that works again earlier is back with pi-usage's next read. Without a file, or
with one older than a day, everything is as described above.

## When the network is down

A request that never left the machine — `fetch failed`, `getaddrinfo EAI_AGAIN`,
`ENOTFOUND`, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, pi's own
"Connection error." — says nothing about the account that happened to be in
front of it, and it is not written to the shared rest files.

The first such failure of a stretch moves to the next account once: that is the
only way to learn whether another endpoint answers. If it answers, the first one
was down and the run stays where it is. If it fails the same way, the network is
out and the run **keeps its account**: you get one line ("You're offline.
Waiting for the network."), the failed attempt leaves model context as any
fallback's does, and pi re-issues on the same model every 5 seconds until one
answers. The wait does not grow and never walks the ring, so hours offline cost
one failed request every 5 seconds — not seven laps around your accounts. Escape
or `/fallback-cancel` stops the wait like any other, and a turn that ends any
other way forgets the outage, so the next endpoint is judged on its own answer.

In Pi Roam the turn waits the same way, inside its own run: the wait is
pi-durable's own retry, so it goes on after a restart, ends at Stop, and holds
for a helper and for whatever else waits for the answer.

The pacing delay (`PI_FALLBACK_DELAY_MS`) is for repeated failures that nothing
explains. A hop the account itself caused — a 402, a limit with a reset time, a
sign-in — is immediate, and so is the hop after an outage once the network
answers again: allowing the growth to carry over is what turned one dead account
into a minute of waiting per account after the Wi-Fi came back.

## Differences from existing extensions

| Extension | Approach | Auto on error? | Cycles models? |
|---|---|---|---|
| **pi-fallback-provider (xilnick)** | Transport-level stream interception | Only retryable | Within chain |
| **pi-retry** | `agent_end` hook, same-model retry | Only `aborted` | ❌ Same model |
| **pi-model-switch** | LLM tool for manual switching | ❌ | ✅ Manual |
| **pi-cycle** | F8 hotkey, profile cycling | ❌ | ✅ Manual |
| **This extension** | `agent_before_settle` + model-context edit | ✅ Any error | ✅ Automatic |

## License

MIT
