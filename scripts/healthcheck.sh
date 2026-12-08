#!/usr/bin/env bash
# Read-only health check of the whole stack. Creates nothing anywhere.
set -uo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo" || exit 1
env_file="${AIDENHQ_ENV_FILE:-.env}"
[ -f "$env_file" ] && { set -a; . "$env_file"; set +a; }
dc() { docker compose --env-file "$env_file" "$@"; }
# A module service's base URL: its container address (no ports published), found by its aidenhq.service label.
svc() {
  local id ip
  id="$(docker ps -q --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-aidenhq}" --filter "label=aidenhq.service=$1" | head -1)"
  ip="$([ -n "$id" ] && docker inspect "$id" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | awk '{print $1}')"
  echo "http://${ip:-not-running}:$2"
}

fails=0
check() { # name, command...
  local name="$1"; shift
  if out="$("$@" 2>&1)"; then
    printf '  ok    %s\n' "$name"
  else
    printf '  FAIL  %s  %s\n' "$name" "$(echo "$out" | tail -1 | cut -c1-160)"
    fails=$((fails + 1))
  fi
}
# A /healthz body goes to the child on stdin, never into a shell string: a detail with an apostrophe is data, not syntax.
health_has_ok() { printf '%s' "$1" | grep -q "\"$2\":{\"ok\":true"; }
sign_in_detail() { # body, service: its detail (truncated), or "-mcp unreachable"; always a failure
  printf '%s' "$1" | cut -c1-140 | grep -o '"detail":"[^"]*' | cut -d'"' -f4 | grep . || printf '%s-mcp unreachable\n' "$2"
  return 1
}
# No address or no sign-in yet: the board's Connect is what fixes it, so it is a skip rather than a failure.
unconfigured() { # body
  printf '%s' "$1" | grep -q '"state":"missing"' || printf '%s' "$1" | grep -q "isn't set up" || printf '%s' "$1" | grep -q "not connected"
}

# Installed modules (config/modules.json) and configured engines are hard failures; anything else is skipped and listed at the end. A missing config file never skips a check.
skipped=()
skip() { printf '  skip  %s\n' "$1"; skipped+=("$1"); }
module_on() { # name: installed unless modules.json says it isn't
  [ -s config/modules.json ] || return 0
  node -e 'const m=JSON.parse(require("fs").readFileSync("config/modules.json","utf8")).find(x=>x.name===process.argv[1]); process.exit(m&&!m.enabled?1:0)' "$1"
}
secrets="${AIDENHQ_SECRETS_DIR:-/nonexistent}"
# A connection's `health_probes` (module.yaml) via POST /v1/health/probe with the host's health_probe_key sent from stdin (never in argv). Prints nothing on success; exit 0 ok, 1 failed, 3 skipped (no agent holds the tool).
probe() { # name
  local out code
  out="$(printf 'x-health-key: %s\n' "$(cat "$secrets/health_probe_key" 2>/dev/null)" \
    | curl -sS -m 60 -w '\n%{http_code}' -X POST -H @- -H 'content-type: application/json' -d "{\"probe\":\"$1\"}" http://10.231.0.1:3130/v1/health/probe 2>&1)" || { printf '%s\n' "$out" | tail -1; return 1; }
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  case "$code" in
    200) printf '%s' "$out" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);if(!r.ok)console.log(r.error||"failed");process.exit(r.ok?0:1)})' ;;
    409) printf '%s\n' "$out"; return 3 ;;
    *) printf '%s\n' "$out"; return 1 ;;
  esac
}
probe_check() { # check name, probe name
  local out rc
  out="$(probe "$2")"; rc=$?
  case "$rc" in
    0) printf '  ok    %s\n' "$1" ;;
    3) skip "$1 ($out)" ;;
    *) printf '  FAIL  %s  %s\n' "$1" "$(echo "$out" | tail -1 | cut -c1-160)"; fails=$((fails + 1)) ;;
  esac
}

