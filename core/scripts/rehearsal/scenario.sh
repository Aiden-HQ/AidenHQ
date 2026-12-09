#!/usr/bin/env bash
# Rehearsal scenario steps 1-3 (runbook R-5), on the restored legacy under the egress LOCK. Run as root on the rehearsal VM.
#   scenario.sh setup <slack-channel-id>   before the cutover (a channel the chosen agent may post to without owner review, i.e. on the Slack allowlist): a due routine, a pending owner decision, a send that crashes mid-way
#   scenario.sh check                      after `good`: each one is where the core must have put it
# State: /srv/rehearsal/scenario.json (ids and nonces, no secret). Counts and states only are printed.
# The two writes are legacy `slack_post` records filed by a real agent job: a throwaway task titled TEST, assigned to an agent that holds
# slack_live.slack_post, whose run calls the tool once (a job token is minted only by admission, and kernel/src/writes.ts takes the
# signing name from that job's identity: a module's own token has none, hence "slack_post needs a known agent"). Nothing reaches
# Slack: the LOCK drops it. SCENARIO_AGENT=<agent key> picks the agent; else the first one whose grants hold slack_live.slack_post.
set -uo pipefail
REHEARSAL_USER="${REHEARSAL_USER:-$(ls -d /home/*/aidenhq 2>/dev/null | head -1 | cut -d/ -f3)}"; : "${REHEARSAL_USER:?no /home/<user>/aidenhq: set REHEARSAL_USER to the legacy service user}"
U=$REHEARSAL_USER; H=/home/$U; R="${SCENARIO_ROOT:-$H/aidenhq}"; V="${SCENARIO_VAULT:-$H/.config/aidenhq}"; F="${SCENARIO_FILE:-/srv/rehearsal/scenario.json}"; GR=$R/config/grants/grants.json; NFT="${SCENARIO_NFT:-/root/nft-rehearsal.sh}"; TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
PC=http://127.0.0.1:3100; KDB="${SCENARIO_KERNEL_DB:-$R/data/kernel/kernel.db}"
ucl() { runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$(id -u $U)" systemctl --user "$@"; }
pc() { curl -fsS -H "authorization: Bearer $(cat "$V/paperclip_board_key")" -H 'content-type: application/json' "$@"; }
sql() { docker exec -i aidenhq-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F "	" -v ON_ERROR_STOP=1' <<<"$1"; }
die() { echo "scenario: $*" >&2; exit 1; }
bash "$NFT" locked || die "egress is not LOCKED: refusing to file writes on restored data"

# rec <nonce>: "<id> <state>" of the slack.post record whose args carry the nonce (legacy's kernel.db, read-only; empty until filed).
rec() {
  runuser -u "$U" -- node -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});const r=d.prepare("select id,state from records where kind=? and args like ? order by created_at desc limit 1").get("slack.post","%"+process.argv[2]+"%");if(r)console.log(r.id,r.state)' "$KDB" "$1" 2>/dev/null
}
# wait_rec <nonce> <state|any> <tries>: polls twice a second until the record exists (in that state).
wait_rec() { local _ r; for _ in $(seq 1 "${3:-240}"); do r="$(rec "$1")"; [ -n "$r" ] && { [ "$2" = any ] || [ "${r#* }" = "$2" ]; } && return 0; sleep 0.5; done; return 1; }
# file_post <nonce> <channel> <agent id> <company>: a TEST task assigned to the agent; prints its id. The run is asked for one slack_post.
file_post() {
  local text="Rehearsal check $1: please ignore." body
  body="$(jq -nc --arg t "TEST rehearsal scenario $1" --arg a "$3" --arg d "TEST: a throwaway task of the cutover rehearsal; nothing here is real. Call slack_post exactly once with channel $2 and text \"$text\" (the text exactly). Whatever it answers, including that it is held for a decision or still running, do not call it again and do not retry; then finish this task with one line." '{title:$t,description:$d,assigneeAgentId:$a,status:"todo"}')"
  pc -d "$body" "$PC/api/companies/$4/issues" | jq -r .id
}
# live_jobs <task>: jobs of the task still admitted or running (legacy's kernel.db).
live_jobs() {
  runuser -u "$U" -- node -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("select count(*) n from jobs where task=? and state in (?,?)").get(process.argv[2],"admitted","running").n)' "$KDB" "$1" 2>/dev/null
}

