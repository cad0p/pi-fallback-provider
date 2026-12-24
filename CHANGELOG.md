# Changelog

All notable changes to this project will be documented in this file.

## [calver-released]

<!-- USER-EDITABLE SECTION START -->
### The account switching is one piece of code, and how to undo an update

The CLI extension and the durable half that pi-durable, Pi Roam and pc-agentd load
now answer the same questions in the same place: *whether* to switch
(`settle.ts`: any error pi settled on, never a person's stop), *what a failure
means* for the account (`classify.ts`'s `decideFailure`: the reason, whether the
network is to blame, the rest it earns, and whether moving could teach anything),
and *how the switches are paced* (`policy.ts`). The CLI's behaviour is the
reference, not one opinion among several.

**Undoing an update.** His pi installs this package from `@next`, so a normal
package update picks up a preview. To go back to the release before the shared
failure decision, which is `0.2.0-20261222.8`:

```sh
cd ~/.pi/agent/npm && pnpm add @cad0p/pi-fallback-provider@0.2.0-20261222.8
```

then restart pi. For a slice, the pinned archive is `image/pins.env`'s
`PC_SLICE_EXT_FALLBACKACCOUNTS_*`: set the four lines back to the release you want
and rebuild.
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


