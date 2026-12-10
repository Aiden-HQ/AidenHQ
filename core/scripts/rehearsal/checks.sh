#!/usr/bin/env bash
# Post-`good` checks on the cutover rehearsal VM, run as root. Each line prints PASS, FAIL or INFO with counts only (never a secret);
# exit 1 if any FAIL. A check that cannot read what it needs FAILs: nothing here passes by finding nothing.
#   checks.sh after-good          right after the cutover reached good: every check below
#   checks.sh after-reboot        after `reboot`: the same, and the kernel reopened by itself
#   checks.sh <stage>             one stage: core | apps | adapters | gvisor | codex (run codex at the reopen, beside the scenario)
#   checks.sh library <marker>    after an agent made a `library_change` whose skill text carries <marker> (see the stage's own header)
#   checks.sh restore-before|restore-after   an app box running before a restore is running after it (see the restore stage)
# Env: REHEARSAL_USER (the legacy service user, default: the owner of /home/*/aidenhq), REHEARSAL_APPS (apps the dry run listed as
# carried, default "roadmap-keeper velocity"), REHEARSAL_COMPUTER_IMAGE (default: the computer image the release manifest names).
set -uo pipefail
STAGE="${1:?after-good|after-reboot|core|apps|adapters|gvisor|codex|library <marker>}"
fail=0
here="$(cd "$(dirname "$0")" && pwd)"
NFT="${REHEARSAL_NFT:-/root/nft-rehearsal.sh}"; [ -r "$NFT" ] || NFT="$here/nft-rehearsal.sh"
bash "$NFT" locked || { echo "FAIL egress is not LOCKED (after a reboot: rehearsal-egress.service did not load)"; exit 1; }
pass() { echo "PASS $*"; }; bad() { echo "FAIL $*"; fail=1; }; info() { echo "INFO $*"; }
U="${REHEARSAL_USER:-$(ls -d /home/*/aidenhq 2>/dev/null | head -1 | cut -d/ -f3)}"; [ -n "$U" ] || { echo "FAIL no /home/<user>/aidenhq: set REHEARSAL_USER"; exit 1; }
RESTORE_BOXES="${REHEARSAL_RESTORE_BOXES:-/srv/rehearsal/restore-app-boxes.ids}"
# ugit <repo> <args>: git as the repository's owner (root is refused a checkout the service user owns: "dubious ownership").
ugit() { local d="$1"; shift; runuser -u "$U" -- git -C "$d" "$@" 2>&1; }
UCTL=(runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$U")" systemctl --user)
# sql <statement>: rows tab-separated; an error is a FAIL (it prints nothing and returns non-zero, so a caller never reads "no rows").
sql() { docker exec -i aidenhq-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F "	" -v ON_ERROR_STOP=1' <<<"$1"; }
# sqlq is called inside $(...), where a FAIL could not reach `fail`: its errors go to a file the end of the run reports.
ERRF="$(mktemp)"; trap 'rm -f "$ERRF"' EXIT
sqlq() { local out; out="$(sql "$1" 2>&1)" || { echo "FAIL sql failed: ${1:0:70}...: ${out:0:160}" >>"$ERRF"; return 1; }; printf '%s' "$out"; }

core() {
  # The kernel is open and ready (after a reboot: by itself).
  if docker exec aidenhq-kernel-1 aidenhq ready >/dev/null 2>&1; then pass "kernel ready"; else bad "kernel not ready"; fi
  info "reopened rows: $(sqlq 'select count(*) from core_meta.reopened')"

  # No legacy unit (system or user scope) and no legacy container or process.
  local sys usr extra legacy_ctr
  sys="$(systemctl list-unit-files 'aidenhq-*' 'prune-docker*' --no-legend 2>/dev/null | awk '{print $1}' | sort | tr '\n' ' ')"
  usr="$("${UCTL[@]}" list-unit-files 'aidenhq-*' 'prune-docker*' --no-legend 2>/dev/null | awk '{print $1}' | sort | tr '\n' ' ')"
  info "system units: $sys"; info "user units: ${usr:-none}"
  extra="$(printf '%s\n' $sys $usr | grep -v -x -E 'aidenhq-(updater|vault|core-vault|public-fw|public-fw-reload|kernel-updates|graduation-vm|apps-node)\.(service|path|timer)' | tr '\n' ' ')"
  [ -z "${extra// /}" ] && pass "only kept units remain" || bad "legacy units remain: $extra"
  # The release's own adapters are named like legacy's `*-live` services but run an image of the release's registry namespace: not legacy.
  legacy_ctr="$(docker ps --format '{{.Names}} {{.Image}}' | grep -E '^(\S*paperclip|aidenhq-board-1|\S*-live-1|aidenhq-computer-|\S*ci-runner|app-warehouse|aidenhq-(intake|dispatch|chat-lane|ship|grading)-)' | grep -vE ' ghcr\.io/aiden-hq/(aidenhq-|ci-runner)' | awk '{print $1}' | tr '\n' ' ')"
  [ -z "$legacy_ctr" ] && pass "no legacy containers running" || bad "legacy containers running: $legacy_ctr"
  pgrep -u "$U" -f 'kernel/src/main|run-draining' >/dev/null && bad "a legacy kernel process runs" || pass "no legacy kernel process"

  # One consumer per account: leases only on live accounts; none on a needs_connect one.
  info "source accounts (source, account, live, leased):"
  sqlq "select source, account, live, (lease_until > now()) from core.source_accounts order by 1,2" | sed 's/^/     /'
  local dup; dup="$(sqlq "select count(*) from (select source, account from core.source_accounts where lease_until > now() group by 1,2 having count(*) > 1) x")"
  [ "$dup" = 0 ] && pass "no account has two leases" || bad "$dup accounts with two leases"
  local stale; stale="$(sqlq "select count(*) from core.source_accounts where not live and lease_until > now()")"
  [ "$stale" = 0 ] && pass "no inactive (needs_connect) account holds a live lease" || bad "$stale inactive accounts hold a live lease"

  # Writes and decisions carried: unknown writes are never resent; pending decisions are owner decisions.
  info "writes by state: $(sqlq "select state || '=' || count(*) from core.writes group by state order by 1" | tr '\n' ' ')"
  info "decisions pending: $(sqlq "select count(*) from core.decisions where state = 'pending'")"
  info "imported report rows: $(sqlq "select count(*) from cutover.report")"
  info "vendor attempts (dropped): $(bash "$NFT" counters | tr '\n' ' ')"

  # Grafana's Viewer token: the updater makes it once monitoring's Grafana is up (legacy's Grafana database is not carried), within a
  # few rounds of its 60 s loop. The check is the state: a token in the vault that Grafana itself accepts, when monitoring placed a Grafana (placed, not running: a crashed Grafana fails here).
  local V=/var/lib/aidenhq/secrets gt i
  if [ -n "$(docker ps -aq --filter label=com.docker.compose.service=monitoring-grafana)" ]; then
    for i in $(seq 1 30); do
      gt="$(cat "$V/grafana_service_account_token" 2>/dev/null)"
      [ -n "$gt" ] && printf 'Authorization: Bearer %s\n' "$gt" | curl -fsS -o /dev/null -H @- http://127.0.0.1:3131/api/user 2>/dev/null && break
      gt=""; sleep 10
    done
    [ -n "$gt" ] && pass "grafana: the Viewer token in the vault is accepted by Grafana" || bad "grafana: no Viewer token Grafana accepts after 5 minutes (journalctl -u aidenhq-updater | grep -i grafana)"
  else info "grafana: monitoring is not placed here, so no local Grafana"; fi

  # Legacy's addresses still answer (kept-addresses.ts): the board at its origin (legacy's when it was on this host), its MCP endpoint
  # and a sign-in callback there, and each kept old address redirecting to it. Only a tailscale or public legacy is carried; the
  # checks that the old URL is kept bite only on a VM set up in that layout (the board on 8443, serve rules on 443 and 8446).
  addresses

  # The instance repo: a local remote only (nothing here can push to GitHub's instance repo).
  local d remotes
  for d in "/home/$U/aidenhq-instance" /var/lib/aidenhq/instance; do
    [ -d "$d/.git" ] || continue
    remotes="$(ugit "$d" remote -v)" || { bad "git could not read $d: ${remotes:0:120}"; continue; }
    remotes="$(awk '{print $2}' <<<"$remotes" | sort -u | tr '\n' ' ')"
    [ -n "${remotes// /}" ] || { bad "$d has no remote"; continue; }
    grep -q github.com <<<"$remotes" && bad "$d pushes to GitHub: $remotes" || pass "$d remote is local: $remotes"
  done

  # A carried sign-in on the owner's own client remembers the redirect that client lists (legacy's https board), so its reconnect
  # lands on the board's callback instead of the paste way (#3943). Which client a reconnect uses lives in the vault, so this only
  # reports: a hand-made sign-in with accounts and no row is worth a look.
  local miss
  miss="$(sqlq "select coalesce(string_agg(distinct a.connection, ' '), '') from core.connection_accounts a where a.connection in ('google_workspace', 'hubspot', 'microsoft_365', 'slack') and not exists (select 1 from core.signin_redirects r where r.workspace_id = a.workspace_id and r.connection = a.connection)")" || return
  info "sign-in redirects: $(sqlq "select connection || '=' || origin from core.signin_redirects order by 1" | tr '\n' ' ')${miss:+; carried with none: $miss}"
}

addresses() {
  local lmode emode host origin old oldhost admin key routes cb code p U_DIR=/var/lib/aidenhq/updater
  lmode="$(cat "/home/$U/aidenhq/config/exposure" 2>/dev/null)"
  case "$lmode" in
    tailscale|public) ;;
    cloudflare) cloudflare_addresses; return ;;
    *) info "addresses: legacy's exposure is ${lmode:-unset}; the cutover carries no address for it"; return ;;
  esac
  emode="$(jq -r .mode "$U_DIR/exposure.json" 2>/dev/null)"
  if [ "$emode" != "$lmode" ]; then
    # A rehearsal VM off the tailnet can't serve legacy's tailnet board: the carry leaves it on local, as on any such host.
    if [ "$lmode" = tailscale ] && ! tailscale status --json >/dev/null 2>&1; then info "addresses: this VM is not on a tailnet, so legacy's tailscale board stays on ${emode:-local}"; return; fi
    bad "addresses: legacy was on $lmode, the core is on ${emode:-unknown}"; return
  fi
  pass "addresses: the core is on legacy's $lmode exposure"
  host="$(jq -r 'if .mode == "tailscale" then .name else .ip end' "$U_DIR/exposure.json")"
  origin="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' aidenhq-kernel-1 | sed -n 's/^AIDENHQ_BOARD_ORIGIN=//p')"
  old="$(grep -E '^BOARD_LAN_URL=' "/home/$U/aidenhq/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"'" | sed 's#/*$##')"
  oldhost="$(sed -E 's#^https://([^:/]+).*#\1#' <<<"$old")"
  if [ "${old:0:8}" = https:// ] && [ "$oldhost" = "$host" ]; then
    [ "$origin" = "$old" ] && pass "addresses: the board's origin is legacy's $old" || bad "addresses: the board's origin is ${origin:-unset}, legacy's was $old"
  else info "addresses: legacy's board URL (${old:-unset}) is not on this host ($host): its port is not kept here"; fi
  curl -fsS --max-time 15 "$origin/ready" 2>/dev/null | grep -q aidenhq-ready && pass "addresses: the board answers at $origin" || bad "addresses: the board does not answer at $origin"
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST -H 'content-type: application/json' -d '{}' "$origin/mcp")"
  [ "$code" = 401 ] && pass "addresses: the MCP URL answers (401: it asks for sign-in)" || bad "addresses: $origin/mcp answered $code"
  key="$(sed -n 's/^AIDENHQ_PROBE_KEY=//p' /opt/aidenhq/kernel.env)"
  if routes="$(curl -fsS --max-time 10 -H "x-aidenhq-probe: $key" http://127.0.0.1:3121/v1/signin/routes)" && cb="$(jq -er '.callbacks | arrays | (.[0] // "")' <<<"$routes")"; then
    if [ -z "$cb" ]; then info "addresses: no sign-in declares a callback here"
    else
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$origin$cb?probe=1")"
      [ "$code" = 400 ] && pass "addresses: an OAuth callback answers at the origin ($cb)" || bad "addresses: the OAuth callback $origin$cb answered $code (400 expected)"
    fi
  else bad "addresses: the kernel did not list its sign-in callbacks"; fi
  # Legacy's admin listener on this host, read from its own .env (not from what the cutover recorded): it must redirect to the board.
  admin="$(grep -E '^AIDENHQ_ADMIN_URL=' "/home/$U/aidenhq/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d "\"'" | sed 's#/*$##')"
  if [ "${admin:0:8}" = https:// ] && [ "$(sed -E 's#^https://([^:/]+).*#\1#' <<<"$admin")" = "$host" ] && [ "$admin" != "$origin" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 15 "$admin/ready")"
    [ "$code" = "308 $origin/ready" ] && pass "addresses: legacy's admin address $admin redirects to the board" || bad "addresses: legacy's admin address $admin answered '$code' (308 to $origin expected)"
  fi
  if [ ! -f "$U_DIR/kept.json" ]; then info "addresses: nothing kept beyond 443 (no kept.json)"; return; fi
  for p in $(jq -r '((if (.port // 443) != 443 then [443] else [] end) + .redirect) | unique | .[]' "$U_DIR/kept.json"); do
    local at="https://$host"; [ "$p" = 443 ] || at="https://$host:$p"
    code="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 15 "$at/ready")"
    [ "$code" = "308 $origin/ready" ] && pass "addresses: the old address $at redirects to the board" || bad "addresses: the old address $at answered '$code' (308 to $origin expected)"
  done
  apps_node
}

