#!/bin/sh
# Usage: ~/approvals.sh [write id] — pending approvals as JSON lines, or one write explained (read-only; decide through the aidenhq MCP).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" approvals "$@"
