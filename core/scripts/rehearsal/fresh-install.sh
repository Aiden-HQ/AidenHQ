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
# Env: AIDENHQ_DISTRO_REPO (default Aiden-HQ/aidenhq-distro), REHEARSAL_INSTALL_SH (restore: a local install.sh to use), REHEARSAL_USER (restore only: the legacy service user to create, default
# the backup's own, from MANIFEST runner_state), FRESH_TIMEOUT (seconds to wait for `good`, default 1500).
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
# track_phases <file>: runs beside install.sh (which blocks until the machine is good, so polling after it would only ever see `good`) and
# appends one "+Ns phase" line per distinct phase the updater's record passes through. Stopped by killing its pid.
track_phases() {
  local out="$1" t0 last="" p; t0=$(date +%s); : >"$out"
  while :; do
    p="$(status | jq -r .phase 2>/dev/null)"
    [ -n "$p" ] && [ "$p" != "$last" ] && { last="$p"; echo "+$(( $(date +%s) - t0 ))s $p" >>"$out"; }
    sleep 1
  done
}
redact() { sed -E 's/(token=)[^ &]+/\1<redacted>/g'; }
ready() { docker exec aidenhq-kernel-1 aidenhq ready >/dev/null 2>&1 && pass "kernel ready" || bad "kernel not ready"; }
link() { "$BIN" link 2>&1 | grep -q '^open ' && pass "a setup link is issued" || bad "no setup link"; }
# cdelta <before> <after>: the sets whose packet count rose. Both snapshots must hold the same counters, c_drop among them: a missing table
# (removed during the install) must read as a failure, never as nothing dropped. Returns 2 then.
cdelta() {
  local before="$1" after="$2"
  grep -q '^c_drop	' <<<"$before" && grep -q '^c_drop	' <<<"$after" || return 2
  [ "$(wc -l <<<"$before")" = "$(wc -l <<<"$after")" ] || return 2
  join -t "$(printf '\t')" <(sort <<<"$before") <(sort <<<"$after") | awk -F'\t' '$3 > $2 { printf "%s+%d ", $1, $3 - $2 }'
}

online() {
  local rel="${1:?online <core-release>}" irc url="https://github.com/$REPO/releases/download/$1/install.sh"
  [ -e /var/lib/aidenhq ] && { bad "this host already has AidenHQ data (a fresh VM is needed)"; done_; }
  bash "$NFT" apply open >/dev/null 2>&1 || info "no egress table (not applied): the VM is open anyway"
  curl -fsSL "$url" -o /root/install.sh && pass "downloaded $rel's own install.sh" || { bad "could not download $url"; done_; }
  track_phases /root/phases.txt & local tp=$!
  sh /root/install.sh --exposure local --no-tailscale --non-interactive 2>&1 | tail -15 | redact | sed 's/^/     /'
  irc=${PIPESTATUS[0]}; [ "$irc" = 0 ] && pass "install.sh exited 0" || bad "install.sh exited $irc"
  sleep 2; kill "$tp" 2>/dev/null; wait "$tp" 2>/dev/null
  while read -r l; do info "phase $l"; done </root/phases.txt
  info "phases seen: $(awk '{printf "%s ", $2}' /root/phases.txt)"
  [ "$irc" = 0 ] || done_   # a failed install never reaches good: waiting out FRESH_TIMEOUT would only delay (and interleave) the verdict
  wait_good "$rel" && { ready; link; }
  # The same release again: `aidenhq-updater update` refuses a release that is not newer (core/src/updater/run.ts), so the no-op is the
  # installer itself, which for the running release only re-verifies (core/src/updater/install.ts, "the same release only re-verifies").
  sh /root/install.sh --exposure local --no-tailscale --non-interactive 2>&1 | tail -3 | redact | sed 's/^/     /'; [ "${PIPESTATUS[0]}" = 0 ] && pass "re-running the release's install.sh is a no-op that ends good" || bad "re-running install.sh on the running release failed"
  [ "$(jq -r .phase <<<"$(status)")" = good ] && [ "$(jq -r .running <<<"$(status)")" = "$rel" ] && pass "still good, still $rel, after the no-op" || bad "not good or not $rel after the no-op"
  done_
}