setup() {
  CH="${1:-}"; local n2 n3 cid rid cron slot key every agent t2 t3 id2 id3 st2 s3 was
  n2="rehearsal-owner-$(date +%s)-$RANDOM"; n3="rehearsal-crash-$(date +%s)-$RANDOM"
  [[ "$CH" =~ ^[CG][A-Z0-9]{8,}$ ]] || die "give a Slack channel id (C… or G…) the agent may post to without owner review: its posts to any other channel wait for the owner and the crash step never starts"
  [ -r "$KDB" ] || die "no legacy kernel database at $KDB"
  # The agent whose runs file the writes: SCENARIO_AGENT=<key>, else the first one granted slack_live.slack_post (grants.json is keyed by Paperclip id).
  agent="$(jq -r --arg k "${SCENARIO_AGENT:-}" '[.agents | to_entries[] | select((.value.tools.slack_live // []) | index("slack_post")) | select($k == "" or .value.key == $k)][0].key // empty' "$GR")"
  [ -n "$agent" ] || die "no agent in grants.json holds slack_live.slack_post${SCENARIO_AGENT:+ (SCENARIO_AGENT=$SCENARIO_AGENT)}: its run could not file the writes"
  # 0. Sign-ins this VM cannot use (SCENARIO_SIGNED_OUT="<legacy connection> ...": a vendor outside the LOCK's allow set, or a token
  #    production rotated after the snapshot) are marked expired in legacy, as legacy marks a sign-in that stopped working. The
  #    cutover then lists them to connect again, as it does for any sign-in legacy had signed out; the credentials check is unchanged.
  for c in ${SCENARIO_SIGNED_OUT:-}; do
    [[ "$c" =~ ^[a-z0-9_]+$ ]] || die "SCENARIO_SIGNED_OUT: '$c' is not a connection name"
    runuser -u "$U" -- node -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.prepare("insert into connection_state (key, module, cause, account, detail, url, since, told) values (?, ?, ?, ?, ?, null, ?, 1) on conflict(key) do nothing").run(process.argv[2]+":expired",process.argv[2],"expired","",process.argv[2]+": unusable on the rehearsal VM (egress LOCK or a rotated token)",Date.now())' "$KDB" "$c" || die "could not mark $c signed out"
    echo "scenario: $c marked signed out in legacy"
  done
  cid="$(pc "$PC/api/companies" | jq -r '[.[] | select(.status != "archived")][0].id')"
  # 1. A routine whose slot falls inside the freeze: SCENARIO_ROUTINE=<paperclip routine id> to choose, else the first */N (N <= 30).
  for rid in ${SCENARIO_ROUTINE:-$(pc "$PC/api/companies/$cid/routines" | jq -r '.[].id')}; do
    key="$(jq -r --arg r "$rid" '.routine_keys[$r] // empty' "$GR")"; [ -n "$key" ] || continue
    # Active routines only; */N (N <= 30) or hourly (`0 * * * *`, a slot every 60 min).
    [ "$(pc "$PC/api/routines/$rid" | jq -r .status)" = active ] || continue
    cron="$(pc "$PC/api/routines/$rid" | jq -r '[.. | strings | select(test("^(\\*/[0-9]+|0) \\* \\* \\* \\*$"))][0] // empty')"
    every="${cron%% *}"; every="${every#*/}"; [ "$every" = 0 ] && every=60
    [ -n "$cron" ] && [ "$every" -le 60 ] 2>/dev/null && break
  done
  [ -n "${key:-}" ] && [ -n "${cron:-}" ] && [ "${every:-99}" -le 60 ] || die "no active routine with a */N (N <= 30) or hourly schedule: set SCENARIO_ROUTINE=<id> and edit nothing else"
  # The first cron slot more than five minutes away: `*/N` fires at the minutes of the hour that N divides (0, N, 2N ... below 60), `0 * * * *` at minute 0.
  # (UTC minutes: the routine's zone must be a whole-hour offset, which every zone the fleet uses is.)
  slot="$(node -e 'const e=+process.argv[1];let t=Math.floor((Date.now()+300000)/60000)*60000+60000;while(new Date(t).getUTCMinutes()%e!==0)t+=60000;console.log(new Date(t).toISOString().replace(".000",""))' "$every")"
  # 2. A pending owner decision: autonomy off for the filing only (grants.json is the kernel's live autonomy), restored on any exit.
  was="$(jq -c '.autonomy' "$GR")"
  autonomy() { jq --argjson a "$1" '.autonomy = $a' "$GR" > "$TMP" && cat "$TMP" > "$GR"; }
  trap 'autonomy "$was"; rm -f "$TMP"' EXIT
  autonomy '"off"'; sleep 3
  t2="$(file_post "$n2" "$CH" "$agent" "$cid")"; [ -n "$t2" ] && [ "$t2" != null ] || die "could not file the TEST task for the owner-decision write"
  wait_rec "$n2" any 720 || die "the agent never filed the owner-decision write (task $t2): read its run on the board"
  autonomy "$was"; trap 'rm -f "$TMP"' EXIT
  read -r id2 st2 <<<"$(rec "$n2")"
  [ "$st2" = owner ] || die "the owner-decision write is '$st2', not 'owner' (autonomy did not take): record $id2"
  # 3. A send that crashes mid-way: the reviewer approves it, its executor calls slack.com (dropped by the LOCK, so it hangs
  #    claimed), and the kernel's node child is killed during the hang. The TEST task is cancelled first (the record is the
  #    executor's, not the job's) so a resumed run cannot file the same post a second time.
  t3="$(file_post "$n3" "$CH" "$agent" "$cid")"; [ -n "$t3" ] && [ "$t3" != null ] || die "could not file the TEST task for the crashing send"
  wait_rec "$n3" claimed 960 || die "the send never reached claimed (state: $(rec "$n3")); a rejection by the reviewer means choose other text"
  read -r id3 _ <<<"$(rec "$n3")"
  pc -X PATCH -d '{"status":"cancelled"}' "$PC/api/issues/$t3" >/dev/null || echo "WARNING: could not cancel the TEST task $t3"
  for _ in $(seq 1 120); do [ "$(live_jobs "$t3")" = 0 ] && break; sleep 1; done
  [ "$(rec "$n3" | cut -d' ' -f2)" = claimed ] || die "the send left claimed before the kill ($(rec "$n3")): the executor did not hang; is the LOCK dropping slack.com?"
  # The child is node, but it names its main thread MainThread, so it is matched by its command line, not its process name.
  pkill -9 -f -P "$(ucl show -p MainPID --value aidenhq-kernel)" '^node ' || die "could not kill the kernel's node child"
  for _ in $(seq 1 60); do [ "$(ucl is-active aidenhq-kernel)" = active ] && break; sleep 1; done
  wait_rec "$n3" claimed 40 && s3=claimed || s3="$(rec "$n3" | cut -d' ' -f2)"
  jq -n --arg task "$t3" --arg t2 "$t2" --arg agent "$agent" --arg ch "$CH" --arg key "$key" --arg cron "$cron" --arg slot "$slot" --arg r2 "$id2" --arg n2 "$n2" --arg r3 "$id3" --arg n3 "$n3" --arg s3 "$s3" \
    '{task:$task,tasks:[$t2,$task],agent:$agent,channel:$ch,routine:{key:$key,cron:$cron,slot:$slot},owner:{record:$r2,nonce:$n2},crash:{record:$r3,nonce:$n3,state_after_restart:$s3}}' > "$F"
  echo "scenario ready: routine $key ($cron) slot $slot, owner write $id2 ($st2), crashed send $id3 (after the restart: $s3), filed by agent job on TEST tasks $t2 $t3. The slot must fall in the freeze; run the cutover now."
  [ "$s3" = claimed ] || echo "WARNING: the crashed send is '$s3' after the restart, not claimed: the check will say what the core did with it"
}

