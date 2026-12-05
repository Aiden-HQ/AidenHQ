#!/usr/bin/env bash
# Root's runner for an apply's host-provisioning request (aidenhq-host-setup.service). The instance user's checkout is data:
# this exports the commit it is on into root's own copy (/opt/aidenhq/kernel/<sha>, the same export ops/setup.sh makes) and
# runs ops/vm/setup.sh from there, never from a tree the instance user can write. The generated files setup reads are still
# read from the user's checkout (AIDENHQ_CHECKOUT), data only.
#
# Order matters: the request is read and the commit is checked against the product's main BEFORE anything from the
# generation runs, so a commit the instance account picked locally (and a hash it computed to match) is refused, and the
# hash script is only executed from a commit that is merged product code.
set -euo pipefail
die() { echo "aidenhq-host-setup: $*" >&2; exit 2; }
checkout="${AIDENHQ_CHECKOUT:?AIDENHQ_CHECKOUT not set (the applied product checkout)}"
user="${AIDENHQ_USER:?AIDENHQ_USER not set (the instance user)}"
[ -d "$checkout/.git" ] || die "no git checkout at $checkout"
KROOT=/opt/aidenhq/kernel
marker="$(getent passwd "$user" | cut -d: -f6)/.config/aidenhq-host-setup.hash"
# The request is the marker the instance user writes: read it AS that user, accept only a bounded hash, and never echo what
# was read. A marker that is a symlink to a root-only file (or any other text) is thus neither followed as root nor quoted
# into the journal, which the instance user can read.
request="$(runuser -u "$user" -- head -c 65 "$marker" 2>/dev/null | tr -d '[:space:]' || true)"
[ -z "$request" ] || [[ "$request" =~ ^[0-9a-f]{64}$ ]] || die "the marker does not hold a provisioning hash; the next apply's request runs it"
# The applied generation: the checkout's commit, read as the instance user exactly as ops/setup.sh reads it, exported and
# rehashed into root's own copy. Root never runs code from the user's tree, only from the root-owned export.
sha="$(runuser -u "$user" -- git -C "$checkout" rev-parse HEAD 2>/dev/null)" || die "can't read the checkout's commit ($checkout)"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "the request's commit is not a full sha"
# The setup lock, held for the whole run: it is what the prunes take, so a concurrent run cannot remove the export this
# one selects, publishes or executes under it. It sits directly under /run, which only root writes (/run/lock is
# world-writable: an unprivileged account could claim the name there before the first provisioning run). The unit's own
# timeout bounds a wait on a run that never finishes.
exec 9>>/run/aidenhq-setup.lock
flock -w 1200 9 || die "an ops/setup.sh run held the setup lock for 20 minutes; the next trigger runs this"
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
# The code that will run as root must be product code: the request hash only ties the marker to this generation, so without
# this an instance account that can move its own checkout could pick a local commit and a matching hash. Verified against
# the product's own repository over https into root's clone (blobless: only commits and trees are needed to decide
# ancestry), never against the user's tree; or trusted as a known-good apply record, the commit setup last provisioned in
# root's /etc/default file, so a rollback to it converges after a reboot. Offline, with neither, it refuses; the unit
# retries at boot.
PRODUCT_GIT="$(dirname "$KROOT")/product.git"
applied="$(sed -n 's/^AIDENHQ_HOST_SETUP_APPLIED=//p' /etc/default/aidenhq-host-setup 2>/dev/null | tail -1 | tr -d '[:space:]' || true)"
trusted=0
[ -n "$applied" ] && [ "$applied" = "$sha" ] && trusted=1
if [ "$trusted" = 0 ]; then
  install -d -m 0755 -o root -g root "$(dirname "$PRODUCT_GIT")"
  [ -d "$PRODUCT_GIT" ] || git init -q --bare "$PRODUCT_GIT"
  if git -C "$PRODUCT_GIT" fetch -q --no-tags --filter=blob:none \
       https://github.com/Aiden-HQ/AidenHQ 'refs/heads/main:refs/heads/main' 2>/dev/null \
     && git -C "$PRODUCT_GIT" cat-file -e "$sha^{commit}" 2>/dev/null \
     && git -C "$PRODUCT_GIT" merge-base --is-ancestor "$sha" refs/heads/main 2>/dev/null; then trusted=1; fi
