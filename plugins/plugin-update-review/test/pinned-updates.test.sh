#!/usr/bin/env bash
# Runs pinned-updates.sh under TEST_BASH (default /bin/bash) against fixture
# repositories served over dumb HTTP on 127.0.0.1 and a fake bb on PATH that
# lists plugins pinned to commits, to a tag, and to a branch. A second
# listener accepts connections and never answers, to exercise the timeout.

set -euo pipefail

test_bash="${TEST_BASH:-/bin/bash}"
script="$(cd "$(dirname "$0")/.." && pwd)/skills/plugin-update-review/scripts/pinned-updates.sh"

tmp="$(mktemp -d)"
server_pids=()
cleanup() {
  local pid
  for pid in ${server_pids[@]+"${server_pids[@]}"}; do
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  rm -rf "$tmp"
}
trap cleanup EXIT

fail() {
  echo "pinned-updates.test: $*" >&2
  exit 1
}

git_in() {
  local dir="$1"
  shift
  git -C "$dir" \
    -c user.name=fixture -c user.email=fixture@localhost \
    -c commit.gpgsign=false -c tag.gpgsign=false \
    "$@"
}

# Creates repository $1 on branch $2, commits once, and prints the commit.
new_repo() {
  git init --quiet -b "$2" "$tmp/src/$1"
  commit "$1"
}

commit() {
  git_in "$tmp/src/$1" commit --quiet --allow-empty -m "change $RANDOM"
  git -C "$tmp/src/$1" rev-parse HEAD
}

annotated_tag() {
  git_in "$tmp/src/$1" tag -a -m "$2" "$2"
}

publish() {
  git clone --quiet --bare "$tmp/src/$1" "$tmp/www/$1.git"
  git -C "$tmp/www/$1.git" update-server-info
}

mkdir -p "$tmp/src" "$tmp/www" "$tmp/bin"

# Single-plugin repository with releases; the plugin is pinned to v0.1.0.
tagged_old="$(new_repo tagged main)"
annotated_tag tagged v0.1.0
tagged_new="$(commit tagged)"
annotated_tag tagged v0.2.0
tagged_rc="$(commit tagged)"
annotated_tag tagged v0.3.0-rc.1
publish tagged

# Pinned to the newest release already.
current_rev="$(new_repo current main)"
git_in "$tmp/src/current" tag 1.4.0
publish current

# No tags: the candidate is the default branch head.
untagged_old="$(new_repo untagged trunk)"
untagged_head="$(commit untagged)"
publish untagged

# Monorepo with per-plugin tag prefixes.
mono_old="$(new_repo mono main)"
annotated_tag mono widget/v1.0.0
mono_new="$(commit mono)"
annotated_tag mono widget/v1.1.0
commit mono >/dev/null
annotated_tag mono other/v9.0.0
annotated_tag mono v5.0.0
publish mono

python3 -u -c '
import functools, http.server, sys
handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
handler.func.log_message = lambda *args: None
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
print(server.server_port)
server.serve_forever()
' "$tmp/www" >"$tmp/port" &
server_pids+=($!)

python3 -u -c '
import socket, time
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(8)
print(listener.getsockname()[1])
time.sleep(600)
' >"$tmp/hang-port" &
server_pids+=($!)

for _ in $(seq 300); do
  [[ -s "$tmp/port" && -s "$tmp/hang-port" ]] && break
  sleep 0.1
done
port="$(cat "$tmp/port")"
hang_port="$(cat "$tmp/hang-port")"
if [[ -z "$port" || -z "$hang_port" ]]; then
  listener_state() {
    local state="exited"
    kill -0 "$2" 2>/dev/null && state="alive"
    if [[ -s "$1" ]]; then
      echo "$(basename "$1") has a port, pid $2 $state"
    else
      echo "$(basename "$1") is empty, pid $2 $state"
    fi
  }
  fail "fixture servers did not start within 30s:" \
    "$(listener_state "$tmp/port" "${server_pids[0]}");" \
    "$(listener_state "$tmp/hang-port" "${server_pids[1]}")"
fi
base="http://127.0.0.1:$port"

