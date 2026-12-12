#!/bin/sh
# Provisions the telemetry VM on Hetzner Cloud (hcloud's active context), idempotently: the SSH key, the firewall (80/443 from
# Cloudflare only, 22 from this operator's current IP only), the server with backups on, and the proxied DNS records (cf CLI).
# Run from the repo root on the operator's machine: sh telemetry/deploy/up.sh
set -eu
NAME=aidenhq-telemetry
KEY="$HOME/.ssh/aidenhq-telemetry"
ZONE=aidenhq.ai
HOSTS="telemetry telemetry-grafana"
here=$(dirname "$0")

[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C "$NAME" -f "$KEY"
hcloud ssh-key describe "$NAME" >/dev/null 2>&1 || hcloud ssh-key create --name "$NAME" --public-key-from-file "$KEY.pub"

# The firewall's rules are replaced as a whole on every run, so a new operator IP or Cloudflare range takes effect.
me=$(curl -fsS https://api.ipify.org)
rules=$(mktemp)
trap 'rm -f "$rules"' EXIT
{
  cf4=$(curl -fsS https://www.cloudflare.com/ips-v4)
  cf6=$(curl -fsS https://www.cloudflare.com/ips-v6)
  cf=$(printf '%s\n%s\n' "$cf4" "$cf6" | jq -R . | jq -s -c 'map(select(length > 0))')
  jq -n --argjson cf "$cf" --arg me "$me/32" '[
    {direction: "in", protocol: "tcp", port: "80", source_ips: $cf, description: "Cloudflare"},
    {direction: "in", protocol: "tcp", port: "443", source_ips: $cf, description: "Cloudflare"},
    {direction: "in", protocol: "tcp", port: "22", source_ips: [$me], description: "operator"}
  ]'
} >"$rules"
hcloud firewall describe "$NAME" >/dev/null 2>&1 || hcloud firewall create --name "$NAME"
hcloud firewall replace-rules "$NAME" --rules-file "$rules"

if ! hcloud server describe "$NAME" >/dev/null 2>&1; then
  hcloud server create --name "$NAME" --type cx33 --image ubuntu-24.04 --location nbg1 --ssh-key "$NAME" --firewall "$NAME" --user-data-from-file "$here/cloud-init.yaml"
fi
hcloud server describe "$NAME" -o json | jq -e '.backup_window != null and .backup_window != ""' >/dev/null || hcloud server enable-backup "$NAME"

v4=$(hcloud server ip "$NAME")
v6=$(hcloud server ip -6 "$NAME")
zone=$(cf zones list --name "$ZONE" 2>/dev/null | jq -r '.[0].id')
for h in $HOSTS; do
  for t in A AAAA; do
    ip=$v4; [ "$t" = AAAA ] && ip=$v6
    body=$(jq -n -c --arg t "$t" --arg n "$h.$ZONE" --arg c "$ip" '{type: $t, name: $n, content: $c, proxied: true, ttl: 1}')
    id=$(cf dns records list --zone "$zone" --name "$h.$ZONE" --type "$t" 2>/dev/null | jq -r '.[0].id // empty')
    if [ -n "$id" ]; then cf dns records edit "$id" --zone "$zone" --body "$body" >/dev/null
    else cf dns records create --zone "$zone" --body "$body" >/dev/null; fi
  done
done
echo "$NAME is up: ssh -i $KEY root@$v4"
