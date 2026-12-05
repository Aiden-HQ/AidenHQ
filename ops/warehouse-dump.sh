#!/usr/bin/env bash
# A logical dump of the warehouse: the copy a product's migrations stand behind.
#   ops/warehouse-dump.sh                  dump and publish (ops/compose-recreate.sh, when the apply took none)
#   ops/warehouse-dump.sh take <part>      dump into <part> only (the apply, beside validate): exit 10 when there is nothing to
#                                          dump (no warehouse, or it isn't running), so the compose step decides again
#   ops/warehouse-dump.sh publish <part>   give a taken dump its name and rotate (the apply, once validate passed; a refused
#                                          validate deletes <part>, so it never rotates a recovery copy away)
#   ops/warehouse-dump.sh check            whether this host can dump: a warehouse without its password stops the apply
# Any failure exits non-zero, and the apply stops. A dump is 0600 from the first byte (umask 077, 0700 directory) and only a
# finished one gets a name; a name already taken is never rewritten. The newest two dumps are kept.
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

# Names the finished part $1 with the first free name, or fails when every name is taken. A hard link is exclusive and
# atomic, so an existing name is never rewritten and no name ever exists without the whole dump behind it.
dumpTo() {
  local n=0 file
  while [ "$n" -lt 100 ]; do
    file="$dump_dir/$dump_base$([ "$n" -eq 0 ] || printf -- '-%d' "$n").dump"
    if ln -- "$1" "$file" 2>/dev/null; then rm -f -- "$1"; printf '%s\n' "$file"; return 0; fi
    n=$((n + 1))
  done
  return 1
}

# Dumps into $1, or exits 10 when there is nothing to dump.
take() {
  # Every failure exits explicitly: the standalone dump runs this under `||`, where errexit is off.
  requirePassword || exit 1
  [ -d "$secrets/apps/warehouse" ] || { echo "warehouse dump: no warehouse on this host: nothing dumped"; exit 10; }
  [ "$(docker inspect -f '{{.State.Running}}' "$warehouse_container" 2>/dev/null || true)" = "true" ] || {
    echo "warehouse dump: $warehouse_container is not running: nothing dumped"
    exit 10
  }
  { mkdir -p "$dump_dir" && chmod 0700 "$dump_dir"; } || exit 1
  # Parts a killed apply left behind, a day on.
  find "$dump_dir" -maxdepth 1 -name ".$dump_base.*.part" -mmin +1440 -delete 2>/dev/null || true
  # The warehouse publishes 127.0.0.1:5433 (apps/warehouse/compose.yaml), so the host's own pinned client reaches it.
  local status=0
  docker run --rm -i --network host -e PGPASSWORD="$(cat "$secrets/apps/warehouse/POSTGRES_PASSWORD")" "$dump_image" \
      pg_dump -h 127.0.0.1 -p 5433 -U warehouse -d warehouse -Fc -Z 1 >"$1" || status=$?
  [ "$status" = 0 ] || { rm -f -- "$1"; echo "refusing: the warehouse dump failed (exit $status)" >&2; exit 1; }
}

publish() {
  local file
  file="$(dumpTo "$1")" || { rm -f -- "$1"; echo "refusing: no free dump name in $dump_dir" >&2; exit 1; }
  # Older dumps in the same place, without reading or rewriting them.
  find "$dump_dir" -maxdepth 1 -type f -name "$dump_base*.dump" ! -path "$file" -exec chmod 0600 {} + 2>/dev/null || true
  # A cleanup that fails is reported, never fails an apply that already has its dump.
  find "$dump_dir" -maxdepth 1 -name "$dump_base*.dump" -printf '%T@ %p\n' | sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r rm -f \
    || echo "warehouse dump: could not remove the older dumps in $dump_dir" >&2
  echo "warehouse dump: $file"
}

umask 077
case "${1:-}" in
  check) requirePassword ;;
  take) take "${2:?a part file}" ;;
  publish) publish "${2:?a part file}" ;;
  "")
    part="$dump_dir/.$dump_base.$$.part"
    trap 'rm -f -- "$part"' EXIT
    status=0; ( take "$part" ) || status=$?
    [ "$status" = 10 ] && exit 0
    [ "$status" = 0 ] || exit "$status"
    publish "$part" ;;
  *) echo "usage: ops/warehouse-dump.sh [take <part> | publish <part> | check]" >&2; exit 2 ;;
esac
