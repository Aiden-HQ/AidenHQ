#!/usr/bin/env bash
# One-off cleanup for an install whose legacy cutover is finished and verified: archives, then drops, the `cutover_pc` snapshot of
# Paperclip's database, archives the import's record tables (`cutover.seqmap` / `cutover.runs`), and archives then deletes the
# frozen legacy data directory. The record tables stay: `aidenhq verify` and `aidenhq import --report` still read them, as do
# `cutover.obligations` and `cutover.report`.
#   ops/retire-cutover-data.sh [--legacy-data <dir>]            checks and prints the plan; changes nothing
#   ops/retire-cutover-data.sh --run [--legacy-data <dir>]      does it
# Options: --window <seconds> (how long the snapshot's tables must go unread, default 120), --keep <file under the legacy data>
# (repeatable: copied out before the delete; default every *paperclip* database dump), --no-legacy-data (the snapshot only, keeping
# the data directory), --updater-dir <dir> (where the updater keeps cutover.json and alerts.json, default /var/lib/aidenhq/updater).
# Environment: PG_EXEC (default `docker exec -i aidenhq-postgres-1`), PG_DB (aidenhq), DUMPS (/var/lib/aidenhq/dumps),
# UPDATER_DIR (the --updater-dir default).
# Refuses, and changes nothing, unless: the recorded cutover verification passed, the snapshot's tables were not read during the
# window, each archive decodes completely (the snapshot with its schema), the cutover settled good at least 7 days ago, no local
# module's data was left unarchived, and (for the data directory) no container mounts it and lsof checks that no process holds a
# file in it (a missing or failing lsof refuses). The 7-day window guards the snapshot too: --no-legacy-data never skips it.
# Drops use no CASCADE: a dependency nobody listed fails the whole transaction. Run it from a Mac or the host by hand, never from CI.
set -euo pipefail

run=0 window=120 legacy="$HOME/aidenhq/data" keeps=() with_legacy=1 updater="${UPDATER_DIR:-/var/lib/aidenhq/updater}"
while [ $# -gt 0 ]; do
  case "$1" in
    --run) run=1 ;;
    --window) window="$2"; shift ;;
    --legacy-data) legacy="$2"; shift ;;
    --updater-dir) updater="$2"; shift ;;
    --keep) keeps+=("$2"); shift ;;
    --no-legacy-data) with_legacy=0 ;;
    *) echo "usage: $0 [--run] [--window s] [--legacy-data dir] [--updater-dir dir] [--keep file]... [--no-legacy-data]" >&2; exit 2 ;;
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
gate="$(sql "select coalesce(string_agg(t.status, ',' order by t.status), 'no row') from cutover.obligations o left join core.tasks t on t.workspace_id = o.workspace_id and t.id = o.task_id where o.key = 'import:cutover-gate'")"
[ "$gate" = "done" ] || [ "$gate" = "cancelled" ] || refuse "the cutover's gate task is not closed ($gate): the move is not finished"
# An older release read cutover.runs on every start until its profile repair was marked; the repair also shows the kernel has
# started on a current release.
[ "$(sql "select count(*) from cutover.report where kind = 'repair' and ref = 'owner_profile'")" -gt 0 ] || refuse "the owner profile repair has not run (no cutover.report 'repair' row): start the kernel on a current release first"