# Legacy's tailnet apps node: each old app URL's redirect site sends the browser to that app's door, and the door answers at the
# tailnet address (sslip.io names resolve to it; --resolve keeps the check off public DNS). The node itself serves those ports over
# the tailnet: a VM off the tailnet proves the unit and the redirects, not the hop from another device.
apps_node() {
  local app port site ip door code U_DIR=/var/lib/aidenhq/updater
  [ "$(jq -r '(.apps // []) | length' "$U_DIR/kept.json" 2>/dev/null)" -gt 0 ] 2>/dev/null || { info "addresses: no apps node kept"; return; }
  ip="$(jq -r .ip "$U_DIR/exposure.json")"
  # Each record names the redirect site's own port (`site`); 3300 + its index is the fallback for a record written before it did.
  while read -r port app site; do
    door="http://$app.${ip//./-}.sslip.io:3130"
    code="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 15 "http://$ip:$site/x?y=1")"
    [ "$code" = "302 $door/x?y=1" ] && pass "addresses: the old app URL :$port of $app redirects to its door" || bad "addresses: the old app URL :$port of $app answered '$code' (302 to $door/x?y=1 expected)"
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 --resolve "$app.${ip//./-}.sslip.io:3130:$ip" "$door/")"
    case "$code" in 200|302|303|401) pass "addresses: $app's door answers ($code)" ;; *) bad "addresses: $app's door $door answered $code" ;; esac
  done < <(jq -r '.apps | to_entries[] | "\(.value.port) \(.value.app) \(.value.site // (3300 + .key))"' "$U_DIR/kept.json")
  systemctl is-active --quiet aidenhq-apps-node.service && pass "addresses: the apps node runs" || bad "addresses: aidenhq-apps-node.service is not active"
  # Its userspace stack hands unserved ports to loopback: the unit itself must not reach it.
  code="$(systemd-run --quiet --wait --pipe -p IPAddressDeny=localhost curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3121/ready 2>/dev/null)"
  [ "$code" = 000 ] && pass "addresses: a unit like the apps node's cannot reach loopback" || bad "addresses: IPAddressDeny=localhost did not block loopback ($code)"
}

