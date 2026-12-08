#!/usr/bin/env bash
# Runs as root ON THE REHEARSAL VM: the cutover verb with its phase clock, and the rollback drill (plan Task 11 scenario 5).
#   cutover-run.sh dry  <release>                   aidenhq-updater cutover --dry-run (read only)
#   cutover-run.sh run  <release> <owner email>     the cutover to its end; prints each phase's seconds and the freeze window
#   cutover-run.sh drill <release> <owner email>    the cutover, SIGKILLed once cutover.json reads `verified` (a crash in the
#                                                   step before the commit point), then `--rollback`; then checks legacy serves
# The verb's own state is /var/lib/aidenhq/updater/cutover.json; this script only reads it. Logs: /srv/rehearsal/cutover-*.log
set -euo pipefail
MODE="${1:?dry|run|drill}"; REL="${2:?release (core-...)}"; OWNER="${3:-}"
REHEARSAL_USER="${REHEARSAL_USER:-$(ls -d /home/*/aidenhq 2>/dev/null | head -1 | cut -d/ -f3)}"; : "${REHEARSAL_USER:?no /home/<user>/aidenhq: set REHEARSAL_USER to the legacy service user}"
U=$REHEARSAL_USER; BIN=/usr/local/lib/aidenhq/aidenhq-updater; ROOT=/home/$U/aidenhq; STATE=/var/lib/aidenhq/updater/cutover.json
mkdir -p /srv/rehearsal
LOG=/srv/rehearsal/cutover-$MODE-$(date +%H%M%S).log
NFT="${REHEARSAL_NFT:-/root/nft-rehearsal.sh}"; [ -r "$NFT" ] || NFT="$(cd "$(dirname "$0")" && pwd)/nft-rehearsal.sh"
bash "$NFT" locked || { echo "egress is not LOCKED: refusing to run the cutover on restored data" >&2; exit 1; }
phase() { [ -f "$STATE" ] && jq -r .phase "$STATE" 2>/dev/null || echo none; }
if [ "$MODE" = dry ]; then "$BIN" cutover --legacy-root "$ROOT" --release "$REL" --dry-run 2>&1 | tee "$LOG"; exit "${PIPESTATUS[0]}"; fi
[ -n "$OWNER" ] || { echo "owner email needed" >&2; exit 2; }
"$BIN" cutover --legacy-root "$ROOT" --release "$REL" --owner "$OWNER" >"$LOG" 2>&1 &
pid=$!
declare -A at=(); last=""; t0=$(date +%s); killed=0
while kill -0 "$pid" 2>/dev/null; do
  p="$(phase)"
  if [ "$p" != "$last" ]; then at[$p]=$(date +%s); echo "$(date -u +%H:%M:%S) +$(( at[$p] - t0 ))s phase $p"; last="$p"; fi
  if [ "$MODE" = drill ] && [ "$p" = verified ]; then
    kill -9 "$pid"; wait "$pid" 2>/dev/null || true
    # The kill must land before the commit point: a run that reached `reopening` cannot roll back, and this attempt is spent.
    [ "$(phase)" = verified ] || { echo "drill: the verb passed verified before the kill (now $(phase)): no rollback is possible; report it" >&2; exit 1; }
    echo "drill: SIGKILL in verified"; killed=1; break
  fi
  sleep 0.5
