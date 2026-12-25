#!/bin/sh
# `bun run test`'s worker count: half the cores, 2 to 8, or AIDENHQ_TEST_WORKERS=<n>. A worker holds about 11 connections of the
# dev Postgres's 400 (measured), so the cap is CPU, not connections: a world with module workers starts several Bun processes, and
# too many files at once on a busy machine starve them past the workers' 25 s start deadline.
cores=$( (nproc || sysctl -n hw.ncpu) 2>/dev/null || echo 4)
n=${AIDENHQ_TEST_WORKERS:-$((cores / 2))}
# Anything but a number goes to `bun test --parallel=`, which refuses it by name.
case $n in "" | *[!0-9]*) echo "AIDENHQ_TEST_WORKERS must be a number" >&2; echo invalid; exit 0 ;; esac
[ "$n" -le 8 ] || n=8
[ "$n" -ge 2 ] || n=2
echo "$n"