# Every module service answers /healthz: reads the compiled compose's services carrying `aidenhq.module` and no `profiles` (on_demand ones start by `compose run`). The verdict is Docker's HEALTHCHECK; reachability is proven through the kernel's resolver, at the hostname a connection actually caches. A service's port comes from its `expose`, else from a connection that names it; a service with neither is listed, never failed.
module_services() { # one "<module> <service> <port> <hosts>" line per module service the compiled compose runs
  dc config --format json 2>/dev/null | node -e '
let d = "";
process.stdin.on("data", (c) => (d += c)).on("end", () => {
  let services;
  try { services = JSON.parse(d).services ?? {}; } catch { console.log("__unreadable__"); return; }
  const ports = {};
  try {
    for (const c of Object.values(JSON.parse(require("fs").readFileSync("config/kernel/connections.json", "utf8")))) {
      try { const u = new URL(c.url); ports[u.hostname] = u.port || "80"; } catch {}
    }
  } catch {}
  for (const s of Object.values(services)) {
    const l = s.labels ?? {};
    if (!l["aidenhq.module"] || [s.profiles ?? []].flat().length) continue;
    const service = l["aidenhq.service"] ?? "?";
    const key = service.startsWith(`${l["aidenhq.module"]}-`) ? service : `${l["aidenhq.module"]}-${service}`;
    const port = [s.expose ?? []].flat().map((p) => String(p).split("/")[0])[0] ?? [service, key].map((n) => ports[n]).find(Boolean) ?? "";
    // The hostnames a connection URL uses for this service are the resolver cache keys a call reads; fall back to the compose key.
    const hosts = [service, key].filter((n, i, a) => ports[n] && a.indexOf(n) === i).join(",") || key;
    console.log(`${l["aidenhq.module"]} ${service} ${port || "-"} ${hosts}`);
  }
});'
}
# The container's state and Docker health (`none` without a HEALTHCHECK), chosen by compose labels, never a guessed name.
module_service_state() { # module, service -> "<running> <health>"; "absent none" without a container
  local id
  # Running first (a recreated one may still be listed), then any; never a `compose run` one-off.
  id="$(docker ps -q --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-aidenhq}" \
    --filter "label=com.docker.compose.oneoff=False" --filter "label=aidenhq.module=$1" --filter "label=aidenhq.service=$2" | head -1)"
  [ -n "$id" ] || id="$(docker ps -aq --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-aidenhq}" \
    --filter "label=com.docker.compose.oneoff=False" --filter "label=aidenhq.module=$1" --filter "label=aidenhq.service=$2" | head -1)"
  [ -n "$id" ] || { printf 'absent none'; return; }
  docker inspect -f '{{if .State.Running}}running{{else}}stopped{{end}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || printf 'absent none'
}
# A module service answers through the kernel's resolver (POST /v1/health/reach): docker inspect cannot see a replaced
# container whose old address still accepts connections but no longer belongs to the service.
reach() { # module, service, port, hosts (comma-separated resolver hostnames; empty: the module-qualified service)
  local out code hosts_json
  hosts_json="[]"
  [ -n "${4:-}" ] && hosts_json="[\"${4//,/\",\"}\"]"
  out="$(printf 'x-health-key: %s\n' "$(cat "$secrets/health_probe_key" 2>/dev/null)" \
    | curl -sS -m 10 -w '\n%{http_code}' -X POST -H @- -H 'content-type: application/json' \
      -d "{\"module\":\"$1\",\"service\":\"$2\",\"port\":$3,\"hosts\":$hosts_json}" http://10.231.0.1:3130/v1/health/reach 2>&1)" || { printf '%s\n' "$out" | tail -1; return 1; }
  code="${out##*$'\n'}"; out="${out%$'\n'*}"
  # The kernel before this check existed answers 404: an apply's baseline runs this script against it, so fall back to
  # Docker's verdict rather than recording every service as already failing and losing the post-switch regression check.
  if [ "$code" = 404 ] && printf '%s' "$out" | grep -q 'no such route'; then return 3; fi
  [ "$code" = 200 ] || { printf '%s\n' "$out" | tail -1; return 1; }
  printf '%s' "$out" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);if(!r.ok)console.log(r.error||"not addressable through the kernel");process.exit(r.ok?0:1)})'
}
module_services_check() {
  local model mod svc port hosts state why rc
  model="$(module_services)"
  if [ -z "$model" ] || [ "$model" = "__unreadable__" ]; then
    skip "module services (the compiled compose could not be read)"
    return
  fi
  while read -r mod svc port hosts; do
    [ -n "$mod" ] || continue
    [ "$port" = "-" ] && port=""
    state="$(module_service_state "$mod" "$svc")"
    # Named `<module>/<service>`: two modules can each declare `api`, and a baseline line for one must not excuse the other.
    case "$state" in
      "running healthy"|"running none")
        if [ -n "$port" ]; then
          if why="$(reach "$mod" "$svc" "$port" "$hosts")"; then printf '  ok    module service %s/%s\n' "$mod" "$svc"
          else
            rc=$?
            if [ "$rc" = 3 ]; then
              if [ "$state" = "running none" ]; then skip "module service $mod/$svc (its image declares no health check and the kernel has no reach check)"
              else printf '  ok    module service %s/%s\n' "$mod" "$svc"; fi
            else printf '  FAIL  module service %s/%s  %s: %s\n' "$mod" "$svc" "$state" "${why:-not addressable through the kernel}"; fails=$((fails + 1)); fi
          fi
        elif [ "$state" = "running none" ]; then skip "module service $mod/$svc (its image declares no health check and no port)"
        else printf '  ok    module service %s/%s\n' "$mod" "$svc"; fi ;;
      "absent none") printf '  FAIL  module service %s/%s  no container\n' "$mod" "$svc"; fails=$((fails + 1)) ;;
      *) printf '  FAIL  module service %s/%s  %s\n' "$mod" "$svc" "$state"; fails=$((fails + 1)) ;;
    esac
  done <<< "$model"
}
echo "AidenHQ health"
check "paperclip http (127.0.0.1:3100)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3100/api/health | grep -q "\"status\":\"ok\""'
check "paperclip bootstrap (account claimed)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3100/api/health | grep -q "\"bootstrapStatus\":\"ready\""'
module_services_check

