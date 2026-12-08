#!/usr/bin/env bash
# The install-side rehearsal checks, on a FRESH VM (Ubuntu 24.04, nothing of AidenHQ on it; not the restored cutover VM), as root.
# Each step prints PASS, FAIL or INFO (counts and states only); exit 1 on a FAIL.
#   fresh-install.sh online  <core-release>          the release's own published install.sh over the network, with egress OPEN: the
#                                                    updater's state machine from nothing to `good` (every phase recorded), the kernel
#                                                    ready, a setup link, then `update <same release>` as a no-op
#   fresh-install.sh wipe                            between the two: uninstall and delete everything AidenHQ made (its data, its images,
#                                                    its networks); the pinned host packages stay, as the offline install needs them
#   fresh-install.sh mirror  <mirror-dir>            the offline mirror install (INSTALL.md "New core": build the directory with
#                                                    core/make-mirror.sh and copy it here): egress is cut to nothing, even GitHub and
#                                                    ghcr.io, and the release's own install.sh --mirror must reach `good` with no dropped attempt
#   fresh-install.sh restore <backup-dir> <core-release>   a REAL legacy backup (scripts/backup.sh, format 3, taken on the restored
#                                                    legacy VM) restored by the release's install.sh --restore onto this fresh host, then the
#                                                    cutover dry run against it. PAPERCLIP_PASSWORD (the old vault's paperclip_owner_password)
#                                                    is read from stdin, never argv. Vendors stay dropped: egress is `open` mode (builds work;
#                                                    Telegram, Meta and every vendor API are dropped and counted) so a carried session
#                                                    can never connect
# Env: AIDENHQ_DISTRO_REPO (default Aiden-HQ/aidenhq-distro), REHEARSAL_USER (restore only: the legacy service user to create, default
# aidenhq), FRESH_TIMEOUT (seconds to wait for `good`, default 1500).
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
NFT="${REHEARSAL_NFT:-/root/nft-rehearsal.sh}"; [ -r "$NFT" ] || NFT="$here/nft-rehearsal.sh"
REPO="${AIDENHQ_DISTRO_REPO:-Aiden-HQ/aidenhq-distro}"; BIN=/usr/local/lib/aidenhq/aidenhq-updater; WAIT="${FRESH_TIMEOUT:-1500}"
fail=0; pass() { echo "PASS $*"; }; bad() { echo "FAIL $*"; fail=1; }; info() { echo "INFO $*"; }
done_() { [ "$fail" = 0 ] && echo "fresh-install: all PASS" || echo "fresh-install: FAIL above"; exit "$fail"; }
status() { "$BIN" status 2>/dev/null; }

# wait_good <release>: polls the updater's own record; every distinct phase it passes through is listed (the state machine's path).
wait_good() {
  local rel="$1" t0 now phase last="" seen="" running
  t0=$(date +%s)
  while :; do
    now=$(date +%s); [ $((now - t0)) -le "$WAIT" ] || { bad "$rel did not reach good within ${WAIT}s (phase ${last:-none})"; return 1; }
    local s; s="$(status)" || { sleep 5; continue; }
    phase="$(jq -r .phase <<<"$s" 2>/dev/null)"; running="$(jq -r '.running // empty' <<<"$s" 2>/dev/null)"
    if [ "$phase" != "$last" ] && [ -n "$phase" ]; then seen="$seen $phase"; last="$phase"; info "+$((now - t0))s phase $phase"; fi
    case "$phase" in
      good) [ "$running" = "$rel" ] && { pass "state machine: $rel running, phases:$seen"; return 0; } ;;
      failed|failed_forward|failed_hard) bad "state machine ended $phase: $(jq -c '.alerts' <<<"$s" | cut -c1-300)"; return 1 ;;
    esac
    sleep 5
  done
}
ready() { docker exec aidenhq-kernel-1 aidenhq ready >/dev/null 2>&1 && pass "kernel ready" || bad "kernel not ready"; }
link() { "$BIN" link 2>&1 | grep -q '^open ' && pass "a setup link is issued" || bad "no setup link"; }
cdelta() { # counters before and after; prints the sets that moved
  local before="$1" after="$2"; join -t "$(printf '\t')" <(sort <<<"$before") <(sort <<<"$after") | awk -F'\t' '$3 > $2 { printf "%s+%d ", $1, $3 - $2 }'
}

