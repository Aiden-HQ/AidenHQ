#!/usr/bin/env bash
# A logical dump of the warehouse: the copy a product's migrations stand behind. The apply starts it at the start of a product
# move, beside validate's pulls and builds, and waits for it before anything stops or recreates (ops/apply-config-work.sh);
# ops/compose-recreate.sh takes it itself when the apply didn't (the same product, an image moved).
#   ops/warehouse-dump.sh          dump; exit non-zero when the dump can't be written (the apply stops)
#   ops/warehouse-dump.sh check    whether this host can dump: a warehouse without its password stops the apply
# The file is written to a hidden .part beside the dumps and given its name only once pg_dump succeeded, so a dump that dies
# never counts as one; it is 0600 from the first byte (umask 077, 0700 directory). A name already taken is never rewritten.
# The newest two dumps are kept and the rest removed, so a host applying often doesn't fill its disk.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
data="${AIDENHQ_DATA_DIR:-data}"
secrets="${AIDENHQ_SECRETS_DIR:-}"
# The warehouse's own Postgres image, as scripts/backup.sh uses it: already pinned, so the dump needs nothing new.
dump_image='postgres:17@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f'
warehouse_container=app-warehouse-postgres-1
dump_dir="$data/dumps"
dump_base=warehouse

# The warehouse's password comes from the vault (apps-mcp writes it there). A host with no warehouse deployment has nothing to dump.
requirePassword() {
  [ -d "$secrets/apps/warehouse" ] || return 0
  [ -s "$secrets/apps/warehouse/POSTGRES_PASSWORD" ] && return 0
  echo "refusing: no warehouse password to dump with ($secrets/apps/warehouse/POSTGRES_PASSWORD is missing)" >&2
  return 1
}

# One fresh dump name, or nothing when every name is taken. `set -C` makes the redirect exclusive, so an existing name is
# skipped rather than truncated, and the suffixes run on until one is free.
dumpTo() {
  local n=0 file
  while [ "$n" -lt 100 ]; do
    file="$dump_dir/$dump_base$([ "$n" -eq 0 ] || printf -- '-%d' "$n").dump"
    if ( set -C; : > "$file" ) 2>/dev/null; then printf '%s\n' "$file"; return 0; fi
    n=$((n + 1))
  done
  return 1
}

if [ "${1:-}" = check ]; then requirePassword; exit; fi
requirePassword
[ -d "$secrets/apps/warehouse" ] || { echo "warehouse dump: no warehouse on this host: nothing dumped"; exit 0; }
[ "$(docker inspect -f '{{.State.Running}}' "$warehouse_container" 2>/dev/null || true)" = "true" ] || {
  echo "warehouse dump: $warehouse_container is not running: nothing dumped"
  exit 0
}
umask 077
mkdir -p -m 0700 "$dump_dir"; chmod 0700 "$dump_dir"
part="$dump_dir/.$dump_base.dump.part"
rm -f -- "$part"
# The warehouse publishes 127.0.0.1:5433 (apps/warehouse/compose.yaml), so the host's own pinned client reaches it.
status=0
docker run --rm -i --network host -e PGPASSWORD="$(cat "$secrets/apps/warehouse/POSTGRES_PASSWORD")" "$dump_image" \
    pg_dump -h 127.0.0.1 -p 5433 -U warehouse -d warehouse -Fc -Z 1 >"$part" || status=$?
if [ "$status" -ne 0 ]; then
  rm -f -- "$part"
  echo "refusing: the warehouse dump failed (exit $status)" >&2
  exit 1
fi
file="$(dumpTo)" || { rm -f -- "$part"; echo "refusing: no free dump name in $dump_dir" >&2; exit 1; }
mv -f -- "$part" "$file"
# Older dumps in the same place, without reading or rewriting them.
find "$dump_dir" -maxdepth 1 -type f -name "$dump_base*.dump" ! -path "$file" -exec chmod 0600 {} + 2>/dev/null || true
# A cleanup that fails is reported, never fails an apply that already has its dump.
find "$dump_dir" -maxdepth 1 -name "$dump_base*.dump" -printf '%T@ %p\n' | sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r rm -f \
  || echo "warehouse dump: could not remove the older dumps in $dump_dir" >&2
echo "warehouse dump: $file"
