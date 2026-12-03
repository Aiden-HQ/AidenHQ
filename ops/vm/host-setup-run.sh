#!/usr/bin/env bash
# Root's runner for an apply's host-provisioning request (aidenhq-host-setup.service). The instance user's checkout is data:
# this exports the commit it is on into root's own copy (/opt/aidenhq/kernel/<sha>, the same export ops/setup.sh makes) and
# runs ops/vm/setup.sh from there, never from a tree the instance user can write. The generated files setup reads are still
# read from the user's checkout (AIDENHQ_CHECKOUT), data only.
set -euo pipefail
die() { echo "aidenhq-host-setup: $*" >&2; exit 2; }
checkout="${AIDENHQ_CHECKOUT:?AIDENHQ_CHECKOUT not set (the applied product checkout)}"
user="${AIDENHQ_USER:?AIDENHQ_USER not set (the instance user)}"
[ -d "$checkout/.git" ] || die "no git checkout at $checkout"
KROOT=/opt/aidenhq/kernel
# The applied generation: the checkout's commit, read as the instance user exactly as ops/setup.sh reads it, exported and
# rehashed into root's own copy. Root never runs code from the user's tree, only from the root-owned export.
sha="$(runuser -u "$user" -- git -C "$checkout" rev-parse HEAD 2>/dev/null)" || die "can't read the checkout's commit ($checkout)"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "the request's commit is not a full sha ($sha)"
if [ ! -d "$KROOT/$sha" ]; then
  install -d -m 0755 -o root -g root /opt/aidenhq "$KROOT"
  tmp="$(mktemp -d "$KROOT/.new.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  # The user's repo is read by the user (upload-pack); root only receives and rehashes the objects.
  GIT_NO_REPLACE_OBJECTS=1 git clone -q --bare --no-local --upload-pack="runuser -u $user -- git upload-pack" "$checkout" "$tmp/k.git" \
    || die "can't clone $checkout for root's copy"
  mkdir -m 0755 "$tmp/tree"
  GIT_NO_REPLACE_OBJECTS=1 git --git-dir="$tmp/k.git" archive "$sha" | tar -x --no-same-owner --no-same-permissions -C "$tmp/tree" \
    || die "can't export $sha"
  chown -R root:root "$tmp/tree" && chmod -R u+rwX,go+rX,go-w "$tmp/tree"
  mv "$tmp/tree" "$KROOT/$sha" && rm -rf "$tmp"
  trap - EXIT
fi
export AIDENHQ_CHECKOUT="$checkout" AIDENHQ_USER="$user"
exec bash "$KROOT/$sha/ops/vm/setup.sh"