if module_on meetings; then
  ops_health="$(curl -s -m 10 "$(svc ops-mcp 8080)/healthz" 2>/dev/null)"
  check "ops-mcp reachable" test -n "$ops_health"
  for k in sqlite_writable transcripts_readable paperclip_api; do
    check "ops-mcp $k" health_has_ok "$ops_health" "$k"
  done
  # An unmounted vault (VAULT_FOLDERS blank) is not set up yet, not a failure: skipped like an unconfigured connection, else an upgrade would fail a baseline-passing check and roll back.
  if unconfigured "$ops_health"; then
    for k in vault_available vault_writable; do skip "ops-mcp $k (vault not configured)"; done
  else
    for k in vault_available vault_writable; do check "ops-mcp $k" health_has_ok "$ops_health" "$k"; done
  fi
else
  skip "ops-mcp (meetings module not installed)"
fi

check "kernel (10.231.0.1:3130)" sh -c 'curl -fsS --max-time 5 http://10.231.0.1:3130/healthz | grep -qx ok'
# The newest apply generation (ops/lib/generations.sh): `failed` = failed its health check and its revert didn't take over.
gen_file="${AIDENHQ_STATE_DIR:-$HOME/.local/state/aidenhq}/generations.jsonl"
if [ -s "$gen_file" ]; then
  check "last apply generation" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").at(-1)); if (r.health === "failed") { console.log(`generation ${r.n} failed: ${r.reason ?? "see its apply log"}`); process.exit(1); }' "$gen_file"
fi

g_health="$(curl -s -m 10 "$(svc google-workspace-mcp 8081)/healthz" 2>&1)"
if echo "$g_health" | grep -q '"ok":true'; then
  probe_check "gmail read (1 message)" gmail
  probe_check "google calendar read" calendar
  atoken="$(cat "${AIDENHQ_SECRETS_DIR:-/nonexistent}/google_auth_token" 2>/dev/null)"
  if [ -n "$atoken" ]; then
    accounts="$(curl -s -m 10 -H "Authorization: Bearer $atoken" "$(svc google-workspace-mcp 8081)/auth/status" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{for(const a of JSON.parse(d).accounts)console.log(a.email+' '+a.state)}catch(e){console.log('? '+e.message)}})" 2>/dev/null)"
    while read -r email state; do
      [ -n "$email" ] || continue
      check "google sign-in $email" sh -c "[ '$state' = ok ] || { echo '$state: reconnect it from the board (http://127.0.0.1:3121)'; exit 1; }"
    done <<< "$accounts"
  fi
else
  printf '  skip  google workspace (not connected: %s)\n' "$(echo "$g_health" | cut -c1-80)"
fi