fi
[ "$trusted" = 1 ] || die "the checkout is at $sha, which the product's main does not carry and setup has not applied; refusing to run its setup as root"
# Only code the check above trusted is sourced: superseded exports are full checkouts (keep the one this run will execute,
# the applied record and a concurrent run's staging). The setup lock above is held for the whole run, so no concurrent prune
# removes this run's export.
if [ -f "$KROOT/$sha/ops/lib/kernel-exports.sh" ]; then
  # shellcheck disable=SC1090,SC1091
  . "$KROOT/$sha/ops/lib/kernel-exports.sh"
  AIDENHQ_SETUP_LOCKED=1 prune_kernel_exports "$KROOT/$sha"
fi
# The hash of the provisioning inputs, computed from root's copy by the generation's own script: the same values apply hashed
# (apply runs this script from its own tree), and it is merged product code by the check above. The mode and the front door
# are this generation's desired ones: the temporary `local` firewall a public host ran before its Caddy was compiled is
# never what is hashed, so the apply that compiles the front door still matches and opens 443 and 8446. Read as the instance
# user, and never quoted back: config/exposure is in the user's tree, and a symlink to a root-only file must not be followed
# or its bytes put in the journal (which the user can read).
exposure="$(runuser -u "$user" -- head -c 32 "$checkout/config/exposure" 2>/dev/null | tr -d '[:space:]' || true)"
[ -n "$exposure" ] || exposure="${AIDENHQ_EXPOSURE:-}"     # apply's fallback for a product that predates config/exposure
[ -n "$exposure" ] || exposure=tailscale
case "$exposure" in public|tailscale|cloudflare|local) ;; *) die "the generation's config/exposure does not name a mode (public, tailscale, cloudflare, local); the next apply's request runs it" ;; esac
caddy=0; grep -qx '  caddy:' "$checkout/compose.modules.yaml" 2>/dev/null && caddy=1
hash="$(bash "$KROOT/$sha/ops/vm/host-setup-hash.sh" "$user" "$exposure" "${AIDENHQ_NO_TAILSCALE:-0}" "$caddy")" \
  || die "the request hash could not be computed from $KROOT/$sha"
[ -n "$request" ] || die "the marker holds no request; the next apply's request runs it"
[ "$request" = "$hash" ] || die "the checkout is at $sha, not the generation that asked; the next apply's request runs it"
# One snapshot of the provisioning inputs for the whole run: setup reads the mode and the door from here, not from a tree a
# later apply can move under it, so the firewall it installs and the done hash it records are the ones this request named.
export AIDENHQ_CHECKOUT="$checkout" AIDENHQ_USER="$user" AIDENHQ_EXPOSURE="$exposure" AIDENHQ_CADDY="$caddy"
# The verified commit, for setup's record: a later apply moving the checkout mid-run must not make the host record a commit
# it never ran.
# AIDENHQ_SETUP_LOCKED: this run holds the setup lock above, so the prune node setup reads it as held and does not wait.
export AIDENHQ_HOST_SETUP_SHA="$sha" AIDENHQ_AUTOMATIC=1 AIDENHQ_SETUP_LOCKED=1
bash "$KROOT/$sha/ops/vm/setup.sh"
# A newer request written while setup was installing would otherwise wait for the next apply or boot: the path unit's watch
# starts after that change and a marker that already holds it is not a change. Ask for one more run; its ExecCondition skips
# it when the marker already holds what this run finished, so this normally does nothing. Never exit non-zero for that: the
# provisioning itself succeeded.
now="$(runuser -u "$user" -- head -c 65 "$marker" 2>/dev/null | tr -d '[:space:]' || true)"
[ -z "$now" ] || [ "$now" = "$request" ] || systemctl --no-block restart aidenhq-host-setup.service || true
exit 0