# 2. Nothing reads the snapshot over the window (a session's counts reach the statistics when it ends or has idled a few seconds: a window of a minute or more sees every reader).
reads() { sql "select coalesce(sum(coalesce(seq_scan, 0) + coalesce(idx_scan, 0)), 0) from pg_stat_user_tables where schemaname = 'cutover_pc'"; }
sql "select pg_stat_force_next_flush()" >/dev/null
before="$(reads)"
say "watching the snapshot's tables for ${window}s..."
sleep "$window"
sql "select pg_stat_force_next_flush()" >/dev/null
after="$(reads)"
[ "$before" = "$after" ] || refuse "the snapshot's tables were read during the window ($before -> $after scans): something still uses them"
[ "$(sql "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle' and query ~ 'cutover_pc'")" -eq 0 ] || refuse "a running query names the snapshot's tables"

tables="$(sql "select count(*) from information_schema.tables where table_schema = 'cutover_pc'")"
say "cutover_pc: $tables tables; cutover.runs: $(sql 'select count(*) from cutover.runs') rows; cutover.seqmap: $(sql 'select count(*) from cutover.seqmap') rows"

# 3. The rollback window runs from the cutover's settled `good` state, as legacy-reclaim.ts measures it: the gate obligation's `at`
# is its creation time at the tail, which a long import can precede by days. It guards the snapshot too: these tables are the
# cutover's fallback, so --no-legacy-data never skips it.
command -v jq >/dev/null || refuse "jq is not installed: the settled cutover cannot be read"
[ -f "$updater/cutover.json" ] || refuse "no updater cutover record at $updater/cutover.json (set --updater-dir): the rollback window cannot be measured"
phase="$(jq -er '.phase' "$updater/cutover.json")" || refuse "cutover.json records no phase: the rollback window cannot be measured"
settled="$(jq -r '.settled' "$updater/cutover.json")" || refuse "cutover.json records no settled flag"
attempt="$(jq -er '.attempt' "$updater/cutover.json")" || refuse "cutover.json records no attempt"
at="$(jq -er '.at' "$updater/cutover.json")" || refuse "cutover.json records no time it settled"
[ "$phase" = good ] && [ "$settled" = true ] || refuse "the cutover is $phase and not settled good: legacy may still need its data"
# The settled write's own ISO time, compared by Postgres so the window needs no platform date arithmetic.
[[ "$at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]] || refuse "cutover.json records no valid settled time ($at)"
[ "$(sql "select ('$at'::timestamptz <= now() - interval '7 days')::int")" -eq 1 ] || refuse "the cutover's 7-day rollback window is not over (settled $at)"

# 4. The data directory: a plain directory named data under a home, with no user.
dir_bytes=0
if [ "$with_legacy" -eq 1 ] && [ -e "$legacy" ]; then
  [ -d "$legacy" ] && [ ! -L "$legacy" ] || refuse "$legacy is not a plain directory"
  case "$(cd "$legacy" && pwd -P)" in /|/home|/home/*/|/var|/etc|/usr|/root) refuse "$legacy is not a legacy data directory" ;; esac
  [ "$(basename "$(cd "$legacy" && pwd -P)")" = data ] || refuse "$legacy is not named data"
  real="$(cd "$legacy" && pwd -P)"
  ids="$(docker ps -aq)" || refuse "docker ps failed: mounts cannot be verified"
  for id in $ids; do
    # A container that exits between the listing and the inspect (sandboxes come and go) mounts nothing: skip it, refuse any other failure.
    if ! mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$id" 2>/dev/null)"; then
      now="$(docker ps -aq)" || refuse "docker ps failed: mounts cannot be verified"
      grep -qx "$id" <<<"$now" || continue
      refuse "docker inspect $id failed: mounts cannot be verified"
    fi
    while IFS= read -r m; do
      [ -n "$m" ] || continue
      case "$m/" in "$real"/*|"$real/") refuse "container $id mounts $m, inside $legacy" ;; esac
      case "$real/" in "$m"/*) refuse "container $id mounts $m, which holds $legacy" ;; esac
    done <<<"$mounts"
  done
  # A local module whose archive failed keeps its data only in the legacy stores, which legacy-reclaim.ts holds for this reason.
  if [ -e "$updater/alerts.json" ]; then
    held="$(jq -r --arg p "cutover:$attempt:archive:" '[.[] | select(.id | startswith($p)) | .id[($p | length):]] | join(", ")' "$updater/alerts.json")" || refuse "alerts.json cannot be read: the local modules' unarchived data cannot be checked"
    [ -z "$held" ] || refuse "the data of local module(s) $held was never archived into the new core and is only in $legacy: archive it first, or keep $legacy with --no-legacy-data"
  fi
  [ -z "$(find "$legacy" -maxdepth 4 -name .volumes | head -1)" ] || refuse "$legacy holds apps' volumes (.volumes): the updater's reclaim owns those"
  command -v lsof >/dev/null || refuse "lsof is not installed: a process holding a file under $legacy cannot be checked"
  rc=0; held_files="$(lsof +D "$legacy" 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then refuse "a process holds a file under $legacy"; fi
  [ "$rc" -eq 1 ] || refuse "the open-file check failed (lsof exit $rc): $(printf '%s' "$held_files" | head -1)"
  dir_bytes=$(($(du -sk "$legacy" | cut -f1) * 1024))
  say "$legacy: $((dir_bytes / 1048576)) MiB"
fi

# 5. Room for the archives.
room="$dumps"
while [ ! -d "$room" ]; do room="$(dirname "$room")"; done
free=$(($(df -Pk "$room" | awk 'NR == 2 { print $4 }') * 1024))
need=$((dir_bytes + 5 * 1024 * 1024 * 1024))
[ "$free" -ge "$need" ] || refuse "not enough room in $dumps: $free bytes free, $need needed"

if [ "$run" -eq 0 ]; then
  say "dry run: would archive cutover_pc to $dumps/cutover-pc-$stamp.dump (and cutover.seqmap/runs to $dumps/cutover-records-$stamp.dump), drop the snapshot, and archive then delete $legacy. Rerun with --run."
  exit 0
fi

mkdir -p "$dumps" && chmod 0700 "$dumps"
# 6. The archives, each written under a temporary name and decoded completely before it is named. The snapshot is dumped by
# schema: `-t` selects its tables but not the schema's creation statement, so that archive could not be restored into an empty
# database. The import's own records are dumped too (`-t`; the cutover schema stays), as a copy outside the database.
archive_pc="$dumps/cutover-pc-$stamp.dump"
archive_records="$dumps/cutover-records-$stamp.dump"
( umask 077; "${pg_exec[@]}" sh -c 'pg_dump -Fc -Z zstd:1 -U "${POSTGRES_USER:-postgres}" -n cutover_pc "$1"' sh "$db" >"$archive_pc.partial" ) || { rm -f "$archive_pc.partial"; refuse "pg_dump failed: nothing was dropped"; }
[ -s "$archive_pc.partial" ] || { rm -f "$archive_pc.partial"; refuse "pg_dump wrote no snapshot archive"; }
"${pg_exec[@]}" pg_restore --file=/dev/null <"$archive_pc.partial" || { rm -f "$archive_pc.partial"; refuse "the snapshot archive does not decode: nothing was dropped"; }
toc="$("${pg_exec[@]}" pg_restore --list <"$archive_pc.partial")" || { rm -f "$archive_pc.partial"; refuse "the snapshot archive's table of contents cannot be read: nothing was dropped"; }
grep -q 'SCHEMA - cutover_pc' <<<"$toc" || { rm -f "$archive_pc.partial"; refuse "the snapshot archive holds no schema: nothing was dropped"; }
( umask 077; "${pg_exec[@]}" sh -c 'pg_dump -Fc -Z zstd:1 -U "${POSTGRES_USER:-postgres}" -t cutover.seqmap -t cutover.runs "$1"' sh "$db" >"$archive_records.partial" ) || { rm -f "$archive_pc.partial" "$archive_records.partial"; refuse "pg_dump failed: nothing was dropped"; }
[ -s "$archive_records.partial" ] || { rm -f "$archive_pc.partial" "$archive_records.partial"; refuse "pg_dump wrote no records archive"; }
"${pg_exec[@]}" pg_restore --file=/dev/null <"$archive_records.partial" || { rm -f "$archive_pc.partial" "$archive_records.partial"; refuse "the records archive does not decode: nothing was dropped"; }
toc="$("${pg_exec[@]}" pg_restore --list <"$archive_records.partial")" || { rm -f "$archive_pc.partial" "$archive_records.partial"; refuse "the records archive's table of contents cannot be read: nothing was dropped"; }
grep -q 'TABLE DATA cutover runs' <<<"$toc" || { rm -f "$archive_pc.partial" "$archive_records.partial"; refuse "the records archive holds no cutover.runs data: nothing was dropped"; }
mv "$archive_pc.partial" "$archive_pc"
mv "$archive_records.partial" "$archive_records"
say "archived to $archive_pc and $archive_records"

# 7. The legacy data is archived and read back before anything is dropped.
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

# 8. The drop: one transaction, one statement for the snapshot's tables (they may reference each other), no CASCADE. The import's
# record tables stay: `aidenhq verify` (its `counts` and `runs` checks) and `aidenhq import --report` read cutover.runs, and verify
# reads cutover.seqmap.
sql "
begin;
do \$\$ declare t text; begin
  select string_agg(format('cutover_pc.%I', table_name), ', ') into t from information_schema.tables where table_schema = 'cutover_pc';
  if t is not null then execute 'drop table ' || t; end if;
end \$\$;
drop schema cutover_pc;
commit;" >/dev/null
say "dropped cutover_pc; cutover.seqmap and cutover.runs stay (verify and the report read them)"

# 9. Only now the legacy directory goes.
if [ -n "$tarball" ]; then
  rm -rf "$legacy"
  say "removed $legacy"
fi