s_health="$(curl -s -m 10 "$(svc slack-mcp 8082)/healthz" 2>&1)"
if echo "$s_health" | grep -q '"ok":true'; then
  # The host's read-only endpoint (its own token): /mcp needs an agent's key.
  stoken="$(cat "${AIDENHQ_SECRETS_DIR:-/nonexistent}/slack_mcp_read_token" 2>/dev/null)"
  check "slack read (own profile)" sh -c "node scripts/dev/mcp-call.ts '$(svc slack-mcp 8082)/mcp/read' slack_read_user_profile '{\"response_format\":\"concise\"}' '$stoken' >/dev/null"
else
  printf '  skip  slack (not connected: %s)\n' "$(echo "$s_health" | cut -c1-80)"
fi

p_health="$(curl -s -m 10 "$(svc primer-mcp 8084)/healthz" 2>&1)"
if echo "$p_health" | grep -q '"ok":true'; then
  # The Engineer jobs' read-only endpoint (the kernel forwards their calls there), with its own token: /mcp needs an agent's key.
  prtoken="$(cat "${AIDENHQ_SECRETS_DIR:-/nonexistent}/primer_mcp_read_token" 2>/dev/null)"
  check "primer (whoami)" sh -c "node scripts/dev/mcp-call.ts '$(svc primer-mcp 8084)/mcp/read' primer_whoami '{}' '$prtoken' >/dev/null"
  check "primer (runner, read-only)" sh -c "curl -fsS -X POST '$(svc primer-mcp 8084)/mcp/read' -H 'Authorization: Bearer $prtoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q primer_get_document"
else
  printf '  skip  primer (not connected: %s)\n' "$(echo "$p_health" | cut -c1-80)"
fi

# The one connector (module connections): each connection it serves answers /c/<connection>/healthz: connected, else its sign-in detail, else skip while off or unaddressed.
cid="$(docker ps -q --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-aidenhq}" --filter label=aidenhq.module=connections --filter label=aidenhq.service=connector | head -1)"
if [ -n "$cid" ]; then
  ip="$(docker inspect "$cid" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | awk '{print $1}')"
  at="http://${ip:-not-running}:8080"
  # The instance's own config dir (AIDENHQ_CONFIG_DIR), as compile writes it; an unreadable table is said, never silently empty.
  conns="${AIDENHQ_CONFIG_DIR:-config}/kernel/connections.json"
  if [ ! -r "$conns" ]; then
    printf '  warn  connector connections (%s is unreadable: its connections are unchecked)\n' "$conns"
  fi
  for conn in $(node -e 'for (const [k, c] of Object.entries(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")))) if (c.remote) console.log(k)' "$conns" 2>/dev/null); do
    up_health="$(curl -s -m 10 "$at/c/$conn/healthz" 2>&1)"
    if echo "$up_health" | grep -q '"ok":true'; then
      check "$conn (connected)" true
    elif echo "$up_health" | grep -q '"ok":false' && ! unconfigured "$up_health"; then
      check "$conn sign-in" sign_in_detail "$up_health" "$conn"
    else
      printf '  skip  %s (off, or its address is not set: its setup on the board)\n' "$conn"
    fi
  done
fi

# Grafana via the kernel; listing tools signs in without running a query.
gf_health="$(curl -s -m 10 "$(svc grafana-mcp 8087)/healthz" 2>/dev/null)"
if echo "$gf_health" | grep -q '"ok":true'; then
  gftoken="$(cat "${AIDENHQ_SECRETS_DIR:-/nonexistent}/grafana_mcp_token" 2>/dev/null)"
  check "grafana (read tools)" sh -c "curl -fsS -m 30 -X POST '$(svc grafana-mcp 8087)/mcp/read' -H 'Authorization: Bearer $gftoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q query_prometheus"
elif echo "$gf_health" | grep -q '"ok":false' && ! unconfigured "$gf_health"; then
  check "grafana sign-in" sign_in_detail "$gf_health" grafana
else
  printf '  skip  grafana (off, or its address is not set: its setup on the board)\n'
fi

# ClickHouse via the kernel; listing tools signs in without running a query.
ch_health="$(curl -s -m 10 "$(svc clickhouse-mcp 8088)/healthz" 2>/dev/null)"
if echo "$ch_health" | grep -q '"ok":true'; then
  chtoken="$(cat "${AIDENHQ_SECRETS_DIR:-/nonexistent}/clickhouse_mcp_token" 2>/dev/null)"
  check "clickhouse (read tools)" sh -c "curl -fsS -m 30 -X POST '$(svc clickhouse-mcp 8088)/mcp/read' -H 'Authorization: Bearer $chtoken' -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}' | grep -q run_select_query"
