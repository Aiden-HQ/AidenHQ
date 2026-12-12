#!/bin/sh
# The receiver against a real ClickHouse on this machine's Docker: the schema applied twice, the ingest from source, the e2e
# fixture posted, the rollups refreshed, then e2e.ts check and every dashboard panel's SQL as the grafana user.
# Run from the repo root: sh telemetry/deploy/smoke.sh   (needs Docker, Bun, jq; leaves nothing running)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
image=$(sed -n 's/^ *image: *\(clickhouse\/clickhouse-server[^ ]*\).*/\1/p' "$here/compose.yaml")
name=aidenhq-telemetry-smoke-$$
export CLICKHOUSE_ADMIN_PASSWORD=smoke-admin CLICKHOUSE_INGEST_PASSWORD=smoke-ingest CLICKHOUSE_GRAFANA_PASSWORD=smoke-grafana CLICKHOUSE_AGENT_PASSWORD=smoke-agent
ingest_pid=
cleanup() {
  [ -n "$ingest_pid" ] && kill "$ingest_pid" 2>/dev/null || true
  docker rm -f "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker run -d --name "$name" -p 127.0.0.1::8123 \
  -e CLICKHOUSE_ADMIN_PASSWORD -e CLICKHOUSE_INGEST_PASSWORD -e CLICKHOUSE_GRAFANA_PASSWORD -e CLICKHOUSE_AGENT_PASSWORD \
  -v "$root/telemetry/clickhouse/users.xml:/etc/clickhouse-server/users.d/telemetry.xml:ro" \
  -v "$root/telemetry/clickhouse/config.xml:/etc/clickhouse-server/config.d/telemetry.xml:ro" \
  "$image" >/dev/null
port=$(docker port "$name" 8123/tcp | head -1 | sed 's/.*://')
ch="http://127.0.0.1:$port/"
admin() { docker exec -i -e CLICKHOUSE_ADMIN_PASSWORD "$name" sh -c 'clickhouse-client --password "$CLICKHOUSE_ADMIN_PASSWORD" --multiquery'; }
i=0; until echo "SELECT 1" | admin >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { docker logs "$name" | tail -20; exit 1; }; sleep 1; done
admin < "$root/telemetry/clickhouse/schema.sql"
admin < "$root/telemetry/clickhouse/schema.sql"

CLICKHOUSE_URL=$ch bun "$root/telemetry/ingest/main.ts" >/dev/null 2>&1 &
ingest_pid=$!
i=0; until curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 30 ] || exit 1; sleep 1; done

install=$(bun "$root/telemetry/deploy/e2e.ts" post http://127.0.0.1:8080)
echo "SYSTEM REFRESH VIEW telemetry.first_seen_refresh; SYSTEM REFRESH VIEW telemetry.daily_events_refresh; SYSTEM REFRESH VIEW telemetry.daily_active_refresh;
SYSTEM WAIT VIEW telemetry.first_seen_refresh; SYSTEM WAIT VIEW telemetry.daily_events_refresh; SYSTEM WAIT VIEW telemetry.daily_active_refresh;" | admin
bun "$root/telemetry/deploy/e2e.ts" check "$ch" "$install"

# Every panel's SQL runs as the grafana user; one empty for the fixture (no failed update, none went dark) is only listed.
for f in "$root"/telemetry/grafana/dashboards/*.json; do
  jq -r '.panels[] | select(.targets) | .targets[] | .rawSql' "$f" | while IFS= read -r sql; do
    out=$(printf '%s' "$sql" | curl -fsS "$ch" -H "x-clickhouse-user: grafana" -H "x-clickhouse-key: $CLICKHOUSE_GRAFANA_PASSWORD" --data-binary @- ) || { echo "panel failed in $(basename "$f"): $sql"; exit 1; }
    [ -n "$out" ] || echo "smoke: empty for the fixture: $(basename "$f"): $(printf '%s' "$sql" | cut -c1-90)"
  done
done
sh "$here/forget.sh" --local "$name" "$install"
[ "$(echo "SELECT count() FROM telemetry.events WHERE install_id = '$install'" | admin)" = 0 ] || { echo "forget left events"; exit 1; }
echo "smoke: ok"
