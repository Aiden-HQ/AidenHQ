#!/bin/sh
# Deploys the receiver at this checkout's commit to the telemetry VM (made by up.sh): builds the ingest image for the VM's
# platform and loads it by commit, copies the stack's files, writes the secrets and TLS files over SSH stdin (never argv or
# user data), starts the stack, applies the schema, re-applies the operator's deletions list (so a restored backup forgets
# again) and checks /healthz through Cloudflare. Run from the repo root on the operator's machine, from a clean tree:
#   sh telemetry/deploy/deploy.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
. "$here/remote.sh"
TLS="$HOME/.config/aidenhq-ops/telemetry-tls"

cd "$root"
[ -z "$(git status --porcelain -- telemetry core/src/kinds/telemetry.ts package.json bun.lock)" ] || { echo "deploy: commit the receiver's files first, so the image is the commit" >&2; exit 1; }
sha=$(git rev-parse --short=12 HEAD)
image="aidenhq-telemetry-ingest:$sha"
for f in "$SECRETS" "$TLS/origin.pem" "$TLS/origin.key" "$TLS/aop-ca.pem"; do [ -s "$f" ] || { echo "deploy: missing $f" >&2; exit 1; }; done

docker buildx build --platform linux/amd64 -f telemetry/deploy/Dockerfile.ingest -t "$image" --load .
remote "docker image inspect $image >/dev/null 2>&1" || docker save "$image" | gzip | remote 'gunzip | docker load'

# The stack's files, laid out as compose.yaml expects them.
COPYFILE_DISABLE=1 tar -C telemetry -cf - deploy/compose.yaml deploy/Caddyfile clickhouse grafana \
  | remote 'set -e; d=/opt/aidenhq-telemetry; mkdir -p $d; tar -C $d -xf -; mv $d/deploy/compose.yaml $d/deploy/Caddyfile $d/; rmdir $d/deploy'

remote 'umask 077; mkdir -p /etc/aidenhq-telemetry/tls; cat > /etc/aidenhq-telemetry/env' < "$SECRETS"
echo "INGEST_IMAGE=$image" | remote 'cat >> /etc/aidenhq-telemetry/env'
remote 'umask 077; cat > /etc/aidenhq-telemetry/tls/origin.key' < "$TLS/origin.key"
remote 'cat > /etc/aidenhq-telemetry/tls/origin.pem' < "$TLS/origin.pem"
remote 'cat > /etc/aidenhq-telemetry/tls/origin-pull-ca.pem' < "$TLS/aop-ca.pem"
# Caddy runs as root in its image and reads the key; Grafana's data directory belongs to its uid (472).
remote 'set -e; chmod 0644 /etc/aidenhq-telemetry/tls/*.pem; mkdir -p /var/lib/aidenhq-telemetry/clickhouse /var/lib/aidenhq-telemetry/grafana; chown -R 472:0 /var/lib/aidenhq-telemetry/grafana
  cd /opt/aidenhq-telemetry && docker compose --env-file /etc/aidenhq-telemetry/env up -d --remove-orphans
  docker compose --env-file /etc/aidenhq-telemetry/env restart caddy'  # it reads its config and certificates only at start

admin='docker compose --env-file /etc/aidenhq-telemetry/env exec -T clickhouse sh -c "clickhouse-client --password \"\$CLICKHOUSE_ADMIN_PASSWORD\" --multiquery"'
i=0
until echo 'SELECT 1' | remote "cd /opt/aidenhq-telemetry && $admin" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -lt 60 ] || { echo "deploy: ClickHouse did not come up" >&2; exit 1; }; sleep 2
done
remote "cd /opt/aidenhq-telemetry && $admin" < telemetry/clickhouse/schema.sql
if [ -s "$DELETIONS" ]; then
  block_installs
  while read -r install; do sh "$here/forget.sh" "$install" < /dev/null; done < "$DELETIONS"
fi

i=0
until curl -fsS https://telemetry.aidenhq.ai/healthz >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -lt 30 ] || { echo "deploy: https://telemetry.aidenhq.ai/healthz does not answer 200" >&2; exit 1; }; sleep 2
done
echo "deploy: $image is live"
