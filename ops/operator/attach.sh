#!/bin/sh
# Usage: ~/attach.sh <T-n|WOR-n> <file>... — attaches files to a task (design references go to the fleet as files).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" attach "$@"
