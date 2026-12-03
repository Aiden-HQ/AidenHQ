#!/usr/bin/env bash
# The hash of everything ops/vm/setup.sh installs as root: the scripts and pinned packages it reads, the unit templates it
# copies, the instance user, the exposure mode and whether Tailscale is left out. Apply writes it to the marker
# aidenhq-host-setup.path watches; setup records the same hash in /etc/default/aidenhq-host-setup when a run succeeds, so the
# host is reprovisioned only when one of these changed. Usage: host-setup-hash.sh <user> <exposure> [no-tailscale]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
{
  printf 'user=%s\nexposure=%s\nno_tailscale=%s\n' "${1:-}" "${2:-}" "${3:-0}"
  cat ops/vm/host-setup-hash.sh ops/vm/setup.sh ops/vm/host-setup-run.sh ops/vm/pins.json ops/vm/computer-net.sh \
    ops/vm/canary-net.sh ops/vm/public-fw.sh ops/vm/ufw-rules.sh \
    ops/units/aidenhq-thp.service ops/units/aidenhq-computer-net.service ops/units/aidenhq-ci-net.service \
    ops/units/aidenhq-canary-net.service ops/units/aidenhq-public-fw.service ops/units/aidenhq-public-fw-reload.service \
    ops/units/aidenhq-public-fw.path ops/units/aidenhq-host-setup.service ops/units/aidenhq-host-setup.path
} | sha256sum | cut -d' ' -f1
