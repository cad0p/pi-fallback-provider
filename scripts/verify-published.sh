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
#        VERIFY_ATTEMPTS (default 12), VERIFY_INTERVAL_SECONDS (default 5)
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
attempts=${VERIFY_ATTEMPTS:-12}
interval=${VERIFY_INTERVAL_SECONDS:-5}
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
      echo "::error::The registry holds no tarball for $spec: the publish step either failed or never created the version (its own log says which). If the tag already exists, npm keeps its transparency-log entry and the version cannot be published again: publish a NEW version. Otherwise re-run the publish."
    else
      echo "::error::The registry advertises $spec but its tarball does not download (last HTTP ${code:-none}: $tarball). @next and every install of this version fail. A version whose metadata exists without content cannot be published again: publish a new version."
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
