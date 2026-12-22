#!/bin/sh
# `bun run db`: the Postgres 18 the flow tests run on (port 54318), by the one way each machine has. Where Docker is, it is
# compose.dev.yaml, CI's own pin. An agent computer has no Docker but ships Postgres 18 with pgvector (core/image/Dockerfile):
# the same server, tuned as compose.dev.yaml tunes it (400 connections, pg_stat_statements, data in /dev/shm only when it
# has room, else in ${TMPDIR:-/tmp}), so a box never hand-rolls one.
set -eu
cd "$(dirname "$0")/.."
if command -v docker >/dev/null 2>&1; then exec docker compose -f compose.dev.yaml up -d --wait; fi

port=54318
dir=/dev/shm/aidenhq-pg
# One lock regardless of the dir selected below: callers can disagree on the dir when /dev/shm's free space moves.
lock="${TMPDIR:-/tmp}/aidenhq-pg.lock"
if [ ! -w /dev/shm ]; then
  dir="${TMPDIR:-/tmp}/aidenhq-pg"
else
  # A flow sweep's databases and WAL outgrow a small tmpfs (an agent box gets 1 GiB), so keep the data out of /dev/shm
  # unless it has 4 GiB to spare.
  room=$(df -Pk /dev/shm 2>/dev/null | awk 'NR==2 { print $4 }') || room=
  case "$room" in
    ''|*[!0-9]*) room=0 ;;
    *)
      if [ -e "$dir" ]; then
        reclaim=$(du -sk "$dir" 2>/dev/null | awk 'NR==1 { print $1 }') || reclaim=
        case "$reclaim" in ''|*[!0-9]*) reclaim=0 ;; esac
        room=$((room + reclaim))
      fi
      ;;
  esac
  [ "$room" -ge 4194304 ] || dir="${TMPDIR:-/tmp}/aidenhq-pg"
fi
pg_isready -q -h 127.0.0.1 -p "$port" && exit 0
# One start at a time: a second caller waits here, then finds the server the first one started. A lock whose holder died is taken over.
n=0
missing=0
until mkdir "$lock" 2>/dev/null; do
  holder=$(cat "$lock/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$lock"; continue; fi
  if [ -z "$holder" ]; then
    # The holder writes its pid just after `mkdir`; a lock still without one a few seconds later is stale.
    missing=$((missing + 1))
    [ "$missing" -le 3 ] || { rm -rf "$lock"; missing=0; continue; }
  else
    missing=0
  fi
  n=$((n + 1))
  [ "$n" -le 120 ] || { echo "dev-db: $lock is held; remove it if no start is running" >&2; exit 1; }
  sleep 1
done
echo $$ >"$lock/pid"
trap 'rm -rf "$lock"' EXIT
pg_isready -q -h 127.0.0.1 -p "$port" && exit 0
# Never remove a data dir under a live postmaster: wait for it, or stop rather than delete when it stays unresponsive.
if [ -f "$dir/postmaster.pid" ]; then
  holder=$(sed -n '1p' "$dir/postmaster.pid" 2>/dev/null || true)
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    n=0
    while [ "$n" -lt 60 ]; do
      pg_isready -q -h 127.0.0.1 -p "$port" && exit 0
      sleep 1
      n=$((n + 1))
    done
    echo "dev-db: the Postgres in $dir (pid $holder) is running but not answering on port $port; stop it first" >&2
    exit 1
  fi
fi
rm -rf "$dir"
mkdir -p "$dir"
chmod 700 "$dir"
# Loopback only, so trust stands in for compose's password (the tests' URL carries postgres:postgres either way).
initdb -D "$dir" -U postgres --auth=trust --no-sync >"$dir.init.log" 2>&1 || { cat "$dir.init.log" >&2; exit 1; }
pg_ctl -D "$dir" -l "$dir.log" -w -t 60 \
  -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories=$dir -c max_connections=400 -c shared_preload_libraries=pg_stat_statements -c fsync=off -c synchronous_commit=off -c full_page_writes=off" \
  start >/dev/null || { cat "$dir.log" >&2; exit 1; }
pg_isready -h 127.0.0.1 -p "$port"
