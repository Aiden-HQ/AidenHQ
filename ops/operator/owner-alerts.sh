#!/bin/sh
# Usage: ~/owner-alerts.sh [minutes] — what the fleet told the owner, failed work and unhealthy apps over the last N minutes (default 30; read-only).
exec node "${AIDENHQ_OPS:-$(dirname "$0")/aidenhq-ops.mjs}" alerts "$@"