wipe() {
  [ -x "$BIN" ] || { bad "no updater binary: nothing to wipe"; done_; }
  "$BIN" install --uninstall 2>&1 | tail -2 | sed 's/^/     /'
  docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1
  docker system prune -af --volumes >/dev/null 2>&1
  # An uninstall keeps the data and the vault: the gocryptfs mount (aidenhq-core-vault.service) pins /var/lib/aidenhq/secrets until it is
  # stopped, and docker.service Requires it (its drop-in), so docker goes down with it: images are removed first, docker is started again after.
  systemctl stop docker.service docker.socket aidenhq-core-vault.service aidenhq-kernel-updates.timer >/dev/null 2>&1
  mountpoint -q /var/lib/aidenhq/secrets && umount -l /var/lib/aidenhq/secrets
  rm -rf /var/lib/aidenhq /opt/aidenhq /run/aidenhq /etc/systemd/system/docker.service.d/aidenhq-core-vault.conf \
    /etc/systemd/system/aidenhq-core-vault.service /etc/systemd/system/aidenhq-kernel-updates.service /etc/systemd/system/aidenhq-kernel-updates.timer
  systemctl daemon-reload; systemctl start docker.service >/dev/null 2>&1
  [ -z "$(docker images -q)" ] && pass "no image left: the mirror install must load its own" || bad "images remain after the wipe"
  [ ! -e /var/lib/aidenhq ] && pass "no AidenHQ data or state left" || bad "/var/lib/aidenhq remains"
  command -v docker >/dev/null && systemctl is-active --quiet docker && pass "the host packages stay (docker active)" || bad "docker is not active after the wipe"
  done_
}

mirror() {
  local dir rel inst c0 c1 d rc irc
  dir="$(cd "${1:?mirror <mirror-dir>}" && pwd)" || exit 2
  rel="$(basename "$(ls "$dir"/core-*.json 2>/dev/null | head -1)" .json)"; [ -n "$rel" ] || { bad "$dir has no core-*.json"; done_; }
  inst="$dir/install.sh"; [ -r "$inst" ] || { bad "$dir has no install.sh"; done_; }
  [ -e /var/lib/aidenhq ] && { bad "AidenHQ data exists: run wipe first (a mirror installs a fresh host here)"; done_; }
  [ -z "$(docker images -q)" ] && pass "no image on the host before the mirror install" || bad "images are already on the host (run wipe)"
  info "install.sh sha256 $(sha256sum "$inst" | cut -d' ' -f1): compare with make-mirror.sh's printed value and the release page"
  bash "$NFT" apply offline >/dev/null && pass "egress is offline: nothing but local addresses, DNS and NTP leaves" || { bad "could not apply the offline table"; done_; }
  c0="$(bash "$NFT" counters)" && grep -q '^c_drop	' <<<"$c0" || { bad "no egress counters before the install"; done_; }
  # The installer's own words name a missing host package; the release's pins are installed with the host by the wipe's predecessor.
  track_phases /root/phases.txt & local tp=$!
  sh "$inst" --mirror "$dir" --exposure local --no-tailscale --non-interactive 2>&1 | tail -20 | redact | sed 's/^/     /'
  irc=${PIPESTATUS[0]}; [ "$irc" = 0 ] && pass "install.sh --mirror exited 0" || bad "install.sh --mirror exited $irc"
  sleep 2; kill "$tp" 2>/dev/null; wait "$tp" 2>/dev/null
  while read -r l; do info "phase $l"; done </root/phases.txt
  [ "$irc" = 0 ] || done_
  wait_good "$rel" && { ready; link; }
  c1="$(bash "$NFT" counters)" || c1=""
  d="$(cdelta "$c0" "$c1")"; rc=$?
  [ "$rc" = 0 ] || { bad "the egress counters could not be compared (the table was missing or changed during the install): the offline proof is void"; done_; }
  [ -z "$d" ] && pass "no connection attempt was dropped during the offline install" || bad "the offline install tried to leave the host (dropped: $d); dropped destinations: $(bash "$NFT" drops | head -5 | tr '\n' ' ')"
  bash "$NFT" refresh >/dev/null 2>&1 || true
  done_
}