elif echo "$ch_health" | grep -q '"ok":false' && ! unconfigured "$ch_health"; then
  check "clickhouse sign-in" sign_in_detail "$ch_health" clickhouse
else
  printf '  skip  clickhouse (off, or its address is not set: its setup on the board)\n'
fi

gh_health="$(curl -s -m 10 "$(svc github 8086)/healthz" 2>&1)"
if echo "$gh_health" | grep -q '"ok":true'; then
  probe_check "github (whoami; if GitHub rejected the token, paste a new one in the GitHub setup on the board)" github
else
  printf '  skip  github (not connected: %s)\n' "$(echo "$gh_health" | cut -c1-80)"
fi

# The kernel admin endpoint: /healthz answers ok, and /auth/sign-in is either the accounts page (200 with "Sign in") or, under
# `login: oidc`, a 303 to this same host's /auth/oidc/start. One request, read without following the redirect (no -f: a 303 must
# not exit non-zero); any other status, body or location is a failure.
kernel_admin_ok() {
  local health out meta body code location
  health="$(curl -fsS --max-time 5 http://127.0.0.1:3120/healthz)" || return 1
  [[ "$health" == *ok* ]] || return 1
  out="$(curl -sS --max-time 10 -w '\n%{http_code} %{redirect_url}' -H "Host: 127.0.0.1:3120" http://127.0.0.1:3120/auth/sign-in)" || return 1
  meta="${out##*$'\n'}" body="${out%$'\n'*}"
  code="${meta%% *}" location="${meta#* }"
  case "$code" in
    200) [[ "$body" == *"Sign in"* ]] ;;
    # The kernel's provider start, on this host and this port: path /auth/oidc/start with an optional ?next=.
    303) [[ "$location" =~ ^http://127\.0\.0\.1:3120/auth/oidc/start(\?.*)?$ ]] ;;
    *) return 1 ;;
  esac
}

check "board (127.0.0.1:3121)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3121/healthz | grep -q ok' # reads need a sign-in
check "kernel admin (127.0.0.1:3120)" kernel_admin_ok

# The gate (config/gate.json exists only with settings.edge) reaches the kernel's sign-in listener on 127.0.0.1:3129 and answers /healthz.
if [ -f config/gate.json ]; then
  check "kernel sign-in listener for the gate (127.0.0.1:3129)" sh -c 'curl -fsS --max-time 5 http://127.0.0.1:3129/healthz | grep -q ok || { echo "nothing answers on 127.0.0.1:3129: the gate cannot sign anyone in; check the kernel (systemctl --user status aidenhq-kernel)"; exit 1; }'
fi


if module_on meetings; then
  check "watcher webhook configured" test -s "$secrets/meetings_meeting_scan_webhook_url"
else
  skip "watcher webhook (meetings module not installed)"
fi
if systemctl --user list-unit-files aidenhq-transcripts.path >/dev/null 2>&1; then
  check "transcript watcher active" systemctl --user is-active --quiet aidenhq-transcripts.path
else
  printf '  skip  transcript watcher (not installed)\n'
fi
# The off-host backup (installed while backup_repository is set): its last run must not have failed.
if [ -e "$HOME/.config/systemd/user/aidenhq-backup.timer" ]; then
  check "off-host backup timer active" systemctl --user is-active --quiet aidenhq-backup.timer
  check "off-host backup last run ok" sh -c '! systemctl --user is-failed --quiet aidenhq-backup.service'
else
  printf '  skip  off-host backup (backup_repository not set)\n'
fi
# A user timer's unit must run the applied checkout's script, not the one recorded at install: apply writes the unit's last EnvironmentFile= and systemd reads it last. `env` (default: same stem as `name`) is the per-apply env file stem; a multi-script unit has one.
split_argv() { # a systemd-printed argv[] string -> argv, on unquoted whitespace; a quote only groups
  local s="$1" word="" q="" c i=0
  while [ "$i" -lt "${#s}" ]; do
    c="${s:i:1}"; i=$((i + 1))
    if [ -n "$q" ]; then
      if [ "$c" = "$q" ]; then q=""; else word+="$c"; fi
    elif [ "$c" = " " ] || [ "$c" = $'\t' ]; then
      [ -z "$word" ] || argv+=("$word"); word=""
    elif [ "$c" = '"' ] || [ "$c" = "'" ]; then
      q="$c"
    else
      word+="$c"
    fi
  done
  [ -z "$word" ] || argv+=("$word")
}
# A duration GNU timeout accepts (`5m`, `.5m`, `0.5`, `3e2s`, `1e-2h`).
DURATION_RE='^([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?[smhd]?$'

