#!/usr/bin/env bash
# Fail unless the registry really serves the version it advertises.
#
# 2026-12-22: npm publish printed "+ @cad0p/pi-fallback-provider@0.2.0-20261222.1"
# and the release job went green, while the tarball 404'd and @next pointed at
# it: metadata without content, so every npm install of @next failed. The first
# attempt had died on npm's transparency log with a 409 ("an equivalent entry
# already exists"), the re-run's publish reported success, and nothing checked
# the bytes.
#
# A publish job's "success" is therefore not a fact until this asks the registry:
# the version's tarball must download and match its advertised integrity, and
# (with --next) the next dist-tag must point at that version. A version whose
# metadata exists without content can never be published again (npm keeps the
# tarball's transparency-log entry), so the only repair is a NEW version: this
# script says so where the person reading the red job can act on it.
#
# usage: verify-published.sh <package> <version> [--next]
#   env: NPM_REGISTRY (default https://registry.npmjs.org)
#        VERIFY_ATTEMPTS (default 60), VERIFY_INTERVAL_SECONDS (default 10): a
#        publish npm accepts is "being processed and may take a few minutes"
#        before its tarball downloads, so the window is ten minutes, not one.
set -euo pipefail
package=${1:-}
version=${2:-}
want_next=no
for arg in "${@:3}"; do
  case "$arg" in
    --next) want_next=yes ;;
    *) echo "verify-published: unknown argument '$arg'" >&2; exit 2 ;;
  esac
done
if [ -z "$package" ] || [ -z "$version" ]; then
  echo "usage: verify-published.sh <package> <version> [--next]" >&2
  exit 2
fi
registry=${NPM_REGISTRY:-https://registry.npmjs.org}
attempts=${VERIFY_ATTEMPTS:-60}
interval=${VERIFY_INTERVAL_SECONDS:-10}
spec="$package@$version"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# --prefer-online skips the local cache a publish job may share with the
# machine that just wrote the version.
view() { npm view --prefer-online --registry "$registry" "$@" 2>/dev/null; }

echo "verify-published: $spec on $registry"

# The tarball and the dist-tag settle a few seconds after the publish call
# returns, so poll instead of trusting one read: only missing content at the
# last attempt is final.
tarball=
integrity=
code=
for i in $(seq 1 "$attempts"); do
  tarball=$(view "$spec" dist.tarball || true)
  integrity=$(view "$spec" dist.integrity || true)
  if [ -n "$integrity" ] && [ -n "$tarball" ]; then
    code=$(curl -s -o "$tmp/pkg.tgz" -w "%{http_code}" "$tarball" || true)
    if [ "$code" = "200" ]; then break; fi
  fi
  if [ "$i" = "$attempts" ]; then
    if [ -z "$tarball" ] || [ -z "$integrity" ]; then
      echo "::error::The registry holds no $spec at all: the publish step never created the version (its own log says why). Re-run the publish."
    else
      echo "::error::The registry has $spec's metadata but not its tarball after $((attempts * interval))s (last HTTP ${code:-none}: $tarball). Two states look exactly like this, and this check cannot tell them apart: npm is still processing the publish (its own words are 'being processed and may take a few minutes'), or the version went up without its file. Look again in a few minutes before doing anything; while npm may still be processing, do NOT re-publish this version. If the tarball is still missing after that, the version can never be published again (npm keeps its transparency-log entry): publish a NEW version. Do not move the tag."
    fi
    exit 1
  fi
  sleep "$interval"
done

# The bytes, not the promise: sha512 of the downloaded file against the
# integrity the registry advertises for the same version.
node - "$integrity" "$tmp/pkg.tgz" <<'NODE'
import crypto from "node:crypto";
import fs from "node:fs";
const [integrity, file] = process.argv.slice(2);
const dash = integrity.indexOf("-");
if (!integrity.startsWith("sha") || dash === -1) {
  console.error("::error::The registry advertises no usable integrity for this version, so nothing proves what a consumer downloads. publish a new version.");
  process.exit(1);
}
const algorithm = integrity.slice(0, dash);
const want = integrity.slice(dash + 1);
const got = crypto.createHash(algorithm).update(fs.readFileSync(file)).digest("base64");
if (got !== want) {
  console.error("::error::The tarball the registry serves does not match its own integrity (" + algorithm + "): metadata and bytes disagree. Do not move the tag by hand: publish a new version.");
  process.exit(1);
}
console.log("verify-published: tarball matches its " + algorithm + " integrity");
NODE

if [ "$want_next" = "yes" ]; then
  next=
  for i in $(seq 1 "$attempts"); do
    next=$(view "$package" dist-tags.next || true)
    if [ "$next" = "$version" ]; then break; fi
    if [ "$i" = "$attempts" ]; then
      echo "::error::The next dist-tag points at ${next:-nothing}, not $version: @next consumers get stale code until the next release. Re-point it (npm dist-tag add $spec next) or publish a new version."
      exit 1
    fi
    sleep "$interval"
  done
  echo "verify-published: next -> $version"
fi

echo "verify-published: $spec is downloadable and intact"
