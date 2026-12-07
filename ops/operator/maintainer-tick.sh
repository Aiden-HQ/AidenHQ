#!/bin/bash
# Fleet watch: what the Maintainer is doing (its tasks, labels on the product repo, closes) — runs on the Mac.
D=$(dirname "$0")
echo "== Maintainer"
node "${AIDENHQ_OPS:-$D/aidenhq-ops.mjs}" find Maintainer 2>/dev/null
echo "  agent-fix open: $(gh issue list -R Aiden-HQ/AidenHQ --label agent-fix --state open --json number -q length 2>/dev/null || echo '?')  closed last 1h: $(gh issue list -R Aiden-HQ/AidenHQ --state closed --search "closed:>=$(date -u -v-1H +%Y-%m-%dT%H:%M)" --json number -q '[.[].number]|join(",")' 2>/dev/null)"
