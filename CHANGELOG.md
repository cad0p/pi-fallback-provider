# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### 🐛 Bug Fixes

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


