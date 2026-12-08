#!/bin/sh
# Usage: ~/forms.sh [days] — agents' open multiple-choice questions awaiting the owner (every one by default; a number of days limits it; read-only).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" forms "$@"