done
wait "$pid" 2>/dev/null && rc=0 || rc=$?
end=$(date +%s)
if [ "$MODE" = drill ]; then
  bad=0
  # A verb that failed before `verified` rolled itself back: the rollback checks below still run, but the crash was never drilled.
  [ "$killed" = 1 ] || { echo "FAIL drill: the verb ended at $(phase) before verified, so the SIGKILL was never sent (read $LOG)"; bad=1; }
  echo "drill: legacy frozen? $("$ROOT/ops/aidenhq-freeze" status 2>/dev/null || echo unknown)"
  # A failed rollback is reported with every check below, never ended by set -e.
  set +e; "$BIN" cutover --legacy-root "$ROOT" --release "$REL" --rollback 2>&1 | tee -a "$LOG"; rb=${PIPESTATUS[0]}; set -e
  [ "$rb" = 0 ] || { echo "FAIL the rollback verb exited $rb"; bad=1; }
  echo "after rollback: phase $(phase), why: $(jq -r .why "$STATE")"
  [ "$(phase)" = rolled_back ] || { echo "FAIL phase is $(phase), not rolled_back"; bad=1; }
  # Legacy serves again, with no hand step: its kernel unit, the freeze lifted, the warehouse writable, the new core stopped.
  [ "$(runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$U")" systemctl --user is-active aidenhq-kernel)" = active ] || { echo "FAIL the legacy kernel is not active"; bad=1; }
  fz="$("$ROOT/ops/aidenhq-freeze" status 2>&1)" || { echo "FAIL the freeze status could not be read: $fz"; bad=1; }; echo "freeze: $fz"
  [ "$(jq -r '.frozen' <<<"$fz" 2>/dev/null)" = false ] || { echo "FAIL legacy is not unfrozen (.frozen is not false)"; bad=1; }
  ro="$(docker exec app-warehouse-postgres-1 sh -c 'psql -U warehouse -d warehouse -tAc "show default_transaction_read_only"' 2>&1 || true)"
  [ "$ro" = off ] && echo "warehouse writable" || { echo "FAIL warehouse default_transaction_read_only is '$ro'"; bad=1; }
  if docker ps --filter label=com.docker.compose.project=aidenhq --format '{{.Names}}' | grep -qE '^aidenhq-(postgres|kernel)-1$'; then echo "FAIL: new core still running"; bad=1; else echo "new core stopped"; fi
  curl -fsS -o /dev/null --max-time 15 http://127.0.0.1:3121/ && echo "legacy board answers" || { echo "FAIL the legacy board does not answer"; bad=1; }
  # Paperclip boots writing, so it stays up only once its read-only default is gone: up to 60 s to answer, then 30 s answering on every
  # poll, running, with no restart.
  pcok() { [ "$(docker inspect -f '{{.State.Status}}' aidenhq-paperclip-1 2>/dev/null)" = running ] && curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3100/api/health; }
  pcr() { docker inspect -f '{{.RestartCount}}' aidenhq-paperclip-1 2>/dev/null || echo gone; }
  t=$(( $(date +%s) + 60 )); until pcok || [ "$(date +%s)" -ge "$t" ]; do sleep 2; done
  if pcok; then
    r0="$(pcr)"; steady=1; t=$(( $(date +%s) + 30 ))
    while [ "$(date +%s)" -lt "$t" ]; do pcok && [ "$(pcr)" = "$r0" ] || { steady=0; break; }; sleep 2; done
    [ "$steady" = 1 ] && { pcok && [ "$(pcr)" = "$r0" ] || steady=0; }
    [ "$steady" = 1 ] && echo "legacy Paperclip answers, steady for 30 s (restarts $r0)" || { echo "FAIL legacy Paperclip stopped answering or restarted within 30 s (restarts $r0 -> $(pcr))"; bad=1; }
  else echo "FAIL legacy Paperclip does not answer within 60 s (status $(docker inspect -f '{{.State.Status}}' aidenhq-paperclip-1 2>&1), restarts $(pcr))"; bad=1; fi
  exit "$bad"
fi
echo "end: $(phase) after $(( end - t0 ))s; why: $(jq -r '.why // "none"' "$STATE")"
for p in checked installed precopied frozen imported ingress_stopped verified reopening good; do
  [ -n "${at[$p]:-}" ] && echo "  $p started +$(( at[$p] - t0 ))s"
done
# Writers frozen: from entering `frozen` (aidenhq-freeze on) to the new core open (`good` recorded after /ready). A final phase the
# poll missed (the verb exited between two reads) counts from the end of the run.
[ -n "${at[good]:-}" ] || { [ "$(phase)" = good ] && at[good]=$end; }
if [ -z "${at[frozen]:-}" ] || [ -z "${at[good]:-}" ]; then echo "FAIL the freeze window could not be established from the polled phases (frozen: ${at[frozen]:-missed}, good: ${at[good]:-missed})"; exit 1; fi
if [ -n "${at[frozen]:-}" ] && [ -n "${at[good]:-}" ]; then
  f=$(( at[good] - at[frozen] )); echo "writers frozen: ${f}s ($(( f / 60 )) min) — pass <= 600 s, fail > 1800 s"
  jq -n --argjson f "${at[frozen]}" --argjson g "${at[good]}" '{frozen:$f,good:$g}' >/srv/rehearsal/freeze-window.json   # epoch seconds: scenario.sh check reads it
  [ "$f" -le 1800 ] || { echo "FAIL writers were frozen over 1800 s"; exit 1; }
fi
[ "$rc" = 0 ] && [ "$(phase)" = good ] || { echo "FAIL the cutover verb exited $rc and ended $(phase), not good"; exit 1; }
