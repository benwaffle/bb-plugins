#!/usr/bin/env bash
# Usage: pinned-updates.sh [--all]
#
# Lists installed git plugins whose source is pinned to an exact commit or an
# exact release tag and whose upstream has something newer. bb plugin
# outdated reports these plugins as "pinned" with no candidate, so they need
# this separate check.
#
# For each such plugin from `bb plugin list --json`, it runs one
# `git ls-remote` against the source URL and picks the candidate:
#   - the newest stable release tag, v<major>.<minor>.<patch> or without the
#     v. A source pinned to a tag such as aura/v0.2.10 uses that tag's prefix.
#     A commit-pinned plugin in a subdirectory uses <subdirectory-name>/ as
#     the prefix when the repository has tags with it, and unprefixed tags
#     otherwise.
#   - the default branch head, when the repository has no matching tags.
# For github.com repositories it asks the GitHub compare API, through gh when
# gh is on PATH, how many commits the candidate is ahead of the pinned commit,
# and treats a candidate that is not ahead as current.
#
# It is read-only: it clones nothing and changes no plugin. Git runs with no
# global or system config, so no url.insteadOf rewrite and no credential
# helper applies. It accepts only HTTPS URLs (plain HTTP only on loopback),
# never prompts, has no SSH agent, and stops each remote call after
# PINNED_UPDATES_TIMEOUT seconds (default 30). A repository that cannot be
# read, for example because it is private, gone, or slow, is reported with
# "outcome": "unavailable" instead of failing the run.
#
# Prints a JSON array. Each entry has id, url, subdirectory, pinned,
# pinnedLabel, candidate, candidateLabel, ahead (null when unknown), outcome
# ("update-available", "unavailable", or with --all also "current"), and
# reason (why an entry is unavailable, or a caveat about the candidate's
# history). Exits 0 unless bb, git, jq, or perl is missing or bb fails.

set -euo pipefail

die() {
  echo "pinned-updates: $*" >&2
  exit 2
}

for tool in bb git jq perl; do
  command -v "$tool" >/dev/null || die "$tool is not on PATH"
done

include_current=false
case "${1:-}" in
  "") ;;
  --all) include_current=true ;;
  *) die "usage: pinned-updates.sh [--all]" ;;
esac

timeout_seconds="${PINNED_UPDATES_TIMEOUT:-30}"

# Runs a command and kills it with SIGALRM after $timeout_seconds.
timeout_exec=(perl -e 'alarm shift; exec @ARGV or die "exec $ARGV[0]: $!\n"' "$timeout_seconds")

git_remote() {
  env -u SSH_AUTH_SOCK \
    GIT_TERMINAL_PROMPT=0 \
    GIT_ASKPASS=/usr/bin/false \
    SSH_ASKPASS=/usr/bin/false \
    GIT_SSH_COMMAND=/usr/bin/false \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_HTTP_LOW_SPEED_LIMIT=1 \
    GIT_HTTP_LOW_SPEED_TIME="$timeout_seconds" \
    "${timeout_exec[@]}" git \
    -c protocol.allow=never \
    -c protocol.https.allow=always \
    -c protocol.http.allow=always \
    -c credential.helper= \
    "$@"
}

# Prints the HTTPS form of a source URL, or fails for anything that is not
# HTTPS (or HTTP on loopback).
https_url() {
  local url="$1"
  case "$url" in
    https://*) ;;
    http://127.0.0.1[:/]* | http://localhost[:/]* | http://\[::1\][:/]*) ;;
    *://* | *@*:* | /* | .*) return 1 ;;
    *) url="https://$url" ;;
  esac
  printf '%s\n' "$url"
}

# Reads `git ls-remote --symref <url> HEAD refs/tags/*` on stdin and prints
# "<version> <commit> <tag>" for each stable release tag with prefix $1,
# using the peeled commit of an annotated tag, sorted newest first.
release_tags() {
  awk -v prefix="$1" '
    $1 == "ref:" { next }
    {
      ref = $2
      if (substr(ref, 1, 10) != "refs/tags/") next
      tag = substr(ref, 11)
      peeled = 0
      if (tag ~ /\^\{\}$/) { tag = substr(tag, 1, length(tag) - 3); peeled = 1 }
      if (substr(tag, 1, length(prefix)) != prefix) next
      version = substr(tag, length(prefix) + 1)
      if (version !~ /^v?[0-9]+\.[0-9]+\.[0-9]+$/) next
      if (peeled || !(tag in commit)) commit[tag] = $1
      ver[tag] = version
    }
    END {
      for (tag in commit) {
        v = ver[tag]; sub(/^v/, "", v)
        split(v, p, ".")
        printf "%d.%d.%d %s %s\n", p[1], p[2], p[3], commit[tag], tag
      }
    }
  ' | sort -t. -k1,1nr -k2,2nr -k3,3nr
}

entries=()

# Appends one result entry. Arguments: id url subdirectory pinned pinnedLabel
# candidate candidateLabel ahead outcome reason; empty strings become null.
emit() {
  entries+=("$(
    jq -n -c \
      --arg id "$1" --arg url "$2" --arg subdirectory "$3" \
      --arg pinned "$4" --arg pinnedLabel "$5" \
      --arg candidate "$6" --arg candidateLabel "$7" --arg ahead "$8" \
      --arg outcome "$9" --arg reason "${10}" '
      def opt: if . == "" then null else . end;
      {
        id: $id,
        url: $url,
        subdirectory: ($subdirectory | opt),
        pinned: ($pinned | opt),
        pinnedLabel: ($pinnedLabel | opt),
        candidate: ($candidate | opt),
        candidateLabel: ($candidateLabel | opt),
        ahead: (if $ahead == "" then null else ($ahead | tonumber) end),
        outcome: $outcome,
        reason: ($reason | opt)
      }'
  )")
}