# A cloudflare legacy keeps its tunnel and its domain: the core is on cloudflare with legacy's settings.domain and runs cloudflared. Under
# the egress lock the tunnel can't reach Cloudflare's edge, so the public probe is told, not failed.
cloudflare_addresses() {
  local domain emode code
  domain="$(sed -n 's/^  domain: *"\{0,1\}\([^" #]*\)"\{0,1\}.*$/\1/p' "/home/$U/aidenhq-instance/instance.yaml" | head -1)"
  emode="$(jq -r '.mode + " " + (.domain // "")' /var/lib/aidenhq/updater/exposure.json 2>/dev/null)"
  [ "$emode" = "cloudflare $domain" ] && pass "addresses: the core is on legacy's cloudflare domain $domain" || { bad "addresses: legacy was on cloudflare $domain, the core is on '$emode'"; return; }
  docker ps --format '{{.Names}}' | grep -qx aidenhq-cloudflared-1 && pass "addresses: the tunnel's cloudflared runs" || bad "addresses: cloudflared is not running"
  if curl -fsS --max-time 20 "https://board.$domain/ready" 2>/dev/null | grep -q aidenhq-ready; then pass "addresses: the board answers at https://board.$domain over the tunnel"
  else info "addresses: https://board.$domain did not answer from here (the egress lock keeps the tunnel off Cloudflare's edge): probe it from outside"; fi
}

# Apps: the apps the dry run named as carried exist, each has a host, and every host answers through the front door (app_front is
# the tailnet address on the owner's host; on the rehearsal VM it is bound to a dummy interface, so the request goes to the same
# listener the tailnet hop would). No front, no apps, or a host that does not answer is a FAIL.
apps() {
  local front hosts h code a n=0 want="${REHEARSAL_APPS:-roadmap-keeper velocity}"
  front="$(sqlq "select value #>> '{}' from core.settings where key = 'app_front'")" || return
  [ -n "$front" ] && pass "app_front is set ($front)" || { bad "app_front is not set: apps are not reachable"; return; }
  ip -4 addr show 2>/dev/null | grep -q "${front%%:*}/" && pass "the front address is bound on this VM" || bad "the front address ${front%%:*} is not bound on this VM (rehearsal-front-addr unit)"
  for a in $want; do
    n="$(sqlq "select count(*) from core.apps where name = '$a'")" || return
    [ "$n" = 1 ] && pass "carried app $a exists" || bad "carried app $a is missing from core.apps"
  done
  # Every expected app needs its own host (a lost mapping must not hide behind another app that still answers); any other app with one is probed too.
  hosts="$(sqlq "select app || ' ' || coalesce(host, '') from core.app_access order by app")" || return
  for a in $want; do
    grep -q "^$a ." <<<"$hosts" && pass "carried app $a has a host" || bad "carried app $a has no host in core.app_access"
  done
  [ -n "$hosts" ] || { bad "no app has a host: nothing to open through the front"; return; }
  while read -r a h; do
    [ -n "$h" ] || continue
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -H "Host: $h" "http://$front/")"
    # 2xx: the app; 3xx: its sign-in redirect; 401/403: the gate refusing an unsigned visitor. 000, 404 and 5xx are a broken front or app.
    case "$code" in 2*|3*|401|403) pass "the front routes app $a ($code, the gate's answer to an unsigned visitor)" ;; *) bad "app $a through the front: $code" ;; esac
  done <<<"$hosts"
  # The gate answers an unsigned visitor before it looks at the backend, so the routing check above proves nothing about the app: its box
  # must be running (the launcher labels it `aidenhq.kind=app`, named after the app) and not unhealthy.
  local boxes; boxes="$(docker ps --filter label=aidenhq.kind=app --format '{{.Names}} {{.Label "aidenhq.sandbox"}} {{.Status}}')" || { bad "docker ps failed: the app boxes could not be listed"; return; }
  for a in $want; do
    grep -E " app-$a " <<<"$boxes" | grep -qv unhealthy && pass "app $a has a running box" || bad "app $a has no running (or only an unhealthy) box"
  done
}

