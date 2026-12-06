#!/usr/bin/env bash
# The computers' network: the Docker network sandboxes run on, and the host rule that keeps them off the LAN, the tailnet and
# the host itself, except the launcher's box listener (model gateway, connections, bundles). Idempotent; run as root after Docker
# starts, so it survives reboots and Docker restarts.
#   core/launcher/computer-net.sh            apply
#   core/launcher/computer-net.sh --remove   take the rule and the network away
# Env: NET, BRIDGE, SUBNET, GATEWAY, GATEWAY_PORT, TABLE.
# The launcher runs with host networking and binds its box listener on GATEWAY:GATEWAY_PORT, so the input accept below is the one
# explicit allow: it names one address and one port.
set -euo pipefail
NET="${NET:-aidenhq-computers}"
BRIDGE="${BRIDGE:-ahq-computers}"
SUBNET="${SUBNET:-10.231.2.0/24}"
GATEWAY="${GATEWAY:-10.231.2.1}"
GATEWAY_PORT="${GATEWAY_PORT:-8200}"
TABLE="${TABLE:-aidenhq_computers}"

if [ "${1:-}" = "--remove" ]; then
  nft delete table inet "$TABLE" 2>/dev/null || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  echo "removed $TABLE and $NET"; exit 0
fi

# No inter-container traffic: one box never reaches another.
docker network inspect "$NET" >/dev/null 2>&1 || docker network create --driver bridge --subnet "$SUBNET" --gateway "$GATEWAY" \
  -o com.docker.network.bridge.name="$BRIDGE" -o com.docker.network.bridge.enable_icc=false "$NET" >/dev/null

# Our own nft table: an accept elsewhere never overrides a drop here. Input = anything addressed to the host itself (its LAN,
# tailnet and bridge-gateway addresses, the launcher's control port); forward = anywhere else. Boxes keep the public Internet.
nft -f - <<RULES
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
  chain input {
    type filter hook input priority filter - 1; policy accept;
    iifname "$BRIDGE" ct state established,related accept
    iifname "$BRIDGE" ip daddr $GATEWAY tcp dport $GATEWAY_PORT accept
    iifname "$BRIDGE" counter drop
  }
  chain forward {
    type filter hook forward priority filter - 1; policy accept;
    iifname "$BRIDGE" meta nfproto ipv6 counter drop
    iifname "$BRIDGE" ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } counter drop
  }
}
RULES
echo "computer network $NET ($BRIDGE, $SUBNET) and rule $TABLE in place"
