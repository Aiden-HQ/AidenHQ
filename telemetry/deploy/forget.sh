#!/bin/sh
# Deletes everything one install sent, from every table (raw, receipts, contacts and the per-install rollups), synchronously.
#   sh telemetry/deploy/forget.sh <install_id>                 on the server (over ssh); also records it in the operator's
#                                                             deletions list, which deploy.sh re-applies after a restore
#   sh telemetry/deploy/forget.sh --local <container> <install_id>   against a local container (smoke.sh)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-}" = --local ]; then target=$2; install=$3; else target=; install=${1:?usage: forget.sh <install_id>}; fi
echo "$install" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || { echo "not an install id: $install" >&2; exit 1; }
# The rollup refreshes are stopped and any running one cancelled first, so none re-adds rows read before the delete.
views="first_seen_refresh daily_events_refresh daily_active_refresh"
sql=""
for v in $views; do sql="$sql SYSTEM STOP VIEW telemetry.$v; SYSTEM CANCEL VIEW telemetry.$v;"; done
for t in events receipts contacts daily_events daily_active first_seen; do
  sql="$sql ALTER TABLE telemetry.$t DELETE WHERE install_id = '$install' SETTINGS mutations_sync = 2;"
done
for v in $views; do sql="$sql SYSTEM START VIEW telemetry.$v;"; done
client='clickhouse-client --password "$CLICKHOUSE_ADMIN_PASSWORD" --multiquery'
if [ -n "$target" ]; then
  echo "$sql" | docker exec -i "$target" sh -c "$client"
else
  . "$here/remote.sh"
  echo "$sql" | remote "cd /opt/aidenhq-telemetry && docker compose --env-file /etc/aidenhq-telemetry/env exec -T clickhouse sh -c '$client'"
  mkdir -p "$(dirname "$DELETIONS")"
  grep -qx "$install" "$DELETIONS" 2>/dev/null || echo "$install" >> "$DELETIONS"
fi
echo "forgot $install"
