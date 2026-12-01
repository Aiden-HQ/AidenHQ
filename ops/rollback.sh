#!/usr/bin/env bash
# Roll this host back to apply generation <n> (spec §6.4.1): its product and instance shas, plus, for each module whose data
# is newer than generation n declared (its .data_version marker above n's data_version), that module's earliest snapshot
# taken after n. Other modules keep their data. A snapshot it needs that was pruned refuses. The rollback is
# `ops/apply-config.sh --generation <n>`, under the host's apply lock; --plan only prints what it would do.
#   ops/rollback.sh <n> [--plan]
set -euo pipefail
self="$(readlink -f "${BASH_SOURCE[0]}")"
cd "$(dirname "$self")/.."
# The apply it starts is the instance user's: it reads that user's HOME, writes their ~/.config/systemd/user and drives
# `systemctl --user`, none of which root's own session has (the failed-revert alert names `sudo ops/rollback.sh <n>`). Run
# as root, the script hands itself to that user: SUDO_USER when sudo came from their shell, else the owner of the instance
# checkout .env names, else this checkout's owner. A host without runuser (util-linux, which ops/setup.sh installs) stops
# and says who to run it as rather than running the apply under root.
if [ "$(id -u)" = 0 ]; then
  # The instance user owns the instance checkout (ops/setup.sh makes it as AIDENHQ_USER), and .env names where it is: it is
  # resolved from that, not from SUDO_USER, so an admin who installed with a separate service account and runs `sudo` from
  # their own account still lands on the service account. This checkout's owner is the next answer; the sudo caller
  # (SUDO_USER), the last. A candidate is used only when it is a non-root user with a home (root's session cannot drive the
  # instance user's units), and when none is, the script refuses rather than apply as root.
  cand=()
  if [ -f .env ]; then
    d="$(sed -n "s/^AIDENHQ_INSTANCE_DIR=[\"']\{0,1\}\([^\"' ]*\).*/\1/p" .env | tail -1)"
    [ -z "$d" ] || cand+=("$(stat -c %U "$d" 2>/dev/null || true)")
  fi
  cand+=("$(stat -c %U . 2>/dev/null || true)" "${SUDO_USER:-}")
  u="" h=""
  for c in "${cand[@]}"; do
    [ -n "$c" ] && [ "$c" != root ] || continue
    h="$(getent passwd "$c" 2>/dev/null | cut -d: -f6 || true)"
    [ -n "$h" ] && { u="$c"; break; }
  done
  [ -n "$u" ] \
    || { echo "rollback: run this as the host's AidenHQ user, not root: 'sudo -u <that user> ops/rollback.sh $*' (the instance checkout and .env name no user here)" >&2; exit 1; }
  command -v runuser >/dev/null || { echo "rollback: run this as $u, not root (runuser is missing)" >&2; exit 1; }
  # Root never runs a modified checkout: the script above was already read from it, so the checkout must be exactly its
  # committed tree (setup's root steps use a verified root-owned export instead; rollback.sh does no root step beyond this
  # hand-over, and a dirty tree could hold anything). The check runs as the user who owns the tree, not root: root's own git
  # refuses a checkout owned by another user ("dubious ownership") and would fail open on an empty result. It fails closed:
  # a git that errors, or a tracked change, both stop the hand-over. Untracked files are allowed: this script reads none.
  st=""; st="$(runuser -u "$u" -- git -C "$(pwd)" status --porcelain --untracked-files=no 2>/dev/null)" \
    || { echo "rollback: refusing to run as root: git could not read this checkout's state as $u; commit or stash any change, or run it as the instance user: sudo -u $u ops/rollback.sh $*" >&2; exit 1; }
  [ -z "$st" ] \
    || { echo "rollback: refusing to run a checkout with local changes as root; commit or stash them, or run it as the instance user: sudo -u $u ops/rollback.sh $*" >&2; exit 1; }
  exec runuser -u "$u" -- env HOME="$h" XDG_RUNTIME_DIR="/run/user/$(id -u "$u")" bash "$self" "$@"
fi
n="${1:-}"
[[ "$n" =~ ^[0-9]+$ ]] && { [ $# -eq 1 ] || { [ $# -eq 2 ] && [ "$2" = --plan ]; }; } || { echo "usage: ops/rollback.sh <generation> [--plan]" >&2; exit 2; }
set -a; [ -f .env ] && . ./.env; set +a
. ops/lib/generations.sh
product="$(genGet "$n" product)"; instance="$(genGet "$n" instance)"
[ -n "$product" ] || { echo "refusing: no generation $n in $GEN_FILE" >&2; exit 1; }
echo "generation $n: product $product, instance $instance"
plan="$(genJs plan "$n" "$(genDataDir)")"
if [ -z "$plan" ]; then echo "  no module data to restore"
else while read -r m k at _; do echo "  $m: data back to $at (the snapshot before generation $k)"; done <<< "$plan"; fi
[ "${2:-}" = --plan ] && exit 0
exec ops/apply-config.sh --generation "$n"
