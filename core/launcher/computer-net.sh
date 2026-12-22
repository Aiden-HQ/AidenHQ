#!/usr/bin/env bash
# The computers' network: the Docker network sandboxes run on, and the host rule that keeps them off the LAN, the tailnet and
# the host itself, except the launcher's box listener (model gateway, connections, bundles). The same rule keeps apps (their
# bridges are APP_BRIDGES, made by the launcher) off the host, the LAN and the tailnet; within its own network an app reaches
# its members. Idempotent; run as root after Docker starts, so it survives reboots and Docker restarts.
#   core/launcher/computer-net.sh            apply
#   core/launcher/computer-net.sh --remove   take the rule and the network away
# Env: NET, BRIDGE, SUBNET, GATEWAY, GATEWAY_PORT, TABLE, APP_BRIDGES, PEER. The CI runners' network runs it
# with GATEWAY_PORT and APP_BRIDGES set empty: nothing on the host is open to it, and it writes no app rules. An isolated module
# service's network (updater/host.ts `isolate`) runs it with PEER, the service's address: the one address on the network that a
# connection may be opened to, so whoever else joins it (the kernel) reaches the service and the service reaches none of them.
# The launcher runs with host networking and binds its box listener on GATEWAY:GATEWAY_PORT, so the input accept below is the one
# explicit allow: it names one address and one port.
set -euo pipefail
NET="${NET:-aidenhq-core-boxes}"
BRIDGE="${BRIDGE:-ahq-core-boxes}"
SUBNET="${SUBNET:-10.231.10.0/24}"
GATEWAY="${GATEWAY:-10.231.10.1}"
GATEWAY_PORT="${GATEWAY_PORT-8200}"
TABLE="${TABLE:-aidenhq_core_boxes}"
APP_BRIDGES="${APP_BRIDGES-ahqa*}"
PEER="${PEER:-}"
# Members reach each other only where a peer is named; the rules below then decide which way.
ICC=false; [ -z "$PEER" ] || ICC=true

if [ "${1:-}" = "--remove" ]; then
  nft delete table inet "$TABLE" 2>/dev/null || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  echo "removed $TABLE and $NET"; exit 0
fi

# The network must be exactly this: its bridge, subnet and gateway, and no inter-container traffic (one box never reaches
# another). One with other settings is recreated when nothing is attached to it, and refused otherwise.
want="$BRIDGE|$ICC|$SUBNET|$GATEWAY"
have=$(docker network inspect "$NET" -f '{{index .Options "com.docker.network.bridge.name"}}|{{index .Options "com.docker.network.bridge.enable_icc"}}|{{range .IPAM.Config}}{{.Subnet}}|{{.Gateway}}{{end}}' 2>/dev/null || true)
if [ -n "$have" ] && [ "$have" != "$want" ]; then
  attached=$(docker network inspect "$NET" -f '{{len .Containers}}')
  if [ "$attached" != 0 ]; then
    echo "network $NET is $have, not $want, and $attached containers are attached: stop them and run this again" >&2; exit 1
  fi
  docker network rm "$NET" >/dev/null
  have=""
fi
# The peer's address is fixed, so no address handed out by Docker may take it: after a reboot the kernel rejoins before the peer starts.
range=""; [ -z "$PEER" ] || range="--ip-range ${SUBNET%.*}.128/25"
[ -n "$have" ] || docker network create --driver bridge --subnet "$SUBNET" --gateway "$GATEWAY" $range \
  -o com.docker.network.bridge.name="$BRIDGE" -o com.docker.network.bridge.enable_icc="$ICC" "$NET" >/dev/null

# Our own nft table: an accept elsewhere never overrides a drop here. Input = anything addressed to the host itself (its LAN,
# tailnet and bridge-gateway addresses, the launcher's control port); forward = anywhere else. Boxes keep the public Internet.
PRIVATE="{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 }"
gw_in=""; app_in=""; app_fwd=""; peer_fwd=""
if [ -n "$PEER" ]; then
  # Traffic between members of one bridge meets this table only while the kernel filters bridged frames: without it, no rule.
  modprobe br_netfilter 2>/dev/null || true
  for f in iptables ip6tables; do
    [ "$(cat "/proc/sys/net/bridge/bridge-nf-call-$f" 2>/dev/null)" = 1 ] || { echo "bridged traffic is not filtered on this host (br_netfilter, bridge-nf-call-$f)" >&2; exit 1; }
  done
  peer_fwd="iifname \"$BRIDGE\" ct state established,related accept
    iifname \"$BRIDGE\" ip daddr $PEER accept"
fi
[ -z "$GATEWAY_PORT" ] || gw_in="iifname \"$BRIDGE\" ip daddr $GATEWAY tcp dport $GATEWAY_PORT accept"
if [ -n "$APP_BRIDGES" ]; then
  app_in="iifname \"$APP_BRIDGES\" ct state established,related accept
    iifname \"$APP_BRIDGES\" counter drop"
  app_fwd="iifname \"$APP_BRIDGES\" ct state established,related accept
    iifname \"$APP_BRIDGES\" oifname \"$APP_BRIDGES\" accept
    iifname \"$APP_BRIDGES\" meta nfproto ipv6 counter drop
    iifname \"$APP_BRIDGES\" ip daddr $PRIVATE counter drop"
fi
nft -f - <<RULES
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain input {
    type filter hook input priority filter - 1; policy accept;
    iifname "$BRIDGE" ct state established,related accept
    $gw_in
    iifname "$BRIDGE" counter drop
    $app_in
  }
  chain forward {
    type filter hook forward priority filter - 1; policy accept;
    $peer_fwd
    iifname "$BRIDGE" meta nfproto ipv6 counter drop
    iifname "$BRIDGE" ip daddr $PRIVATE counter drop
    $app_fwd
  }
}
RULES
echo "computer network $NET ($BRIDGE, $SUBNET) and rule $TABLE in place"
