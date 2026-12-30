# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
<!-- Add your curated release notes here. -->
<!-- USER-EDITABLE SECTION END -->

### ⚙️ Miscellaneous Tasks

- A new build starts pi-config's own-packages run (closes #140)


## [0.3.0] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**What you must change if you come from 0.2.0.**

1. **Update pi to 0.87.0 or newer.** On a pi from before 21 September nothing switches any more, and one line at startup says so: the extension triggers when pi has settled a failure, and that boundary, with the edits to the model context, shipped in 0.87.0.
2. **`/cycle-model` is gone.** It moved to the next model by hand and sent "continue". pi's own model picker still changes the model.
3. **A switch happens sooner.** As soon as pi's own retries are over, not after a twenty-second wait. Everything else — what counts as a failure, the rest an account earns, whose turn is next — is the CLI's behaviour, and Pi Roam and the durable half now share that one code.
4. **In Pi Roam it does less than in the pi CLI.** It changes the account only, never the model, and it leaves out a project's sign-ins and providers added by their address. Same package, installed with `pi-roam plugin install npm:@cad0p/pi-fallback-provider`; on a piercloud nothing changes.
<!-- USER-EDITABLE SECTION END -->

### 🚀 Features

- Fallback via settle-boundary context edits (closes #14)
- Banner episode count and paced fallback switches (closes #21)
- Several accounts per provider, picked inside pi's /login (closes #37)
- Publish the alias-to-base map on pi.events (closes #26)
- The durable half switches like the CLI, one round per turn (closes #49)
- *(pc.json)* The half declares "provides": ["accounts"] (closes #61)
- *(durable)* Go on with the next model of the person's ordered scope (closes #67)
- A provider row that spends the Mistral plan, and a Roam switch that reaches the new account (closes #81)
- Export the provider naming for other extensions (closes #83)
- *(durable)* A helper goes on with its own list of models (closes #85)

### 🐛 Bug Fixes

- Deduplicate and rename the extension log prefix (closes #13)
- Per-writer tmp name in writeAliasCache (closes #19)
- Skip backoff during the first full model pass (closes #23)
- Apply the scoped thinking level after a fallback switch (closes #27)
- Keep the round-robin cursor per session (closes #31)
- Clone promptCache into alias models (closes #33)
- Clone alias models by spread-and-delete, not an allowlist (closes #35)
- Account copies keep model names and offer only their own login method (closes #39, closes #40)
- Escape stops a waiting fallback switch and never switches after it (closes #42)
- Skip the phase-2 alias sync when a fingerprint of its inputs is unchanged (closes #44)
- *(release)* A publish job proves the tarball before it reports green (closes #51)
- *(pack)* The pc archive carries settle.ts, and the release check waits as long as npm says (closes #53)
- *(cold start)* The second account is registered before the scope is read, and the line says what is missing (closes #55)
- *(release)* Publish the pc archive beside every release (closes #57)
- *(pack)* Pack-pc.sh refuses an archive that misses a module (closes #59)
- *(rests)* One rest file per account, ruled by the provider’s own reset (closes #63)
- *(offline)* The network is nobody's account, and an outage no longer carries the hop delay (closes #65)
- *(transport)* One rule — move once, and only when another endpoint can answer (closes #77)
- *(durable)* The relay's own reachability is transport, and a stale failure never moves the chat (closes #69)
- *(line)* The switch and auto-off sentences name the reason and the clock the provider gave (closes #71)
- *(rest)* A rest carries its reason, and the clock is the provider's own (closes #73)

### 💼 Other

- What you must change when you come from 0.2.0 (closes #128)

### 🚜 Refactor

- Typecheck index.ts against pi's types (closes #29)
- Share account naming and fallback policy from framework-free modules (closes #47)
- One decision for what a failure means, the CLI's, shared by both halves (closes #75)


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


