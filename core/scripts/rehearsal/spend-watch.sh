#!/usr/bin/env bash
# Rehearsal spend guard: stops the fleet past a cap (default $60) of rehearsal spend on the eval key. Root on the VM; not a unit, so
# start it again after every boot (nohup bash spend-watch.sh <cap> &; `<cap> reset` only for a new rehearsal).
# Reads the eval key from the rehearsal vault (openrouter_key holds it there), polls OpenRouter's /key every 60 s,
# logs usage to /srv/rehearsal/spend.log, and past baseline + CAP stops legacy (kernel, computers, compose) and the new core.
set -uo pipefail
U="${REHEARSAL_USER:-$(ls -d /home/*/aidenhq 2>/dev/null | head -1 | cut -d/ -f3)}"; [ -n "$U" ] || { echo "no /home/<user>/aidenhq: set REHEARSAL_USER" >&2; exit 1; }
CAP="${1:-60}"; H=/home/$U; LOG=/srv/rehearsal/spend.log; BASEF=/srv/rehearsal/spend.baseline; base=""
# The baseline is the rehearsal's, kept across restarts (a reboot must not reset the cap); `reset` as the second argument starts a new one.
[ "${2:-}" = reset ] && rm -f "$BASEF"
[ ! -s "$BASEF" ] || base="$(cat "$BASEF")"
usage() { local k; k="$(cat "$H/.config/aidenhq/openrouter_key" 2>/dev/null | tr -d '\n')"; [[ "$k" == sk-or-* ]] || return 1
  curl -fsS -m 20 -H "Authorization: Bearer $k" https://openrouter.ai/api/v1/key | jq -r .data.usage; }
while :; do
  u="$(usage 2>/dev/null)" || { sleep 60; continue; }
  [ -n "$base" ] || { base="$u"; echo "$base" >"$BASEF"; echo "$(date -u +%T) baseline $base cap +$CAP" >>"$LOG"; }
  d="$(awk -v a="$u" -v b="$base" 'BEGIN{printf "%.2f", a-b}')"
  echo "$(date -u +%T) usage $u spent $d" >>"$LOG"
  if awk -v d="$d" -v c="$CAP" 'BEGIN{exit !(d>c)}'; then
    echo "$(date -u +%T) CAP HIT: stopping the fleet" >>"$LOG"
    runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$U")" systemctl --user stop aidenhq-kernel aidenhq-computers
    docker ps -q | xargs -r docker stop >/dev/null
    # Done only when nothing runs: otherwise the next minute tries again.
    if remaining="$(docker ps -q 2>&1)" && [ -z "$remaining" ]; then touch /srv/rehearsal/SPEND-CAP-HIT; echo "$(date -u +%T) fleet stopped" >>"$LOG"; exit 0; fi
    echo "$(date -u +%T) the fleet is not stopped yet (${remaining:0:80}): retrying" >>"$LOG"
  fi
  sleep 60
done