# A restore stops every launcher box (`aidenhq.sandbox`), the app boxes among them, while it replaces the database; only the apps
# start again. Proving that needs the boxes from both sides of the restore, so this is two stages:
#   checks.sh restore-before            record the app boxes running now (at least one: nothing else proves the restore)
#   aidenhq-updater restore-dump        (or: aidenhq-updater restore <folder>)
#   checks.sh restore-after             every recorded box runs again
# The record holds the boxes' own container ids: a started box keeps its id, a redeployed one does not, so the same id running
# afterwards also proves the app was not redeployed.
restore_apps_before() {
  local boxes
  boxes="$(docker ps -q --no-trunc --filter label=aidenhq.kind=app)" || { bad "docker ps failed: the app boxes could not be listed"; return; }
  [ -n "$boxes" ] || { bad "no app box is running: a restore has nothing to prove"; return; }
  mkdir -p "$(dirname "$RESTORE_BOXES")" && printf '%s\n' $boxes >"$RESTORE_BOXES" || { bad "could not write $RESTORE_BOXES"; return; }
  pass "recorded $(printf '%s\n' $boxes | wc -l) running app box(es) before the restore ($RESTORE_BOXES)"
}

restore_apps_after() {
  local id state n=0 down=""
  [ -s "$RESTORE_BOXES" ] || { bad "no $RESTORE_BOXES: run 'checks.sh restore-before' before the restore"; return; }
  while read -r id; do
    [ -n "$id" ] || continue
    n=$((n + 1))
    state="$(docker inspect -f '{{.State.Status}}' "$id" 2>/dev/null)" || state=missing
    [ "$state" = running ] || down="$down ${id:0:12}=$state"
  done <"$RESTORE_BOXES"
  [ "$n" -gt 0 ] || { bad "$RESTORE_BOXES holds no app box: nothing was recorded"; return; }
  if [ -z "$down" ]; then
    pass "all $n app box(es) recorded before the restore run again, in the same containers (no redeploy)"
    rm -f "$RESTORE_BOXES"
  else
    bad "app boxes recorded before the restore are not running after it:$down (stopped, gone, or redeployed to a new container)"
  fi
}