check() {
  [ -s "$F" ] || die "no $F: run setup before the cutover"
  local bad=0 n2 n3 key slot k2 k3 c0 c1
  pass() { echo "PASS $*"; }; fail() { echo "FAIL $*"; bad=1; }
  n2="$(jq -r .owner.nonce "$F")"; n3="$(jq -r .crash.nonce "$F")"; key="$(jq -r .routine.key "$F")"; slot="$(jq -r .routine.slot "$F")"
  k2="$(jq -r .owner.record "$F")"; k3="$(jq -r .crash.record "$F")"
  m() { echo "(args::text like '%$1%' or origin::text like '%$2%')"; }
  # 2. Pending owner decision: one write awaiting the decision, one pending decision, nothing sent.
  [ "$(sql "select count(*) from core.writes where $(m "$n2" "$k2") and state = 'awaiting_decision'")" = 1 ] && pass "the owner-decision write is awaiting its decision" || fail "the owner-decision write is not awaiting_decision ($(sql "select state || '=' || count(*) from core.writes where $(m "$n2" "$k2") group by state" | tr '\n' ' '))"
  [ "$(sql "select count(*) from core.decisions d join core.writes w on w.workspace_id = d.workspace_id and w.id = d.write_id where $(m "$n2" "$k2" | sed 's/args::text/w.args::text/;s/origin::text/w.origin::text/') and d.state = 'pending'")" = 1 ] && pass "one pending owner decision for it" || fail "no single pending decision for the owner-decision write"
  # 3. Mid-send crash: it may have reached the vendor, so the core holds it unknown and never sends it again.
  [ "$(sql "select count(*) from core.writes where $(m "$n3" "$k3") and state = 'unknown'")" = 1 ] && pass "the crashed send is held unknown, once" || fail "the crashed send is not a single unknown write ($(sql "select state || '=' || count(*) from core.writes where $(m "$n3" "$k3") group by state" | tr '\n' ' '))"
  c0="$(bash "$NFT" counters | awk -F'\t' '$1 == "c_slack" { print $2 }')"
  sleep 60
  # Not resent: still the one unknown write, no replacement for the nonce, and no new connection attempt at Slack in the minute (a resend that failed against the lock would settle before any state query).
  [ "$(sql "select count(*) from core.writes where $(m "$n3" "$k3")")" = 1 ] && [ "$(sql "select count(*) from core.writes where $(m "$n3" "$k3") and state = 'unknown'")" = 1 ] && pass "the crashed send is still the one unknown write" || fail "the crashed send is no longer a single unknown write"
  c1="$(bash "$NFT" counters | awk -F'\t' '$1 == "c_slack" { print $2 }')"
  # Diagnostic only: Socket Mode reconnects also count here, so a moved counter does not by itself mean a resend.
  echo "INFO Slack connection attempts dropped while the send waited: ${c0:-?} -> ${c1:-?}"
  # 1. Due routine: its slot was inside the freeze, so the core fires it once, after good.
  local sid fw wf wg se cnt inside=1
  # The slot must have fallen inside the freeze (the window cutover-run.sh recorded), and the scheduler filed exactly that slot: its input key is `schedule:<id>:<slot>`.
  # A slot outside the freeze exercises nothing: it is reported as not exercised, never passed or failed.
  fw=/srv/rehearsal/freeze-window.json
  [ -s "$fw" ] || { fail "no $fw: run the cutover with cutover-run.sh so the freeze window is known"; inside=0; }
  if [ -s "$fw" ]; then
    wf="$(jq -r .frozen "$fw")"; wg="$(jq -r .good "$fw")"; se="$(date -u -d "$slot" +%s)"
    if [ "$se" -ge "$wf" ] && [ "$se" -le "$wg" ]; then pass "slot $slot fell inside the freeze window"
    else inside=0; echo "INFO due routine not exercised: slot $slot is outside the freeze window ($(date -u -d "@$wf" +%T) to $(date -u -d "@$wg" +%T))"; fi
  fi
  # Legacy keys a routine bare; the core keys it `<module>.<key>` (its first schedule line).
  sid="$(sql "select id from core.schedules where module is not null and key = module || '.' || '$key'")"
  [ -n "$sid" ] || fail "no schedule '<module>.$key' in the core"
  cnt="$(sql "select count(*) from core.inputs where key = 'schedule:$sid:${slot%Z}.000Z'")"
  [ "$inside" = 0 ] || { [ "$cnt" = 1 ] && pass "the scheduler filed exactly the frozen slot $slot once (input key schedule:$sid:$slot)" || fail "the frozen slot $slot was filed $cnt times (input key schedule:$sid:$slot; exactly one expected; if the key shape differs, read core/src/work/scheduler.ts fileRun)"; }
  echo "INFO vendor attempts (dropped): $(bash "$NFT" counters | tr '\n' ' ')"
  exit $bad
}

case "${1:-}" in setup) shift; setup "$@" ;; check) check ;; *) die "usage: scenario.sh setup <slack-channel-id> | check" ;; esac
