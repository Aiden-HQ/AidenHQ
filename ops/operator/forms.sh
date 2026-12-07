#!/bin/sh
# Usage: ~/forms.sh [days] — agents' open multiple-choice questions awaiting the owner (default 4 days; read-only).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" forms "$@"