# The foreign runtimes' folders under the new adapters. Offline, so only what a session folder can show: the container is up and
# healthy (its image build already proved the library loads), it holds the session's files open (TDLib's and whatsmeow's databases,
# not a fresh empty one), it logged no halt or key error since it started, and the core knows the account.
adapters() {
  local svc c files src logs unpaired
  for svc in telegram whatsapp; do
    c="$(docker ps --format '{{.Names}}' | grep -E "^aidenhq-${svc}-" | head -1)"
    if [ -z "$c" ]; then bad "$svc adapter container not running: foreign_enabled was not applied or the image did not start"; continue; fi
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$c" 2>/dev/null)" = healthy ] && pass "$svc adapter healthy ($c)" || bad "$svc adapter not healthy: $(docker inspect -f '{{.State.Health.Status}}' "$c" 2>&1)"
    # Files the adapter process holds open inside its data folder (/data): the carried session, not an empty folder.
    src="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$c")"
    [ -n "$src" ] || { bad "$svc adapter has no /data mount"; continue; }
    # Any process of the container (WhatsApp's Go bridge is a child of the Node one): files held open inside the data mount.
    # A process's fd links name the path as the container sees it (/data/...), never the host volume path.
    files="$(for p in $(docker top "$c" -eo pid 2>/dev/null | tail -n +2); do find /proc/"$p"/fd -type l -lname "/data/*" 2>/dev/null; done | wc -l)"
    [ "${files:-0}" -gt 0 ] && pass "$svc adapter holds its session folder open ($files files)" || bad "$svc adapter has no file open in its data folder"
    # WhatsApp's carried session is the bridge's own database (the Node process alone opens a cache even on an empty volume).
    # Legacy with no session of its own (WhatsApp never paired) carries none: nothing to check there.
    # Legacy's data folder as the cutover resolves it: AIDENHQ_DATA_DIR in the checkout's .env (relative to it), else data/, links followed.
    unpaired=0
    if [ "$svc" = whatsapp ]; then
      local co="/home/$U/aidenhq" dd; dd="$(sed -n 's/^[[:space:]]*AIDENHQ_DATA_DIR=["'"'"']\{0,1\}\([^"'"'"']*\).*/\1/p' "$co/.env" 2>/dev/null | tr -d '\r' | sed 's/[[:space:]]*$//' | tail -1)"
      dd="${dd:-data}"; case "$dd" in /*) ;; *) dd="$co/$dd" ;; esac; dd="$(readlink -f "$dd")"
      if [ ! -d "$dd" ]; then bad "legacy's data folder ($dd) cannot be read: whether WhatsApp had a session is unknown"; continue; fi
      find -L "$dd" -path '*/wa/session.db' -size +0 2>/dev/null | grep -q . || unpaired=1
    fi
    if [ "$unpaired" = 1 ]; then
      info "legacy's own wa/ holds no session: WhatsApp had none to carry (pair it on the board)"
    elif [ "$svc" = whatsapp ]; then
      [ -s "$src/wa/session.db" ] && pass "whatsapp's carried session database exists ($(stat -c %s "$src/wa/session.db") bytes)" || bad "no non-empty wa/session.db in the whatsapp data folder: the session did not carry"
      for p in $(docker top "$c" -eo pid 2>/dev/null | tail -n +2); do find /proc/"$p"/fd -type l -lname "/data/wa/session.db*" 2>/dev/null; done | grep -q . && pass "the bridge holds the session database open" || bad "no process holds wa/session.db open"
    fi
    # The logs are read once into a variable and searched there: a pipe closed at the first match could fail the producer, and a failed read must not look like clean logs.
    logs="$(docker logs "$c" 2>&1)" || { bad "$svc adapter's logs could not be read"; continue; }
    if grep -qiE 'halted|revoked|wrong (database )?key|decrypt|database (is )?(locked|corrupt)|session expired|permission denied' <<<"$logs"; then
      bad "$svc adapter logged a halt, key or permission error: $(grep -iE 'halted|revoked|wrong (database )?key|decrypt|database (is )?(locked|corrupt)|session expired|permission denied' <<<"$logs" | tail -1 | cut -c1-200)"
    else pass "$svc adapter logged no halt, key or permission error"; fi
    grep -q "$svc-adapter listening" <<<"$logs" && pass "$svc adapter reached listening" || bad "$svc adapter never logged '$svc-adapter listening'"
    if [ "$unpaired" = 1 ]; then info "no $svc account expected: legacy had no session"; continue; fi
    [ "$(sqlq "select count(*) from core.source_accounts where source = '$svc'")" -ge 1 ] && pass "the core knows a $svc account" || bad "no $svc row in core.source_accounts (the session did not carry or the module is off)"
  done
  info "vendor attempts (dropped): $(bash "$NFT" counters | grep -iE 'telegram|meta' | tr '\n' ' ')"
}

