#!/bin/sh
# Usage: ~/tick.sh [<T-n|WOR-n>...] — the watch summary. Standing tasks to show every tick: AIDENHQ_TICK_TASKS="T-1358 T-1365".
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" tick "$@"
