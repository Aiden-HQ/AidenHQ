#!/usr/bin/env bash
# The rehearsal VM's egress lock (plan p8 Task 11 up.ts: "sets nftables first, before anything restored can start").
# Default DROP for everything leaving eth0 (every packet, not only new connections: a flow opened before the lock does not survive it) (host processes and every container), except: established replies, private
# addresses, Hetzner's resolvers, NTP, and the allow set (OpenRouter for the eval key, GitHub + ghcr.io for the release and
# its images). Each vendor gets a named set with its own counter in front of the drop: the vendor-call counter. A vendor
# connection can never be established, so a restored TDLib/WhatsApp session or a placeholder token never reaches its vendor.
#   nft-rehearsal.sh apply open load the table in OPEN mode: every vendor set dropped and counted, everything else allowed (the
#                               restore's builds, apt and image pulls need the internet). Telegram and Meta (WhatsApp) are
#                               matched by their published ranges, so the restored TDLib and WhatsApp sessions never connect.
#   nft-rehearsal.sh apply lock LOCK mode (default): the same, then DROP everything not allowed. Switch to it once the restore
#                               and the image pulls are done, before the scenario and the cutover.
#   nft-rehearsal.sh apply offline  LOCK with an empty allow set: nothing leaves, not even GitHub or ghcr.io (the offline mirror install;
#                               never persisted, and `refresh` puts the allow set back)
#   nft-rehearsal.sh refresh    re-resolve the name sets (CDN addresses move; run every 5 min during the rehearsal)
#   nft-rehearsal.sh persist    LOCK mode only: save the table to /etc/rehearsal-egress.nft, load it at every boot from a unit
#                               ordered before Docker and the network (so a reboot never runs restored data unlocked), mask the
#                               stock nftables.service (its /etc/nftables.conf starts with `flush ruleset`), and refresh the
#                               name sets every 5 minutes from a timer (re-saving the file)
#   nft-rehearsal.sh locked     exit 0 only when the LOCK table is loaded (scripts that touch restored data check it first)
#   nft-rehearsal.sh counters   per-set packet counts (new connections) + the catch-all drop count, as TSV
#   nft-rehearsal.sh drops      the last 200 dropped destinations from the kernel log, counted
#   nft-rehearsal.sh off        remove the table (teardown only; never while restored data is on the VM)
set -euo pipefail
T=rehearsal
ALLOW_NAMES=(openrouter.ai github.com api.github.com codeload.github.com objects.githubusercontent.com release-assets.githubusercontent.com
  ghcr.io pkg-containers.githubusercontent.com
  pipelines.actions.githubusercontent.com broker.actions.githubusercontent.com results-receiver.actions.githubusercontent.com vstoken.actions.githubusercontent.com
  # A runner talks to its org's own Actions shard (`pipelinesghubeus<N>`, from the registration answer), one address per shard.
  pipelinesghubeus{1..60}.actions.githubusercontent.com)
# Vendor names: counted, then dropped. Telegram and Meta are matched by their published ranges below as well.
declare -A VENDOR_NAMES=(
  [slack]="slack.com api.slack.com wss-primary.slack.com wss-backup.slack.com files.slack.com edgeapi.slack.com"
  [telegram_bot]="api.telegram.org"
  [google]="www.googleapis.com oauth2.googleapis.com gmail.googleapis.com accounts.google.com docs.googleapis.com fcm.googleapis.com"
  [microsoft]="graph.microsoft.com login.microsoftonline.com"
  [linear]="api.linear.app mcp.linear.app"
  [notion]="api.notion.com mcp.notion.com"
  [atlassian]="api.atlassian.com auth.atlassian.com mcp.atlassian.com"
  [hubspot]="api.hubapi.com mcp.hubspot.com"
  [push]="web.push.apple.com updates.push.services.mozilla.com"
  [tailscale]="controlplane.tailscale.com login.tailscale.com log.tailscale.io derp1.tailscale.com"
  [cloudflare]="api.cloudflare.com"
)
TELEGRAM4="149.154.160.0/20, 91.108.4.0/22, 91.108.8.0/22, 91.108.12.0/22, 91.108.16.0/22, 91.108.20.0/22, 91.108.56.0/22, 91.105.192.0/23, 95.161.64.0/20, 185.76.151.0/24"
TELEGRAM6="2001:67c:4e8::/48, 2001:b28:f23c::/47, 2001:b28:f23f::/48, 2a0a:f280::/32"
META4="31.13.24.0/21, 31.13.64.0/18, 45.64.40.0/22, 57.144.0.0/14, 66.220.144.0/20, 69.63.176.0/20, 69.171.224.0/19, 74.119.76.0/22, 102.132.96.0/20, 103.4.96.0/22, 129.134.0.0/16, 147.75.208.0/20, 157.240.0.0/16, 163.70.128.0/17, 163.77.128.0/17, 173.252.64.0/18, 179.60.192.0/22, 185.60.216.0/22, 185.89.216.0/22, 204.15.20.0/22"
META6="2a03:2880::/32, 2620:0:1c00::/40, 2c0f:ef78::/32"

