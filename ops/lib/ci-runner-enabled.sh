#!/usr/bin/env bash
# The CI runner instances this host has enabled, one unit name per line (`aidenhq-ci-runner@<n>.service`). Sourced by
# ops/host-metrics.sh. An enabled instance has no unit file, only an install link, so `list-unit-files` never lists it (only
# the template, as `indirect`). Systemd loads every instance a target wants and `list-units --all` lists them stopped as well,
# so that list filtered by `is-enabled` is the enabled set; a disabled or masked instance is dropped by `is-enabled`.
ci_runner_enabled_units() {
  local u
  systemctl --user list-units --all --plain --no-legend --no-pager 'aidenhq-ci-runner@*' 2>/dev/null | awk '{print $1}' | while read -r u; do
    if [ "$(systemctl --user is-enabled "$u" 2>/dev/null)" = enabled ]; then printf '%s\n' "$u"; fi
  done
}
