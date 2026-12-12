# Sourced by deploy.sh and forget.sh: how the operator's machine reaches the telemetry VM (key-only SSH, from the IP the
# firewall allows; up.sh refreshes that rule).
NAME=aidenhq-telemetry
KEY="$HOME/.ssh/aidenhq-telemetry"
SECRETS="$HOME/.config/aidenhq-ops/telemetry.env"
DELETIONS="$HOME/.config/aidenhq-ops/telemetry-deletions.txt"
HOST=$(hcloud server ip "$NAME")
remote() { ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o BatchMode=yes "root@$HOST" "$@"; }
