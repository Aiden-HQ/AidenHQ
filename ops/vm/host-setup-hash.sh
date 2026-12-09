#!/usr/bin/env bash
# The hash of everything ops/vm/setup.sh installs as root: the scripts and pinned packages it reads, the unit templates it
# copies, the instance user, the exposure mode, whether Tailscale is left out and whether the public HTTPS front door (Caddy)
# is compiled. Apply writes it to the marker aidenhq-host-setup.path watches; setup records the same hash in
# /etc/default/aidenhq-host-setup when a run succeeds, so the host is reprovisioned only when one of these changed.
# The mode is the desired one (settings.exposure), not the firewall mode setup derives from it: a public host whose Caddy
# is not compiled yet runs a temporary `local` firewall, and the caddy flag below is what re-runs setup once apply compiles it.
# Usage: host-setup-hash.sh <user> <exposure> [no-tailscale] [caddy]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
{
  printf 'user=%s\nexposure=%s\nno_tailscale=%s\ncaddy=%s\n' "${1:-}" "${2:-}" "${3:-0}" "${4:-0}"
  cat ops/vm/host-setup-hash.sh ops/vm/setup.sh ops/vm/host-setup-run.sh ops/lib/kernel-exports.sh \
    ops/vm/pins.json ops/vm/computer-net.sh \
    ops/vm/canary-net.sh ops/vm/public-fw.sh ops/vm/ufw-rules.sh ops/vm/kernel-updates.sh ops/vm/cutover-run.sh \
    services/computer/image/gitleaks/go.mod services/computer/image/gitleaks/go.sum \
    ops/units/aidenhq-thp.service ops/units/aidenhq-computer-net.service ops/units/aidenhq-ci-net.service \
    ops/units/aidenhq-canary-net.service ops/units/aidenhq-apps-tools-net.service ops/units/aidenhq-public-fw.service ops/units/aidenhq-public-fw-reload.service \
    ops/units/aidenhq-kernel-updates.service ops/units/aidenhq-kernel-updates.timer \
    ops/units/aidenhq-public-fw.path ops/units/aidenhq-host-setup.service ops/units/aidenhq-host-setup.path \
    ops/units/aidenhq-cutover.service ops/units/aidenhq-cutover.path
} | sha256sum | cut -d' ' -f1
