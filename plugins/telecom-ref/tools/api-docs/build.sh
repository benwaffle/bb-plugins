#!/usr/bin/env bash
# Builds the full 3GPP 5G API docs the telecom-ref plugin ships in api-docs/:
#   <out>/specs.jsonl.br   brotli archive: the manifest (release, forge commit, groups,
#                          per-spec metadata), then every spec bundled to one minified
#                          OpenAPI document ($refs resolved)
#   <out>/scalar.js        the Scalar standalone bundle the viewer runs
#   <out>/THIRD_PARTY.txt  bundled Scalar version, license, sha256, and the specs' source
# viewer.html, chrome.js, and chrome.css in api-docs/ are maintained by hand.
#
# Usage: build.sh [--branch REL-19] [--out DIR] [--cache DIR]
#   --branch  5G_APIs branch to build (default REL-19, the latest frozen release)
#   --out     output directory (default the plugin's api-docs/)
#   --cache   where the 5G_APIs clone and intermediate files live (default tools/api-docs/.cache)
# Needs git, node, and network access to forge.3gpp.org (and npm on first run).
set -euo pipefail

tools="$(cd "$(dirname "$0")" && pwd)"
plugin="$(cd "$tools/../.." && pwd)"
branch="REL-19"
out=""
cache="$tools/.cache"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch) branch="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --cache) cache="$2"; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
out="${out:-$plugin/api-docs}"
src="$cache/5G_APIs"
work="$cache/work-$branch"
export REDOCLY_TELEMETRY=off REDOCLY_SUPPRESS_UPDATE_NOTICE=true

[[ -d "$tools/node_modules/@redocly/cli" && -d "$tools/node_modules/@scalar/api-reference" ]] ||
  npm ci --prefix "$tools" --silent
redocly="$tools/node_modules/.bin/redocly"

mkdir -p "$cache"
if [[ -d "$src/.git" ]]; then
  git -C "$src" fetch -q --depth 1 origin "$branch"
  git -C "$src" checkout -q -B "$branch" FETCH_HEAD
else
  git clone -q --depth 1 -b "$branch" https://forge.3gpp.org/rep/all/5G_APIs.git "$src"
fi
commit="$(git -C "$src" rev-parse HEAD)"

rm -rf "$work"
mkdir -p "$work/yaml" "$work/json"
cp "$src"/*.yaml "$work/yaml/"
log="$work/failed.log"; : >"$log"

# Bundle every spec (external $refs resolved) to one JSON file each. Files that
# fail to parse get their known upstream YAML defect repaired and are retried.
bundle() { "$redocly" bundle "$work/yaml/$1.yaml" --ext json -o "$work/json/$1.json" >/dev/null 2>"$work/json/$1.err"; }
export -f bundle; export redocly work log
ls "$work/yaml" | sed 's/\.yaml$//' | xargs -P 8 -n 1 bash -c 'bundle "$0" || echo "$0" >>"$log"'
# A broken file also fails every spec that $refs it, so repair all before retrying.
for name in $(cat "$log"); do node "$tools/normalize.mjs" "$work/yaml/$name.yaml"; done
for name in $(cat "$log"); do
  if bundle "$name"; then echo "bundled on retry: $name"; sed -i.bak "/^$name\$/d" "$log"; fi
done
rm -f "$work"/json/*.err "$log.bak"

mkdir -p "$out"
node "$tools/emit.mjs" "$src" "$work/json" "$out" "$branch" "$commit"
echo "built $branch @ ${commit:0:12} -> $out"
if [[ -s "$log" ]]; then echo "failed to bundle:"; cat "$log"; exit 1; fi