# Chrome as an agent box runs it: the computer image under gVisor (runsc) with the launcher's own flags, no network, the wrapper
# `chromium` the image ships (no --no-sandbox), dumping a page it makes itself. The platform is informational: Hetzner Cloud has no
# nested KVM, so runsc runs on systrap there; the owner's host runs kvm and proves that path itself.
gvisor() {
  local img out plat
  docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q runsc || { bad "docker has no runsc runtime"; return; }
  # The computer image the release names (prepull.sh fetched its manifest), never whichever digest the host happens to hold.
  # The manifest of the release that runs: the one whose kernel image is the running kernel's.
  local rel k; k="$(docker inspect -f '{{.Config.Image}}' aidenhq-kernel-1 2>/dev/null)"
  rel="$(for f in /srv/rehearsal/release-*/core-*.json; do [ -n "$k" ] && [ "$(jq -r .images.aidenhq "$f" 2>/dev/null)" = "$k" ] && echo "$f"; done | head -1)"
  img="${REHEARSAL_COMPUTER_IMAGE:-$([ -n "$rel" ] && jq -r '[.images[] | select(test("aidenhq-computer"))][0] // empty' "$rel")}"
  [ -n "$img" ] || { bad "no aidenhq-computer image in the release manifest${rel:+ $rel} (set REHEARSAL_COMPUTER_IMAGE)"; return; }
  plat="$(ps -eo args 2>/dev/null | grep -o -- '--platform=[a-z]*' | head -1)"; info "runsc ${plat:-platform unknown}"
  out="$(timeout 120 docker run --rm --init --network none --runtime=runsc --security-opt no-new-privileges --shm-size 1g --user 1000:1000 --memory 2048m --pids-limit 512 -e HOME=/tmp --entrypoint /opt/aidenhq/bin/chromium "$img" about:blank --dump-dom 2>&1)"
  case "$out" in *"<html"*) pass "chromium under gVisor printed the page" ;; *) bad "chromium under gVisor: ${out:0:300}" ;; esac
  out="$(timeout 120 docker run --rm --init --network none --runtime=runsc --security-opt no-new-privileges --user 1000:1000 --entrypoint /opt/chrome/chrome "$img" --version 2>&1)"
  case "$out" in *Chrome*) pass "chrome binary runs under gVisor: ${out:0:60}" ;; *) bad "chrome --version under gVisor: ${out:0:200}" ;; esac
}