cat >"$tmp/plugins.json" <<EOF
{ "plugins": [
  { "id": "tagged", "source": "git:$base/tagged.git@$tagged_old" },
  { "id": "after-tag", "source": "git:$base/tagged.git@$tagged_rc" },
  { "id": "current", "source": "git:$base/current.git@$current_rev" },
  { "id": "untagged", "source": "git:$base/untagged.git@$untagged_old" },
  { "id": "widget", "source": "git:$base/mono.git@$mono_old" },
  { "id": "widget-tag", "source": "git:$base/mono.git@widget/v1.0.0" },
  { "id": "gone-tag", "source": "git:$base/mono.git@widget/v0.9.0" },
  { "id": "branch", "source": "git:$base/tagged.git@main" },
  { "id": "range", "source": "git:$base/mono.git@semver:widget/:^1.0.0" },
  { "id": "missing", "source": "git:$base/missing.git@$tagged_old" },
  { "id": "hung", "source": "git:http://127.0.0.1:$hang_port/hung.git@$tagged_old" },
  { "id": "ssh", "source": "git:git@github.com:o/r.git@$tagged_old" },
  { "id": "local", "source": "path:/tmp/local" }
] }
EOF

cat >"$tmp/bin/bb" <<EOF
#!/bin/sh
case "\$*" in
  "plugin list --json") cat "$tmp/plugins.json" ;;
  "plugin source widget --json" | "plugin source widget-tag --json" | "plugin source gone-tag --json")
    echo '{ "subdirectory": "plugins/widget" }' ;;
  "plugin source "*" --json") echo '{}' ;;
  *)
    echo "fake bb: unexpected arguments: \$*" >&2
    exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/bb"

run() {
  PATH="$tmp/bin:$PATH" PINNED_UPDATES_TIMEOUT=2 "$test_bash" "$script" "$@"
}

out="$(run)" || fail "pinned-updates.sh failed under $test_bash"

field() {
  jq -r --arg id "$1" ".[] | select(.id == \$id) | $2" <<<"$out"
}

expect() {
  local got
  got="$(field "$1" "$2")"
  [[ "$got" == "$3" ]] || fail "$1 $2: got '$got', expected '$3'"
}

expect tagged .outcome update-available
expect tagged .pinned "$tagged_old"
expect tagged .pinnedLabel v0.1.0
expect tagged .candidate "$tagged_new"
expect tagged .candidateLabel v0.2.0
expect tagged .ahead null
expect tagged .subdirectory null
expect tagged .reason null

# Without a GitHub compare, a pin past the newest tag is offered with a caveat.
expect after-tag .outcome update-available
expect after-tag .candidateLabel v0.2.0
[[ "$(field after-tag .reason)" == *"not at a release tag"* ]] \
  || fail "after-tag reason: $(field after-tag .reason)"

expect untagged .outcome update-available
expect untagged .candidate "$untagged_head"
expect untagged .candidateLabel "trunk@${untagged_head:0:12}"

expect widget .outcome update-available
expect widget .subdirectory plugins/widget
expect widget .pinnedLabel widget/v1.0.0
expect widget .candidate "$mono_new"
expect widget .candidateLabel widget/v1.1.0

expect widget-tag .outcome update-available
expect widget-tag .pinned "$mono_old"
expect widget-tag .candidateLabel widget/v1.1.0

# A pin to a tag that is gone has no known commit.
expect gone-tag .outcome unavailable
expect gone-tag .pinned null
expect gone-tag .pinnedLabel widget/v0.9.0

expect missing .outcome unavailable
[[ "$(field missing .reason)" == "git ls-remote failed:"* ]] \
  || fail "missing repository reason: $(field missing .reason)"
expect hung .outcome unavailable
expect ssh .outcome unavailable
[[ "$(field ssh .reason)" == "not an HTTPS URL"* ]] \
  || fail "ssh source reason: $(field ssh .reason)"

for id in current branch range local; do
  [[ -z "$(field "$id" .id)" ]] || fail "$id is listed without --all"
done

out="$(run --all)" || fail "pinned-updates.sh --all failed under $test_bash"
expect current .outcome current
expect current .candidateLabel 1.4.0
[[ "$(jq length <<<"$out")" == 10 ]] || fail "--all lists $(jq length <<<"$out") entries, expected 10"

echo "pinned-updates.test: ok ($("$test_bash" -c 'echo "$BASH_VERSION"'))"