restore() {
  # The lock before the dry run drops every flow opened before it, the ssh session that started this one included: the run carries
  # on without it (no SIGHUP, writes to the gone terminal ignored) and everything is also in the log.
  local log=/srv/rehearsal/fresh-restore.log; mkdir -p /srv/rehearsal; trap '' HUP PIPE
  exec > >(tee --output-error=warn -a "$log") 2>&1; info "also logged to $log (read it there if this session drops at the lock)"
  local bk rel svc pw
  bk="$(cd "${1:?restore <backup-dir> <core-release>}" && pwd)"; rel="${2:?restore <backup-dir> <core-release>}"
  [ -f "$bk/MANIFEST" ] || { bad "$bk is not an AidenHQ backup (no MANIFEST)"; done_; }
  [ -f "$bk/instance.bundle" ] && pass "the backup carries its instance repository" || info "the backup has no instance.bundle (install.sh --restore will need --legacy-release)"
  # The backup's own service user: legacy's restore.sh writes the runner state back to the absolute path the backup recorded
  # (MANIFEST runner_state, /home/<user>/...), so a restore under another user name cannot land it.
  svc="${REHEARSAL_USER:-$(sed -n 's#^runner_state=/home/\([^/]*\)/.*#\1#p' "$bk/MANIFEST")}"; svc="${svc:-aidenhq}"
  id -u "$svc" >/dev/null 2>&1 || useradd -m -s /bin/bash "$svc"
  IFS= read -r -s pw || true; [ -n "$pw" ] || { bad "PAPERCLIP_PASSWORD was not given on stdin"; done_; }
  bash "$NFT" apply open >/dev/null && pass "egress is open mode: vendors dropped and counted, builds allowed" || { bad "could not apply the open table"; done_; }
  # The carried sessions have no key in the fresh vault except WhatsApp's, which needs none: its (Meta's) and Telegram's published ranges
  # must be loaded and dropping before anything restored can start. A vendor outside those sets has no credential on this host at all.
  for set in v_meta4 v_telegram4; do nft list set inet rehearsal "$set" 2>/dev/null | grep -q 'elements' || { bad "the $set range set is empty: not restoring a session-bearing backup"; done_; }; done
  # REHEARSAL_INSTALL_SH: an installer change to prove before it is cut (the release's own copy otherwise).
  if [ -n "${REHEARSAL_INSTALL_SH:-}" ]; then { cp "$REHEARSAL_INSTALL_SH" /root/install.sh || { bad "could not copy $REHEARSAL_INSTALL_SH"; done_; }; info "install.sh from $REHEARSAL_INSTALL_SH, not $rel's"; }
  else curl -fsSL "https://github.com/$REPO/releases/download/$rel/install.sh" -o /root/install.sh || { bad "could not download $rel's install.sh"; done_; }; fi
  PAPERCLIP_PASSWORD="$pw" AIDENHQ_USER="$svc" sh /root/install.sh --restore "$bk" --exposure local --non-interactive 2>&1 | tail -25 | sed 's/^/     /'
  [ "${PIPESTATUS[0]}" = 0 ] && pass "install.sh --restore exited 0" || { bad "install.sh --restore exited ${PIPESTATUS[0]}"; done_; }
  pw=""
  # Paperclip: backup.sh leaves a running instance's database to its dump (restore.sh only prints a note). Import it into the restored
  # Paperclip and compare every table's row count with the counts the backup recorded; then apply, as the operator does after a restore.
  local home pc pg18 want got
  pg18=pgvector/pgvector:0.8.7-pg18-trixie@sha256:ab49524d18df7200b74ac9a475e1db6297fc1eb57da4c214c63d10ecc4b754fa
  home="$(getent passwd "$svc" | cut -d: -f6)/aidenhq"
  if [ -s "$bk/paperclip.dump" ] && [ -s "$bk/paperclip.counts" ]; then
    runuser -u "$svc" -- bash -c "cd '$home' && docker compose up -d --no-deps paperclip" >/dev/null 2>&1
    pc="$(docker ps -q --filter label=com.docker.compose.project=aidenhq --filter label=com.docker.compose.service=paperclip)"
    for _ in $(seq 90); do docker run --rm --network "container:$pc" -e PGPASSWORD=paperclip "$pg18" pg_isready -h 127.0.0.1 -p 54329 -U paperclip -d paperclip >/dev/null 2>&1 && break; sleep 2; done
    docker run --rm -i --network "container:$pc" -e PGPASSWORD=paperclip "$pg18" pg_restore -h 127.0.0.1 -p 54329 -U paperclip -d paperclip --clean --if-exists --no-owner --no-privileges --exit-on-error <"$bk/paperclip.dump" >/dev/null 2>&1 \
      && pass "Paperclip's dump imported" || bad "pg_restore of paperclip.dump failed"
    want="$(cat "$bk/paperclip.counts")"
    got="$(docker run --rm --network "container:$pc" -e PGPASSWORD=paperclip "$pg18" psql -h 127.0.0.1 -p 54329 -U paperclip -d paperclip -At -F ' ' -v ON_ERROR_STOP=1 -c "select table_schema || '.' || table_name, (xpath('/row/c/text()', query_to_xml('select count(*) c from ' || quote_ident(table_schema) || '.' || quote_ident(table_name), false, true, '')))[1]::text from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog','information_schema') order by 1" 2>&1)"
    [ -n "$got" ] && [ "$got" = "$want" ] && pass "every Paperclip table has the backup's row count ($(wc -l <<<"$want") tables)" || bad "Paperclip's row counts differ from the backup's: $(diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") | head -5 | tr '\n' ' ')"
    # The user's systemd (aidenhq-apply runs as a user unit) needs its runtime dir; the apply's own output is kept in the log.
    runuser -u "$svc" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$svc")" bash -c "cd '$home' && ops/aidenhq-apply --wait --force" 2>&1 | tail -5 | sed 's/^/     /'
    [ "${PIPESTATUS[0]}" = 0 ] && pass "apply after the Paperclip import succeeded" || bad "apply after the Paperclip import failed"
  else
    bad "the backup has no paperclip.dump and paperclip.counts: take it with legacy-backup.sh, or Paperclip's tasks are not part of this restore"
  fi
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