# Agents run on Codex (ADR 0024). Run it right after the reopen, beside the scenario (its routine's agent job is the Codex turn): it
# waits up to REHEARSAL_CODEX_WAIT seconds (default 900) for an attempt finished with an agent box since the reopen, and while it
# waits inspects each agent-mode sandbox's own container (aidenhq-sbx-<id>-g<gen>) for its runtime before the box is collected.
codex() {
  local since end ids rt seen="" done_=0 boxes
  since="$(sqlq "select min(at) from core_meta.reopened")" || return
  [ -n "$since" ] || { bad "no reopened row: the new core never opened"; return; }
  end=$(( $(date +%s) + ${REHEARSAL_CODEX_WAIT:-900} ))
  while :; do
    ids="$(sqlq "select id||'-g'||gen from core.sandboxes where spec->>'mode' = 'agent' and queued_at >= timestamptz '$since'")" || return
    for c in $ids; do
      case " $seen " in *" $c="*) continue ;; esac
      rt="$(docker inspect -f '{{.HostConfig.Runtime}}' "aidenhq-sbx-$c" 2>/dev/null)" && seen="$seen $c=$rt"
    done
    # A post-reopen agent box whose turn finished, seen running under gVisor: the same box generation proves both.
    done_=0
    for c in $(sqlq "select id||'-g'||gen from core.sandboxes where spec->>'mode' = 'agent' and queued_at >= timestamptz '$since' and result->>'exit' = 'done'"); do
      case " $seen " in *" $c=runsc "*) done_=$((done_ + 1)) ;; esac
    done
    [ "${done_:-0}" -ge 1 ] && break
    [ "$(date +%s)" -ge "$end" ] && break
    sleep 2
  done
  [ "${done_:-0}" -ge 1 ] && pass "$done_ agent boxes finished their turn under gVisor since the reopen" || bad "no agent box finished its turn under gVisor within ${REHEARSAL_CODEX_WAIT:-900} s of the check"
  info "attempts since the reopen (state, count): $(sqlq "select state||' '||count(*) from core.attempts where started_at >= timestamptz '$since' group by state order by 1" | tr '\n' ';')"
  boxes="$(sqlq "select state||' '||coalesce(status,'-')||' '||count(*) from core.sandboxes where spec->>'mode' = 'agent' and queued_at >= timestamptz '$since' group by state, status order by 1" | tr '\n' ';')"
  info "agent sandboxes since the reopen (state, status, count): ${boxes:-none}"
  if [ -z "$seen" ]; then bad "no agent sandbox's container was seen running, so its runtime is unproven"
  elif grep -qvE '=runsc$' <<<"$(tr ' ' '\n' <<<"${seen# }")"; then bad "agent sandboxes not under gVisor:${seen}"
  else pass "every agent sandbox seen ran under gVisor:${seen}"; fi
}

