#!/usr/bin/env bash
# Eval-only (not product code): the computers' network with every box egress rejected except the launcher's box listener,
# so a session reaches nothing but the model gateway and its own repo bundle. The product repo is public: with the Internet
# open, a harness could read the very PR it is asked to write. Rejected, not dropped, so a package install fails at once
# instead of hanging. Run as root before `run.ts`.
set -euo pipefail
bash "$(dirname "$0")/../../launcher/computer-net.sh"
nft add table inet aidenhq_eval_boxes 2>/dev/null || true
nft -f - <<'RULES'
table inet aidenhq_eval_boxes
delete table inet aidenhq_eval_boxes
table inet aidenhq_eval_boxes {
  chain forward {
    type filter hook forward priority filter - 2; policy accept;
    iifname "ahq-core-boxes" counter reject
  }
}
RULES
echo "box egress rejected: only the launcher's box listener answers"