unit_runs_applied() { # service, name [env]
  local service="$1" name="$2" env="${3:-$2}" line path argv_text executable program script applied i
  local -a argv
  line="$(systemctl --user show "$service" -p ExecStart --value 2>/dev/null)" \
    || { echo "could not read $service's ExecStart"; return 1; }
  # A unit with several ExecStart= lines prints them one per line: read the one running this script, matched on the printed argument.
  if [ "$(printf '%s\n' "$line" | grep -c 'argv\[\]=')" -gt 1 ]; then
    # The script may be followed by arguments: match a path boundary, not only end of line.
    line="$(printf '%s\n' "$line" | grep "argv\[\]=.*ops/$name\.sh\\(\"\| \|;\|$\\)\|argv\[\]=.*ops/$name\.sh\$" | head -1)"
    [ -n "$line" ] || { echo "$service runs no ops/$name.sh"; return 1; }
  fi
  # systemd prints the executable and its argv: check argv[0] is that executable, then follow env to its program and take a shell's first script argument, not a later path ending in ops/<name>.sh. A command string is refused.
  path="$(sed -n 's/.*path=\([^ ;]*\).*/\1/p' <<< "$line")"
  argv_text="$(sed -n 's/.*argv\[\]=\([^;]*\).*/\1/p' <<< "$line")"
  # systemd shows ${AIDENHQ_DIR} unexpanded: resolve it as the unit does (its default, then its environment files in order).
  local dir="$HOME/aidenhq" f v
  for f in "$HOME/.config/aidenhq-checkout.env" "$HOME/.config/aidenhq-$env.env"; do
    v="$(sed -n 's/^AIDENHQ_DIR=//p' "$f" 2>/dev/null | tail -1)"
    [ -z "$v" ] || dir="$v"
  done
  # Split on unquoted whitespace like systemd so a checkout path with a space stays one argument; substitute the checkout AFTER the split. Nothing is evaluated.
  argv=()
  split_argv "$argv_text"
  # Quote the replacement: since bash 5.2 an unquoted `&` means the matched text (patsub_replacement), breaking checkouts like /home/me/A&B.
  for i in "${!argv[@]}"; do argv[i]="${argv[i]//\$\{AIDENHQ_DIR\}/"$dir"}"; done
  [ -n "$path" ] && [ "${#argv[@]}" -gt 0 ] || { echo "the unit's ExecStart has no executable or argv: $line"; return 1; }
  executable="$(realpath "$path" 2>/dev/null || printf '%s' "$path")"
  program="$(realpath "${argv[0]}" 2>/dev/null || command -v "${argv[0]}" 2>/dev/null || printf '%s' "${argv[0]}")"
  [ "$executable" = "$program" ] \
    || { echo "the unit starts $executable, but its argv names $program: $line"; return 1; }
  program="$executable"
  i=1
  # Unwrap `timeout` first (skip its options, the duration, a leading `--`) so the env/shell handling sees the command it runs.
  if [ "$(basename "$program")" = timeout ]; then
    # GNU timeout is `timeout [OPTION]... DURATION COMMAND...`: a `--` before the duration only ends options, one after it is the command.
    duration=""
    options_done=""
    while [ "$i" -lt "${#argv[@]}" ]; do
      arg="${argv[i]}"
      if [ -n "$options_done" ]; then
        # After `--` the next token is the duration, so `timeout -- --verbose 5m cmd` is rejected as GNU does.
        printf '%s' "$arg" | grep -Eq "$DURATION_RE" \
          || { echo "the unit's timeout duration is not one timeout accepts ($arg): $line"; return 1; }
        duration="$arg"; i=$((i + 1)); break
      fi
      case "$arg" in
        --) options_done=1; i=$((i + 1)) ;; # end of options; the duration still comes next
        -s|--signal|-k|--kill-after) i=$((i + 2)) ;;
        --signal=*|--kill-after=*|-s?*|-k?*) i=$((i + 1)) ;;
        --foreground|--preserve-status|-v|--verbose) i=$((i + 1)) ;;
        -*) echo "cannot resolve the command from timeout option $arg: $line"; return 1 ;;
        *) printf '%s' "$arg" | grep -Eq "$DURATION_RE" \
             || { echo "the unit's timeout duration is not one timeout accepts ($arg): $line"; return 1; }
           duration="$arg"; i=$((i + 1)); break ;;
      esac
    done
    [ -n "$duration" ] || { echo "the unit's ExecStart names no duration after timeout: $line"; return 1; }
    program="${argv[i]:-}"
    [ -n "$program" ] && [ "$program" != "--" ] || { echo "the unit's ExecStart names no command after timeout: $line"; return 1; }
    i=$((i + 1))
  fi
  if [ "$(basename "$program")" = env ]; then
    while [ "$i" -lt "${#argv[@]}" ]; do
      case "${argv[i]}" in
        --) i=$((i + 1)); program="${argv[i]:-}"; i=$((i + 1)); break ;;
        --unset=*|--chdir=*|--argv0=*|--env0-from=*) i=$((i + 1)) ;;
        --unset|--chdir|--argv0|-u|-C|-a|-P) i=$((i + 2)) ;;
        -P?*|-u?*|-C?*|-a?*) i=$((i + 1)) ;;
        --ignore-environment|-i|-0|--null|-v|--debug|-) i=$((i + 1)) ;;
        -S|--split-string) echo "cannot resolve the script from env --split-string: $line"; return 1 ;;
        --*|-*) echo "cannot resolve the script from unsupported env option ${argv[i]}: $line"; return 1 ;;
        *=*) i=$((i + 1)) ;;
        *) program="${argv[i]}"; i=$((i + 1)); break ;;
      esac
    done
    [ -n "$program" ] || { echo "the unit's ExecStart names no program after env: $line"; return 1; }
  fi
  case "$(basename "$program")" in
    sh|bash|dash|zsh|ksh)
      script=""
      while [ "$i" -lt "${#argv[@]}" ]; do
        case "${argv[i]}" in
          --) i=$((i + 1)); script="${argv[i]:-}"; break ;;
          -c|--command|-s|--stdin|-[!-]*c*) echo "the unit's ExecStart runs a command string, not ops/$name.sh: $line"; return 1 ;;
          -o|-O|+o|+O) i=$((i + 2)) ;;
          -*) i=$((i + 1)) ;;
          *) script="${argv[i]}"; break ;;
        esac
      done
      ;;
    *) script="$program" ;;
  esac
  [ -n "$script" ] || { echo "the unit's ExecStart names no script: $line"; return 1; }
  case "$script" in
    */"ops/$name.sh") ;;
    *) echo "the unit runs $script, not ops/$name.sh: $line"; return 1 ;;
  esac
  script="$(realpath "$script" 2>/dev/null || printf '%s' "$script")"
  applied="$(realpath "$repo/ops/$name.sh" 2>/dev/null || printf '%s' "$repo/ops/$name.sh")"
  [ "$script" = "$applied" ] || { echo "the unit runs $script, not $applied"; return 1; }
}

