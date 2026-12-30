#!/usr/bin/env bash
# Build the extension archive: pi-fallback-provider-<version>-pc.tar.gz and its
# .sha256.
#
# The archive's root (no top directory) is one extension tree: pc.json (naming
# the durable half), durable/index.ts with every module it imports (accounts.ts,
# billing.ts, classify.ts, failure-step.ts, policy.ts, rests.ts, settle.ts and used-up.ts), shared/answer.ts, shared/pi.ts, shared/providers.ts and shared/resting.ts,
# plugin.json/plugin.ts/worker.ts/roam-host.ts/contract.ts/web.tsx/retrying.module.css/
# package.json (the Pi Roam plugin pc.fallback-accounts), README.md and
# CHANGELOG.md. pc.json, plugin.json and the plugin package.json are stamped
# with the version, so the archive and its tag never skew. Reproducible: sorted
# names, fixed owner, mode and mtime, gzip without a name or a time.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-$root/dist-pc}
version=${2:-$(node -p "require('$root/package.json').version")}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "pack-pc: '$version' is not a version" >&2; exit 2; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/durable" "$stage/shared"
cp "$root/pc.json" "$root/plugin.json" "$root/plugin.ts" "$root/worker.ts" "$root/roam-host.ts" "$root/contract.ts" "$root/web.tsx" "$root/retrying.module.css" "$stage/"
cp "$root/durable/index.ts" "$stage/durable/"
cp "$root/shared/answer.ts" "$root/shared/pi.ts" "$root/shared/providers.ts" "$root/shared/resting.ts" "$stage/shared/"
cp "$root/accounts.ts" "$root/billing.ts" "$root/classify.ts" "$root/failure-step.ts" "$root/policy.ts" "$root/rests.ts" "$root/settle.ts" "$root/used-up.ts" "$root/README.md" "$root/CHANGELOG.md" "$stage/"
node -e '
const fs = require("fs");
const [dir, v, repoDir] = process.argv.slice(1);
const p = JSON.parse(fs.readFileSync(dir + "/pc.json", "utf8"));
p.version = v;
fs.writeFileSync(dir + "/pc.json", JSON.stringify(p, null, 2) + "\n");
const repo = JSON.parse(fs.readFileSync(repoDir + "/package.json", "utf8"));
const plugin = {
  name: repo.name,
  version: v,
  type: "module",
  description: repo.description,
  files: ["durable", "shared", "accounts.ts", "billing.ts", "classify.ts", "failure-step.ts", "policy.ts", "rests.ts", "settle.ts", "used-up.ts", "pc.json", "plugin.json", "plugin.ts", "worker.ts", "roam-host.ts", "contract.ts", "web.tsx", "retrying.module.css", "README.md", "CHANGELOG.md"],
  peerDependencies: { "@earendil-works/pi-roam": "^1.11.0" },
  license: repo.license,
};
fs.writeFileSync(dir + "/package.json", JSON.stringify(plugin, null, 2) + "\n");
const manifest = JSON.parse(fs.readFileSync(dir + "/plugin.json", "utf8"));
manifest.version = v;
fs.writeFileSync(dir + "/plugin.json", JSON.stringify(manifest, null, 2) + "\n");
' "$stage" "$version" "$root"
# REFUSE A BROKEN ARCHIVE (2026-12-22): durable/index.ts imports settle.ts, the
# copy list above did not follow, and the archive that shipped could not be
# imported in any host. The check walks the staged tree, so a hand build fails
# at the same place CI does.
node "$root/scripts/check-archive-imports.mjs" "$stage"
mkdir -p "$out"
name="pi-fallback-provider-$version-pc.tar.gz"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='@0' --mode='u=rwX,go=rX' -C "$stage" -cf - . | gzip -9 -n > "$out/$name"
(cd "$out" && sha256sum "$name" > "$name.sha256")
echo "$out/$name"