resolve() { # name... -> "a, b, c" for the v4 or v6 family
  local fam="$1"; shift
  local out=()
  for n in "$@"; do
    while read -r ip; do [ -n "$ip" ] && out+=("$ip"); done < <(getent ahosts${fam} "$n" 2>/dev/null | awk '{print $1}' | sort -u)
  done
  [ "$fam" = v6 ] && printf '%s\n' "${out[@]}" | grep : | sort -u | paste -sd, - | sed 's/,/, /g' && return
  printf '%s\n' "${out[@]}" | grep -v : | sort -u | paste -sd, - | sed 's/,/, /g'
}
# GitHub's published IPv4 ranges for web, api, git and packages (api.github.com/meta, 2026-12-07): github.com rotates across them
# (also into Azure /32s) faster than the 5-min name refresh.
GITHUB4="135.235.149.144/28, 140.82.112.0/20, 140.82.112.33/32, 140.82.112.34/32, 140.82.113.33/32, 140.82.113.34/32, 140.82.114.33/32, 140.82.114.34/32, 140.82.121.33/32, 140.82.121.34/32, 143.55.64.0/20, 172.130.153.16/28, 172.130.18.192/28, 172.130.201.80/28, 172.130.45.112/28, 172.130.99.48/28, 172.139.64.112/28, 172.182.252.130/32, 172.182.252.133/32, 172.182.252.135/32, 172.182.252.136/32, 172.182.252.137/32, 172.194.155.208/28, 172.194.218.192/28, 185.199.108.0/22, 192.30.252.0/22, 192.30.255.164/31, 20.169.109.160/28, 20.172.24.160/28, 20.175.192.146/32, 20.175.192.147/32, 20.175.192.149/32, 20.175.192.150/32, 20.199.39.227/32, 20.199.39.228/32, 20.199.39.231/32, 20.199.39.232/32, 20.200.245.241/32, 20.200.245.244/32, 20.200.245.245/32, 20.200.245.247/32, 20.200.245.248/32, 20.205.243.160/32, 20.205.243.161/32, 20.205.243.164/32, 20.205.243.166/32, 20.205.243.168/32, 20.207.73.81/32, 20.207.73.82/32, 20.207.73.83/32, 20.207.73.85/32, 20.207.73.86/32, 20.208.89.80/28, 20.217.135.0/32, 20.217.135.1/32, 20.217.135.4/32, 20.217.135.5/32, 20.233.83.145/32, 20.233.83.146/32, 20.233.83.147/32, 20.233.83.148/32, 20.233.83.149/32, 20.247.166.64/28, 20.250.119.67/32, 20.250.119.68/32, 20.250.119.72/32, 20.250.119.73/32, 20.254.76.112/28, 20.26.156.210/32, 20.26.156.211/32, 20.26.156.213/32, 20.26.156.214/32, 20.26.156.215/32, 20.26.58.32/28, 20.26.68.64/28, 20.27.163.208/28, 20.27.177.113/32, 20.27.177.116/32, 20.27.177.117/32, 20.27.177.118/32, 20.27.177.119/32, 20.29.134.17/32, 20.29.134.18/32, 20.29.134.19/32, 20.29.134.22/32, 20.29.134.23/32, 20.6.7.16/28, 20.64.190.224/28, 20.87.245.0/32, 20.87.245.1/32, 20.87.245.2/32, 20.87.245.4/32, 20.87.245.6/32, 4.149.173.80/28, 4.158.254.48/28, 4.159.108.160/28, 4.159.197.192/28, 4.163.8.144/28, 4.186.157.192/28, 4.187.247.160/28, 4.195.217.80/28, 4.196.32.112/28, 4.207.215.240/28, 4.208.26.193/32, 4.208.26.196/32, 4.208.26.197/32, 4.208.26.198/32, 4.208.26.200/32, 4.209.111.112/28, 4.209.112.0/28, 4.225.11.194/32, 4.225.11.196/32, 4.225.11.199/32, 4.225.11.200/32, 4.225.11.201/32, 4.225.187.240/28, 4.225.189.240/28, 4.228.31.144/32, 4.228.31.145/32, 4.228.31.149/32, 4.228.31.150/32, 4.228.31.152/32, 4.234.31.128/28, 4.234.31.32/28, 4.234.47.112/28, 4.236.95.112/28, 4.237.22.32/32, 4.237.22.34/32, 4.237.22.36/32, 4.237.22.38/32, 4.237.22.40/32, 4.249.131.163/32, 4.249.131.164/32, 4.249.131.166/32, 4.249.131.167/32, 40.121.125.128/28, 40.121.125.144/28, 40.121.125.160/28, 40.121.125.176/28, 40.121.125.192/28, 40.121.125.208/28, 40.121.125.32/28, 48.200.82.112/28, 48.202.10.80/28, 48.202.248.34/32, 48.202.248.38/32, 48.202.248.39/32, 48.202.248.40/32, 48.202.91.176/28, 48.204.201.2/32, 48.204.201.5/32, 48.204.201.6/32, 48.204.201.9/32, 57.155.223.240/28, 57.166.80.144/28, 74.158.248.0/28, 74.161.79.192/28"
# elements [offline]: the nft commands that (re)fill every name set, from names resolved NOW (before any table is touched). They run as one
# `nft -f` transaction (in apply: the same one that replaces the table), so a set is never empty between its flush and its refill. A name
# set that resolved to nothing is left as it was (a failed lookup never opens a vendor).
elements() {
  local offline="${1:-}" v
  fillcmd() { # set family extra-ranges names...
    local set="$1" fam="$2" extra="$3" ips; shift 3
    ips="$(resolve "$fam" "$@")"; [ -z "$extra" ] || ips="${ips:+$ips, }$extra"
    [ -n "$ips" ] || return 0
    echo "flush set inet $T $set"; echo "add element inet $T $set { $ips }"
  }
  if [ "$offline" = offline ]; then echo "flush set inet $T allow4"; echo "flush set inet $T allow6"
  else fillcmd allow4 v4 "$GITHUB4" "${ALLOW_NAMES[@]}"; fillcmd allow6 v6 "" "${ALLOW_NAMES[@]}"; fi
  for v in "${!VENDOR_NAMES[@]}"; do
    # shellcheck disable=SC2086
    fillcmd "v_${v}4" v4 "" ${VENDOR_NAMES[$v]}; fillcmd "v_${v}6" v6 "" ${VENDOR_NAMES[$v]}
  done
}
refresh() { elements | nft -f -; }
apply() {
  local mode="${1:-lock}"
  case "$mode" in open|lock|offline) ;; *) echo "mode is open, lock or offline" >&2; exit 2 ;; esac
  # offline is lock with an empty allow set (no OpenRouter, GitHub or registry either): the offline mirror install proves it reaches nothing.
  local want="$mode"; [ "$mode" = offline ] && mode=lock
  local IF; IF="$(ip -o route get 1.1.1.1 | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
  local els; els="$(elements "$( [ "$want" = offline ] && echo offline || true)")"
  local sets="" rules=""
  for v in "${!VENDOR_NAMES[@]}"; do
    sets+="  set v_${v}4 { type ipv4_addr; flags interval; auto-merge; }
  set v_${v}6 { type ipv6_addr; flags interval; auto-merge; }
