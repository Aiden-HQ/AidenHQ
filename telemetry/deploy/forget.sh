#!/bin/sh
# Deletes everything one install sent, from every table (raw, receipts, contacts and the per-install rollups), synchronously.
#   sh telemetry/deploy/forget.sh <install_id>                 on the server (over ssh); also records it in the operator's
#                                                             deletions list, which deploy.sh re-applies after a restore
#   sh telemetry/deploy/forget.sh --local <container> <install_id>   against a local container (smoke.sh)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-}" = --local ]; then target=$2; install=$3; else target=; install=${1:?usage: forget.sh <install_id>}; fi
echo "$install" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || { echo "not an install id: $install" >&2; exit 1; }
# The rollup refreshes are stopped and any running one cancelled first, so none re-adds rows read before the delete; they
# are started again whatever the delete did.
views="first_seen_refresh daily_events_refresh daily_active_refresh"
del=""
for v in $views; do del="$del SYSTEM STOP VIEW telemetry.$v; SYSTEM CANCEL VIEW telemetry.$v;"; done
for t in events receipts contacts daily_events daily_active first_seen; do
  del="$del ALTER TABLE telemetry.$t DELETE WHERE install_id = '$install' SETTINGS mutations_sync = 2;"
done
resume=""
for v in $views; do resume="$resume SYSTEM START VIEW telemetry.$v;"; done
client='clickhouse-client --password "$CLICKHOUSE_ADMIN_PASSWORD" --multiquery'
if [ -n "$target" ]; then
  run() { docker exec -i "$target" sh -c "$client"; }
else
  . "$here/remote.sh"
  run() { remote "cd /opt/aidenhq-telemetry && docker compose --env-file /etc/aidenhq-telemetry/env exec -T clickhouse sh -c '$client'"; }
fi
# On the server the install is blocked first (the ingest acknowledges and drops its batches from then on, across deploys and
# restores: deploy.sh blocks every id in the deletions list), so nothing of it lands after the delete.
if [ -z "$target" ]; then
  mkdir -p "$(dirname "$DELETIONS")"
  grep -qx "$install" "$DELETIONS" 2>/dev/null || echo "$install" >> "$DELETIONS"
  block_installs
fi
status=0
echo "$del" | run || status=$?
echo "$resume" | run
[ "$status" = 0 ] || { echo "forget: the delete failed for $install; run it again" >&2; exit "$status"; }
echo "forgot $install"
