# Changelog

All notable changes to this project will be documented in this file.

## [0.3.0] - 2026-12-29

<!-- USER-EDITABLE SECTION START -->
**What you must change if you come from 0.2.0.**

1. **Update pi to 0.87.0 or newer.** On a pi from before 21 September nothing switches any more, and one line at startup says so: the extension triggers when pi has settled a failure, and that boundary, with the edits to the model context, shipped in 0.87.0.
2. **`/cycle-model` is gone.** It moved to the next model by hand and sent "continue". pi's own model picker still changes the model.
3. **A switch happens sooner.** As soon as pi's own retries are over, not after a twenty-second wait. Everything else — what counts as a failure, the rest an account earns, whose turn is next — is the CLI's behaviour, and Pi Roam and the durable half now share that one code.
4. **In Pi Roam it does less than in the pi CLI.** It changes the account only, never the model, and it leaves out a project's sign-ins and providers added by their address. Same package, installed with `pi-roam plugin install npm:@cad0p/pi-fallback-provider`; on a piercloud nothing changes.
<!-- USER-EDITABLE SECTION END -->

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