# library_change on the real instance repo. An agent's job makes the change (a module has no signing identity), so the owner asks
# one crew agent once, in their own words, through the owner scripts or the Board:
#     "TEST: call library_change once, adding the single line '<marker>' to a new skill library/skills/rehearsal-check/SKILL.md"
# This stage then finds the one commit, in the working repo and its local bare remote, and that GitHub was not pushed to.
library() {
  local marker="${1:?library <marker>}" d r c n at
  d="$(ls -d "/home/$U/aidenhq-instance" /var/lib/aidenhq/instance 2>/dev/null | head -1)"; [ -n "$d" ] || { bad "no instance repository found"; return; }
  # The executor pushes to the remote and pins the resulting tip; the working checkout is not updated, so the remote's branch is the authority.
  r="$(ugit "$d" config --get remote.origin.url)" || { bad "no origin remote in $d: ${r:0:120}"; return; }
  case "$r" in *github.com*) bad "the instance repository's origin is GitHub ($r)"; return ;; esac
  pass "the instance repository's origin is local ($r)"
  c="$(runuser -u "$U" -- git --git-dir="$r" log main --format=%H -S"$marker" 2>&1)" || { bad "git could not read the bare remote $r: ${c:0:120}"; return; }
  n="$(printf '%s\n' "$c" | grep -c .)"
  [ "$n" = 1 ] && pass "one commit on the remote's main carries the marker ($(printf '%s' "$c" | cut -c1-9))" || { bad "$n commits on the remote's main carry the marker (one expected)"; return; }
  at="$(runuser -u "$U" -- git --git-dir="$r" log -1 --format=%cI "$c" 2>&1)" || { bad "could not read the commit's time: ${at:0:120}"; return; }
  [ "$(sqlq "select count(*) from core.modules where name = 'library' and state = 'loaded' and loaded_at >= timestamptz '$at'")" -ge 1 ] && pass "the library module reloaded at or after the commit ($at): the pin moved" || bad "the library module has not reloaded since the commit ($at): the pin did not move"
}

case "$STAGE" in
  after-good|after-reboot) core; apps; adapters; [ "$STAGE" = after-good ] && gvisor; [ "$STAGE" = after-reboot ] && info "uptime: $(uptime -p)" ;;
  core|apps|adapters|gvisor|codex) "$STAGE" ;;
  library) library "${2:-}" ;;
  restore-before) restore_apps_before ;;
  restore-after) restore_apps_after ;;
  *) echo "usage: checks.sh after-good|after-reboot|core|apps|adapters|gvisor|codex|restore-before|restore-after|library <marker>" >&2; exit 2 ;;
esac
[ ! -s "$ERRF" ] || { cat "$ERRF"; fail=1; }
[ "$fail" = 0 ] && echo "checks: all PASS" || echo "checks: FAIL above"
exit "$fail"