online() {
  local rel="${1:?online <core-release>}" url="https://github.com/$REPO/releases/download/$1/install.sh"
  [ -e /var/lib/aidenhq ] && { bad "this host already has AidenHQ data (a fresh VM is needed)"; done_; }
  bash "$NFT" apply open >/dev/null 2>&1 || info "no egress table (not applied): the VM is open anyway"
  curl -fsSL "$url" -o /root/install.sh && pass "downloaded $rel's own install.sh" || { bad "could not download $url"; done_; }
  sh /root/install.sh --exposure local --no-tailscale --non-interactive 2>&1 | tail -15 | sed 's/^/     /'
  [ "${PIPESTATUS[0]}" = 0 ] && pass "install.sh exited 0" || bad "install.sh exited ${PIPESTATUS[0]}"
  wait_good "$rel" && { ready; link; }
  # The same release again: re-verifies, changes nothing.
  "$BIN" update "$rel" 2>&1 | tail -2 | sed 's/^/     /'; [ "${PIPESTATUS[0]}" = 0 ] && pass "update of the running release is a no-op that ends good" || bad "update of the running release failed"
  [ "$(jq -r .phase <<<"$(status)")" = good ] && pass "still good after the no-op update" || bad "not good after the no-op update"
  done_
}

wipe() {
  [ -x "$BIN" ] || { bad "no updater binary: nothing to wipe"; done_; }
  "$BIN" install --uninstall 2>&1 | tail -2 | sed 's/^/     /'
  docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1
  docker system prune -af --volumes >/dev/null 2>&1
  rm -rf /var/lib/aidenhq /opt/aidenhq /run/aidenhq
  [ -z "$(docker images -q)" ] && pass "no image left: the mirror install must load its own" || bad "images remain after the wipe"
  [ ! -e /var/lib/aidenhq ] && pass "no AidenHQ data or state left" || bad "/var/lib/aidenhq remains"
  command -v docker >/dev/null && systemctl is-active --quiet docker && pass "the host packages stay (docker active)" || bad "docker is not active after the wipe"
  done_
}

mirror() {
  local dir rel inst c0 c1 d
  dir="$(cd "${1:?mirror <mirror-dir>}" && pwd)" || exit 2
  rel="$(basename "$(ls "$dir"/core-*.json 2>/dev/null | head -1)" .json)"; [ -n "$rel" ] || { bad "$dir has no core-*.json"; done_; }
  inst="$dir/install.sh"; [ -r "$inst" ] || { bad "$dir has no install.sh"; done_; }
  [ -e /var/lib/aidenhq ] && { bad "AidenHQ data exists: run wipe first (a mirror installs a fresh host here)"; done_; }
  [ -z "$(docker images -q)" ] && pass "no image on the host before the mirror install" || bad "images are already on the host (run wipe)"
  info "install.sh sha256 $(sha256sum "$inst" | cut -d' ' -f1): compare with make-mirror.sh's printed value and the release page"
  bash "$NFT" apply offline >/dev/null && pass "egress is offline: nothing but local addresses, DNS and NTP leaves" || { bad "could not apply the offline table"; done_; }
  c0="$(bash "$NFT" counters)"
  # The installer's own words name a missing host package; the release's pins are installed with the host by the wipe's predecessor.
  sh "$inst" --mirror "$dir" --exposure local --no-tailscale --non-interactive 2>&1 | tail -20 | sed 's/^/     /'
  [ "${PIPESTATUS[0]}" = 0 ] && pass "install.sh --mirror exited 0" || bad "install.sh --mirror exited ${PIPESTATUS[0]}"
  wait_good "$rel" && { ready; link; }
  c1="$(bash "$NFT" counters)"; d="$(cdelta "$c0" "$c1")"
  [ -z "$d" ] && pass "no connection attempt was dropped during the offline install" || bad "the offline install tried to leave the host (dropped: $d); dropped destinations: $(bash "$NFT" drops | head -5 | tr '\n' ' ')"
  bash "$NFT" refresh >/dev/null 2>&1 || true
  done_
}

