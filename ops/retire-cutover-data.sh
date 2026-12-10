#!/usr/bin/env bash
# One-off cleanup for an install whose legacy cutover is finished and verified: archives, then drops, what only the import used
# (the `cutover_pc` snapshot of Paperclip's database and `cutover.seqmap` / `cutover.runs`), and archives then deletes the frozen
# legacy data directory. `cutover.obligations` and `cutover.report` stay (the core still reads them).
#   ops/retire-cutover-data.sh [--legacy-data <dir>]            checks and prints the plan; changes nothing
#   ops/retire-cutover-data.sh --run [--legacy-data <dir>]      does it
# Options: --window <seconds> (how long the tables must go unread, default 120), --keep <file under the legacy data> (repeatable:
# copied out before the delete; default every *paperclip* database dump), --no-legacy-data (the tables only).
# Environment: PG_EXEC (default `docker exec -i aidenhq-postgres-1`), PG_DB (aidenhq), DUMPS (/var/lib/aidenhq/dumps).
# Refuses, and changes nothing, unless: the recorded cutover verification passed, the import's tables were not read during the
# window, the archive decodes completely, and (for the data directory) no container mounts it and no process holds a file in it.
# Drops use no CASCADE: a dependency nobody listed fails the whole transaction. Run it from a Mac or the host by hand, never from CI.
set -euo pipefail

run=0 window=120 legacy="$HOME/aidenhq/data" keeps=() with_legacy=1
while [ $# -gt 0 ]; do
  case "$1" in
    --run) run=1 ;;
    --window) window="$2"; shift ;;
    --legacy-data) legacy="$2"; shift ;;
    --keep) keeps+=("$2"); shift ;;
    --no-legacy-data) with_legacy=0 ;;
    *) echo "usage: $0 [--run] [--window s] [--legacy-data dir] [--keep file]... [--no-legacy-data]" >&2; exit 2 ;;
  esac
  shift
done
read -r -a pg_exec <<<"${PG_EXEC:-docker exec -i aidenhq-postgres-1}"
db="${PG_DB:-aidenhq}"
dumps="${DUMPS:-/var/lib/aidenhq/dumps}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"

say() { printf '%s\n' "$*"; }
refuse() { printf 'refusing: %s\n' "$*" >&2; exit 1; }
# psql in the Postgres container as its superuser, one value per line.
sql() { "${pg_exec[@]}" sh -c 'psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "$1" -tA' sh "$db" <<<"$1"; }

# 1. The cutover finished and its verification passed: the recorded rows exist and none failed.
checks="$(sql "select count(*) from cutover.report where kind = 'verify'")"
failed="$(sql "select count(*) from cutover.report where kind = 'verify' and why like 'failed:%'")"
[ "$checks" -gt 0 ] || refuse "no recorded cutover verification (cutover.report kind 'verify'): run it first"
[ "$failed" -eq 0 ] || refuse "$failed recorded verification checks failed"
open_gate="$(sql "select count(*) from cutover.obligations o join core.tasks t on t.workspace_id = o.workspace_id and t.id = o.task_id where o.key = 'import:cutover-gate' and t.status not in ('done', 'cancelled')")"
[ "$open_gate" -eq 0 ] || refuse "the cutover's gate task is still open: the move is not finished"
# An older release read cutover.runs on every start until its profile repair was marked; the marker means no code path reads it.
[ "$(sql "select count(*) from cutover.report where kind = 'repair' and ref = 'owner_profile'")" -gt 0 ] || refuse "the owner profile repair has not run (no cutover.report 'repair' row): start the kernel on a current release first"

# 2. Nothing reads the tables over the window (a session's counts reach the statistics when it ends or has idled a few seconds: a window of a minute or more sees every reader).
reads() { sql "select coalesce(sum(coalesce(seq_scan, 0) + coalesce(idx_scan, 0)), 0) from pg_stat_user_tables where (schemaname = 'cutover' and relname in ('runs', 'seqmap')) or schemaname = 'cutover_pc'"; }
sql "select pg_stat_force_next_flush()" >/dev/null
before="$(reads)"
say "watching the import's tables for ${window}s..."
sleep "$window"
sql "select pg_stat_force_next_flush()" >/dev/null
after="$(reads)"
[ "$before" = "$after" ] || refuse "the import's tables were read during the window ($before -> $after scans): something still uses them"
[ "$(sql "select count(*) from pg_stat_activity where pid <> pg_backend_pid() and state <> 'idle' and query ~ 'cutover[._](runs|seqmap|pc)'")" -eq 0 ] || refuse "a running query names the import's tables"

tables="$(sql "select count(*) from information_schema.tables where table_schema = 'cutover_pc'")"
say "cutover_pc: $tables tables; cutover.runs: $(sql 'select count(*) from cutover.runs') rows; cutover.seqmap: $(sql 'select count(*) from cutover.seqmap') rows"

