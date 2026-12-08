#!/usr/bin/env bash
# Rehearsal spend guard: stops the fleet past a cap (default $60) of THIS VM's own model spend. Root on the VM; not a unit, so
# start it again after every boot (nohup bash spend-watch.sh <cap> &; `<cap> reset` only for a new rehearsal).
# It reads the VM's own ledgers, not the eval key's account usage: other users of the shared key (evals) must not trip it. Spend
# since the baseline time = legacy's kernel ledger (data/kernel/kernel.db `calls`) + the new core's `core.spend` (once it runs).
# The key's own OpenRouter limit stays the hard backstop. Logs to /srv/rehearsal/spend.log; past the cap it stops legacy (kernel,
# computers, compose) and the new core.
set -uo pipefail
U="${REHEARSAL_USER:-$(ls -d /home/*/aidenhq 2>/dev/null | head -1 | cut -d/ -f3)}"; [ -n "$U" ] || { echo "no /home/<user>/aidenhq: set REHEARSAL_USER" >&2; exit 1; }
CAP="${1:-60}"; H=/home/$U; LOG=/srv/rehearsal/spend.log; BASEF=/srv/rehearsal/spend.since; LEGF=/srv/rehearsal/spend.legacy
# The baseline (an ISO time) is the rehearsal's, kept across restarts (a reboot must not reset the cap); `reset` starts a new one.
[ "${2:-}" = reset ] && rm -f "$BASEF" "$LEGF" /srv/rehearsal/spend.baseline
# A guard of the old format (spend.baseline, an account usage) keeps its rehearsal's start: the file's own time.
[ -s "$BASEF" ] || [ ! -s /srv/rehearsal/spend.baseline ] || date -u -r /srv/rehearsal/spend.baseline +%Y-%m-%dT%H:%M:%SZ >"$BASEF"
[ -s "$BASEF" ] || { date -u +%Y-%m-%dT%H:%M:%SZ >"$BASEF"; echo "$(date -u +%T) baseline $(cat "$BASEF") cap +$CAP (this VM's ledgers)" >>"$LOG"; }
since="$(cat "$BASEF")"
# Legacy's part, remembered: the cutover retires legacy's ledger, and its spend still counts.
legacy() {
  local db=$H/aidenhq/data/kernel/kernel.db s
  if [ -r "$db" ] && s="$(runuser -u "$U" -- node -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("select coalesce(sum(cost_usd),0) s from calls where at >= ?").get(process.argv[2]).s)' "$db" "$since" 2>/dev/null)" && [ -n "$s" ]; then
    echo "$s" >"$LEGF"
  fi
  cat "$LEGF" 2>/dev/null || echo 0
}
# Billed spend as the board's ledger counts it: no open reservation, and no sandbox envelope (its calls are counted themselves).
core() {
  docker exec aidenhq-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "select coalesce(sum(s.cost_usd), 0) from core.spend s where s.at >= timestamptz '"'$since'"' and s.status <> '"'reserved'"' and not (s.parent_id is null and s.component is not distinct from '"'sandbox'"' and s.effect_key not like '"'%:call'"')"' 2>/dev/null || echo 0
}
while :; do
  l="$(legacy)"; c="$(core)"
  d="$(awk -v a="$l" -v b="$c" 'BEGIN{printf "%.2f", a+b}')"
  echo "$(date -u +%T) legacy $l core $c spent $d" >>"$LOG"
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
