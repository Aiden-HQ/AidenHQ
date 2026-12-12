# Sourced by deploy.sh and forget.sh: how the operator's machine reaches the telemetry VM (key-only SSH, from the IP the
# firewall allows; up.sh refreshes that rule).
NAME=aidenhq-telemetry
KEY="$HOME/.ssh/aidenhq-telemetry"
SECRETS="$HOME/.config/aidenhq-ops/telemetry.env"
DELETIONS="$HOME/.config/aidenhq-ops/telemetry-deletions.txt"
HOST=$(hcloud server ip "$NAME")
remote() { ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o BatchMode=yes "root@$HOST" "$@"; }
# Writes the deletions list as the ingest's BLOCKED_INSTALLS and recreates the ingest, so a deleted install's batches are
# dropped from then on (in-flight requests finish before the old container stops).
block_installs() {
  list=$(tr '\n' ',' < "$DELETIONS" 2>/dev/null | sed 's/,$//')
  printf 'BLOCKED_INSTALLS=%s\n' "$list" | remote 'umask 077; f=/etc/aidenhq-telemetry/env; grep -v "^BLOCKED_INSTALLS=" $f > $f.new || true; cat >> $f.new; mv $f.new $f
    cd /opt/aidenhq-telemetry && docker compose --env-file $f up -d ingest >/dev/null'
}