# 3. The data directory: a plain directory named data under a home, with no user.
dir_bytes=0
if [ "$with_legacy" -eq 1 ] && [ -e "$legacy" ]; then
  [ -d "$legacy" ] && [ ! -L "$legacy" ] || refuse "$legacy is not a plain directory"
  case "$(cd "$legacy" && pwd -P)" in /|/home|/home/*/|/var|/etc|/usr|/root) refuse "$legacy is not a legacy data directory" ;; esac
  [ "$(basename "$(cd "$legacy" && pwd -P)")" = data ] || refuse "$legacy is not named data"
  real="$(cd "$legacy" && pwd -P)"
  ids="$(docker ps -aq)" || refuse "docker ps failed: mounts cannot be verified"
  for id in $ids; do
    mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$id")" || refuse "docker inspect $id failed: mounts cannot be verified"
    while IFS= read -r m; do
      [ -n "$m" ] || continue
      case "$m/" in "$real"/*|"$real/") refuse "container $id mounts $m, inside $legacy" ;; esac
      case "$real/" in "$m"/*) refuse "container $id mounts $m, which holds $legacy" ;; esac
    done <<<"$mounts"
  done
  # The cutover's rollback window (7 days from its settled gate) must be over, and apps' volumes are never removed here.
  [ "$(sql "select count(*) from cutover.obligations where key = 'import:cutover-gate' and at < now() - interval '7 days'")" -gt 0 ] || refuse "the cutover's 7-day rollback window is not over: use --no-legacy-data for now"
  [ -z "$(find "$legacy" -maxdepth 4 -name .volumes | head -1)" ] || refuse "$legacy holds apps' volumes (.volumes): the updater's reclaim owns those"
  if command -v lsof >/dev/null; then [ -z "$(lsof +D "$legacy" 2>/dev/null | head -1)" ] || refuse "a process holds a file under $legacy"; fi
  dir_bytes=$(($(du -sk "$legacy" | cut -f1) * 1024))
  say "$legacy: $((dir_bytes / 1048576)) MiB"
fi

# 4. Room for the archives.
room="$dumps"
while [ ! -d "$room" ]; do room="$(dirname "$room")"; done
free=$(($(df -Pk "$room" | awk 'NR == 2 { print $4 }') * 1024))
need=$((dir_bytes + 5 * 1024 * 1024 * 1024))
[ "$free" -ge "$need" ] || refuse "not enough room in $dumps: $free bytes free, $need needed"

if [ "$run" -eq 0 ]; then
  say "dry run: would archive cutover_pc, cutover.seqmap and cutover.runs to $dumps/cutover-import-$stamp.dump, drop them, and archive then delete $legacy. Rerun with --run."
  exit 0
fi

mkdir -p "$dumps" && chmod 0700 "$dumps"
# 5. The archive: written under a temporary name, decoded completely, then named.
archive="$dumps/cutover-import-$stamp.dump"
( umask 077; "${pg_exec[@]}" sh -c 'pg_dump -Fc -Z zstd:1 -U "${POSTGRES_USER:-postgres}" -t 'cutover_pc.*' -t cutover.seqmap -t cutover.runs "$1"' sh "$db" >"$archive.partial" )
[ -s "$archive.partial" ] || { rm -f "$archive.partial"; refuse "pg_dump wrote nothing"; }
"${pg_exec[@]}" pg_restore --file=/dev/null <"$archive.partial" || { rm -f "$archive.partial"; refuse "the archive does not decode: nothing was dropped"; }
"${pg_exec[@]}" pg_restore --list <"$archive.partial" | grep -q 'TABLE DATA cutover runs' || { rm -f "$archive.partial"; refuse "the archive holds no cutover.runs data: nothing was dropped"; }
mv "$archive.partial" "$archive"
say "archived to $archive"

# 6. The legacy data is archived and read back before anything is dropped.
tarball="" keep_dir=""
if [ "$with_legacy" -eq 1 ] && [ -d "$legacy" ]; then
  keep_dir="$dumps/legacy-keep-$stamp"
  if [ "${#keeps[@]}" -eq 0 ]; then
    while IFS= read -r f; do keeps+=("${f#"$legacy"/}"); done < <(find "$legacy" -type f -iname '*paperclip*' \( -name '*.dump' -o -name '*.sql' -o -name '*.sql.gz' \) )
  fi
  for k in "${keeps[@]}"; do [ -f "$legacy/$k" ] || refuse "--keep $k is not a file under $legacy: nothing was changed beyond the database archive"; done
  mkdir -p "$keep_dir"
  for k in "${keeps[@]}"; do mkdir -p "$keep_dir/$(dirname "$k")"; cp -p "$legacy/$k" "$keep_dir/$k"; done
  tarball="$dumps/legacy-data-$stamp.tar.gz"
  ( umask 077; tar -C "$(dirname "$legacy")" -czf "$tarball.partial" "$(basename "$legacy")" )
  [ "$(tar -tzf "$tarball.partial" | grep -vc '/$')" -eq "$(find "$legacy" -type f | wc -l)" ] || { rm -f "$tarball.partial"; refuse "the tarball does not list every file: nothing was dropped"; }
  mv "$tarball.partial" "$tarball"
  say "archived $legacy to $tarball (kept: ${keeps[*]:-nothing} in $keep_dir)"
fi

# 7. The drop: one transaction, one statement for the snapshot's tables (they may reference each other), no CASCADE.
sql "
begin;
do \$\$ declare t text; begin
  select string_agg(format('cutover_pc.%I', table_name), ', ') into t from information_schema.tables where table_schema = 'cutover_pc';
  if t is not null then execute 'drop table ' || t; end if;
end \$\$;
drop schema cutover_pc;
drop table cutover.seqmap, cutover.runs;
commit;" >/dev/null
say "dropped cutover_pc, cutover.seqmap and cutover.runs"

# 8. Only now the legacy directory goes.
if [ -n "$tarball" ]; then
  rm -rf "$legacy"
  say "removed $legacy"
fi