# Prints "<status> <ahead_by>" from the GitHub compare API for $1 (an HTTPS
# github.com URL), base $2, head $3. Prints nothing when it is not known.
github_compare() {
  local url="$1" base="$2" head="$3" repo
  command -v gh >/dev/null || return 0
  case "$url" in
    https://github.com/*/*) ;;
    *) return 0 ;;
  esac
  repo="${url#https://github.com/}"
  repo="${repo%/}"
  repo="${repo%.git}"
  [[ "$repo" == */* && "$repo" != */*/* ]] || return 0
  GH_PROMPT_DISABLED=1 "${timeout_exec[@]}" gh api "repos/$repo/compare/$base...$head" \
    --jq '"\(.status) \(.ahead_by)"' </dev/null 2>/dev/null || true
}

plugins="$(bb plugin list --json)" || die "bb plugin list --json failed"

while IFS=$'\t' read -r id source; do
  spec="${source#git:}"
  [[ "$spec" == *@* ]] || continue
  ref="${spec##*@}"
  raw_url="${spec%@*}"

  pin_tag=""
  pinned=""
  if [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then
    pinned="$ref"
  elif [[ "$ref" =~ ^(.*/)?v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    pin_tag="$ref"
  else
    # A branch or a semver range: bb plugin outdated tracks it.
    continue
  fi

  subdirectory="$(
    bb plugin source "$id" --json </dev/null 2>/dev/null | jq -r '.subdirectory // ""'
  )" || subdirectory=""

  if ! url="$(https_url "$raw_url")"; then
    emit "$id" "$raw_url" "$subdirectory" "$pinned" "$pin_tag" \
      "" "" "" unavailable "not an HTTPS URL; only HTTPS sources are checked"
    continue
  fi

  if ! refs="$(git_remote ls-remote --symref "$url" HEAD 'refs/tags/*' </dev/null 2>&1)"; then
    reason="$(printf '%s\n' "$refs" | grep -v '^$' | tail -n 1 | cut -c1-200)"
    emit "$id" "$url" "$subdirectory" "$pinned" "$pin_tag" \
      "" "" "" unavailable "git ls-remote failed: ${reason:-timed out}"
    continue
  fi

  default_branch="$(awk '$1 == "ref:" && $3 == "HEAD" { sub("^refs/heads/", "", $2); print $2; exit }' <<<"$refs")"
  default_head="$(awk '$1 != "ref:" && $2 == "HEAD" { print $1; exit }' <<<"$refs")"

  if [[ -n "$pin_tag" ]]; then
    case "$pin_tag" in
      */*) prefix="${pin_tag%/*}/" ;;
      *) prefix="" ;;
    esac
  elif [[ -n "$subdirectory" ]] \
    && [[ -n "$(release_tags "${subdirectory##*/}/" <<<"$refs")" ]]; then
    prefix="${subdirectory##*/}/"
  else
    prefix=""
  fi
  tags="$(release_tags "$prefix" <<<"$refs")"

  if [[ -n "$pin_tag" ]]; then
    pinned="$(awk -v tag="$pin_tag" '$3 == tag { print $2; exit }' <<<"$tags")"
    if [[ -z "$pinned" ]]; then
      emit "$id" "$url" "$subdirectory" "" "$pin_tag" \
        "" "" "" unavailable "pinned tag $pin_tag is not in the repository"
      continue
    fi
  fi
  pinned_label="$(awk -v c="$pinned" '$2 == c { print $3; exit }' <<<"$tags")"

  if [[ -n "$tags" ]]; then
    read -r _ candidate candidate_label <<<"$(head -n 1 <<<"$tags")"
  elif [[ -n "$default_head" ]]; then
    candidate="$default_head"
    candidate_label="${default_branch:-HEAD}@${default_head:0:12}"
  else
    emit "$id" "$url" "$subdirectory" "$pinned" "$pinned_label" \
      "" "" "" unavailable "repository has no release tags and no default branch"
    continue
  fi

  ahead=""
  note=""
  if [[ "$candidate" != "$pinned" ]]; then
    read -r compare_status compare_ahead <<<"$(github_compare "$url" "$pinned" "$candidate")" || true
    case "${compare_status:-}" in
      ahead) ahead="$compare_ahead" ;;
      diverged)
        ahead="$compare_ahead"
        note="candidate does not descend from the pinned commit"
        ;;
      behind | identical) candidate="$pinned" ;;
      *)
        # Without a compare result, a pin that is not at a release tag can be
        # newer than the newest tag.
        [[ -n "$pinned_label" ]] \
          || note="pinned commit is not at a release tag and its history was not checked; the candidate can be older"
        ;;
    esac
  fi

  if [[ "$candidate" == "$pinned" ]]; then
    if [[ "$include_current" == true ]]; then
      emit "$id" "$url" "$subdirectory" "$pinned" "$pinned_label" \
        "$pinned" "${pinned_label:-$candidate_label}" 0 current ""
    fi
    continue
  fi
  emit "$id" "$url" "$subdirectory" "$pinned" "$pinned_label" \
    "$candidate" "$candidate_label" "$ahead" update-available "$note"
done < <(
  jq -r '.plugins[] | select(.source | startswith("git:")) | [.id, .source] | @tsv' \
    <<<"$plugins"
)

if ((${#entries[@]} == 0)); then
  echo "[]"
else
  printf '%s\n' "${entries[@]}" | jq -s '.'
fi