"
    rules+="    ip daddr @v_${v}4 counter name c_${v} drop
    ip6 daddr @v_${v}6 counter name c_${v} drop
"
  done
  local counters=""
  for v in "${!VENDOR_NAMES[@]}" telegram meta; do counters+="  counter c_${v} { }
"; done
  # One transaction: the old table is replaced in the same commit that loads the new one, so a failed load keeps the previous policy and
  # there is never an instant without filtering. (`table` first makes the delete valid when none exists.)
  nft -f - <<EOF
table inet $T
delete table inet $T
table inet $T {
$counters  counter c_drop { }
  set allow4 { type ipv4_addr; flags interval; auto-merge; }
  set allow6 { type ipv6_addr; flags interval; auto-merge; }
  set v_telegram4 { type ipv4_addr; flags interval; elements = { $TELEGRAM4 } }
  set v_telegram6 { type ipv6_addr; flags interval; elements = { $TELEGRAM6 } }
  set v_meta4 { type ipv4_addr; flags interval; elements = { $META4 } }
  set v_meta6 { type ipv6_addr; flags interval; elements = { $META6 } }
$sets
  chain egress {
    # Replies to connections that came in (ssh to the VM) only: a connection this host opened before the lock is not carried over it.
    ct state established,related ct direction reply accept
    ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8, 169.254.0.0/16 } accept
    ip6 daddr { fc00::/7, fe80::/10, ::1 } accept
    ip daddr { 185.12.64.1, 185.12.64.2 } meta l4proto { tcp, udp } th dport 53 accept
    ip6 daddr { 2a01:4ff:ff00::add:1, 2a01:4ff:ff00::add:2 } meta l4proto { tcp, udp } th dport 53 accept
    udp dport 123 accept
    ip daddr @v_telegram4 counter name c_telegram drop
    ip6 daddr @v_telegram6 counter name c_telegram drop
    ip daddr @v_meta4 counter name c_meta drop
    ip6 daddr @v_meta6 counter name c_meta drop
$rules    ip daddr @allow4 tcp dport 443 accept
    ip6 daddr @allow6 tcp dport 443 accept
    $( [ "$mode" = lock ] && printf '%s' 'counter name c_drop log prefix "rh-drop " level info limit rate 20/second
    drop' || printf '%s' 'accept')
  }
  chain egress_out { type filter hook output priority -10; policy accept; oifname "$IF" jump egress; }
  chain egress_fwd { type filter hook forward priority -10; policy accept; oifname "$IF" jump egress; }
}
$els
EOF
  [ "$want" != offline ] || mode=offline
  echo "egress $mode on $IF; allow set: $(nft list set inet $T allow4 | grep -c elements || true) v4 range lines"
}
persist() {
  locked || { echo "persist needs the LOCK table loaded (apply lock)" >&2; exit 1; }
  { echo "table inet $T"; echo "delete table inet $T"; nft list table inet $T; } >/etc/rehearsal-egress.nft.tmp && mv /etc/rehearsal-egress.nft.tmp /etc/rehearsal-egress.nft
  # The refresh timer runs the installed copy: a newer script (more allowed names) replaces it every time, units or not.
  [ "$(readlink -f "$0")" = /usr/local/sbin/nft-rehearsal.sh ] || install -m 0755 "$(readlink -f "$0")" /usr/local/sbin/nft-rehearsal.sh
  [ -f /etc/systemd/system/rehearsal-egress.service ] && return 0
  cat >/etc/systemd/system/rehearsal-egress.service <<'UNIT'
[Unit]
Description=Rehearsal egress lock (loaded before the network and Docker)
DefaultDependencies=no
Before=network-pre.target docker.service containerd.service
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/rehearsal-egress.nft
[Install]
WantedBy=sysinit.target
RequiredBy=docker.service
UNIT
  cat >/etc/systemd/system/rehearsal-egress-refresh.service <<'UNIT'
[Unit]
Description=Rehearsal egress: re-resolve the name sets
After=rehearsal-egress.service network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nft-rehearsal.sh refresh-persist
UNIT
  cat >/etc/systemd/system/rehearsal-egress-refresh.timer <<'UNIT'
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
UNIT
  systemctl mask nftables.service >/dev/null 2>&1 || true
  systemctl daemon-reload && systemctl enable rehearsal-egress.service >/dev/null && systemctl enable --now rehearsal-egress-refresh.timer >/dev/null
  echo "persisted: rehearsal-egress.service (before docker), refresh timer every 5 min, nftables.service masked"
}
locked() { nft list chain inet $T egress 2>/dev/null | grep -q "rh-drop"; }
counters() {
  nft -j list counters table inet $T | python3 -c 'import json,sys
for o in json.load(sys.stdin)["nftables"]:
  c=o.get("counter")
  if c: print(c["name"] + "\t" + str(c["packets"]))'
}
case "${1:-}" in
  apply) apply "${2:-lock}" ;;
  refresh) refresh ;;
  refresh-persist) refresh; persist ;;
  persist) persist ;;
  locked) locked ;;
  counters) counters ;;
  drops) journalctl -k --since "-2h" --no-pager | grep -o 'rh-drop .*DST=[^ ]*' | sed 's/.*DST=//' | sort | uniq -c | sort -rn | head -40 ;;
  off) nft delete table inet $T ;;
  *) echo "usage: $0 apply [open|lock|offline]|persist|locked|refresh|counters|drops|off" >&2; exit 2 ;;
esac