# The Docker prune runs the unit's scripts from the checkout the last apply applied, not the install-time one.
if [ -e "$HOME/.config/systemd/user/prune-docker.timer" ]; then
  check "docker prune timer runs the applied checkout's prune script" unit_runs_applied prune-docker.service prune-docker prune-docker
else
  printf '  skip  docker prune (timer not installed)\n'
fi
if module_on monitoring; then
  if [ -e "$HOME/.config/systemd/user/aidenhq-host-metrics.timer" ]; then
    check "host metrics timer runs the applied checkout" unit_runs_applied aidenhq-host-metrics.service host-metrics
  else
    printf '  skip  host metrics (timer not installed)\n'
  fi
else
  printf '  skip  host metrics (monitoring module not installed)\n'
fi
if module_on security; then
  if [ -e "$HOME/.config/systemd/user/aidenhq-security-sbom.timer" ]; then
    check "security sbom timer runs the applied checkout" unit_runs_applied aidenhq-security-sbom.service security-sbom
  else
    printf '  skip  security sbom (timer not installed)\n'
  fi
else
  printf '  skip  security sbom (security module not installed)\n'
fi

echo
[ "${#skipped[@]}" -eq 0 ] || printf 'Skipped (not configured): %s\n' "$(printf '%s; ' "${skipped[@]}" | sed 's/; $//')"
[ "$fails" -eq 0 ] && echo "All checks passed." || { echo "$fails check(s) failed."; exit 1; }