restore() {
  local bk rel svc pw
  bk="$(cd "${1:?restore <backup-dir> <core-release>}" && pwd)"; rel="${2:?restore <backup-dir> <core-release>}"
  [ -f "$bk/MANIFEST" ] || { bad "$bk is not an AidenHQ backup (no MANIFEST)"; done_; }
  [ -f "$bk/instance.bundle" ] && pass "the backup carries its instance repository" || info "the backup has no instance.bundle (install.sh --restore will need --legacy-release)"
  svc="${REHEARSAL_USER:-aidenhq}"; id -u "$svc" >/dev/null 2>&1 || useradd -m -s /bin/bash "$svc"
  IFS= read -r -s pw || true; [ -n "$pw" ] || { bad "PAPERCLIP_PASSWORD was not given on stdin"; done_; }
  bash "$NFT" apply open >/dev/null && pass "egress is open mode: vendors dropped and counted, builds allowed" || { bad "could not apply the open table"; done_; }
  # The carried sessions have no key in the fresh vault except WhatsApp's, which needs none: its (Meta's) and Telegram's published ranges
  # must be loaded and dropping before anything restored can start. A vendor outside those sets has no credential on this host at all.
  for set in v_meta4 v_telegram4; do nft list set inet rehearsal "$set" 2>/dev/null | grep -q 'elements' || { bad "the $set range set is empty: not restoring a session-bearing backup"; done_; }; done
  curl -fsSL "https://github.com/$REPO/releases/download/$rel/install.sh" -o /root/install.sh || { bad "could not download $rel's install.sh"; done_; }
  PAPERCLIP_PASSWORD="$pw" AIDENHQ_USER="$svc" sh /root/install.sh --restore "$bk" --exposure local --non-interactive 2>&1 | tail -25 | sed 's/^/     /'
  [ "${PIPESTATUS[0]}" = 0 ] && pass "install.sh --restore exited 0" || { bad "install.sh --restore exited ${PIPESTATUS[0]}"; done_; }
  pw=""
  runuser -u "$svc" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$svc")" systemctl --user is-active aidenhq-kernel >/dev/null && pass "the restored legacy kernel is active" || bad "the restored legacy kernel is not active"
  curl -fsS -o /dev/null --max-time 15 http://127.0.0.1:3121/ && pass "the restored legacy board answers" || bad "the restored legacy board does not answer on 3121"
  info "vendor attempts (dropped): $(bash "$NFT" counters | grep -v -w 0 | tr '\n' ' ')"
  # The cutover's own dry run reads this restored instance: the restore is only real if the next step can use it.
  bash "$NFT" apply lock >/dev/null || { bad "could not lock egress for the dry run"; done_; }
  bash "$here/cutover-run.sh" dry "$rel" 2>&1 | tail -15 | sed 's/^/     /'
  [ "${PIPESTATUS[0]}" = 0 ] && pass "the cutover dry run reads the restored instance" || bad "the cutover dry run failed on the restored instance"
  done_
}

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 2; }
case "${1:-}" in
  online) shift; online "$@" ;;
  wipe) wipe ;;
  mirror) shift; mirror "$@" ;;
  restore) shift; restore "$@" ;;
  *) echo "usage: fresh-install.sh online <core-release> | wipe | mirror <dir> | restore <backup-dir> <core-release>" >&2; exit 2 ;;
esac
