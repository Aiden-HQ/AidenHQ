#!/bin/sh
# Starts the image's Postgres 18 on 127.0.0.1:54318, the address core's flow tests use (core/compose.dev.yaml publishes the same on a hosted
# runner), with that file's settings. The container takes one job and is removed, so nothing here needs to be durable.
set -eu
/usr/lib/postgresql/18/bin/pg_ctl -D /opt/aidenhq/pgdata -l /tmp/postgres.log -w -t 30 \
  -o "-h 127.0.0.1 -p 54318 -k /tmp -c max_connections=400 -c shared_preload_libraries=pg_stat_statements -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start \
  || { cat /tmp/postgres.log >&2; exit 1; }
