#!/usr/bin/env bash
# One core-pg leg of the plan (ci.yml: `core-pg`, or `plan` itself when the plan is a single leg): core's deps installed, Postgres
# starting in the background (it writes $RUNNER_TEMP/pg.done), ~/core-timings restored. Env: FILES (the plan's ./paths), TIMEOUT,
# WEB and PW (true when a file builds core/web or drives Chromium; the Chromium cache is restored by the caller).
# Writes $RUNNER_TEMP/ran/ran.txt (what ran: ci-required fails a planned file no leg ran) and $RUNNER_TEMP/measured/timings.json.
set -euo pipefail
if [ "${WEB:-}" = true ]; then (cd core/web && bun install --frozen-lockfile --ignore-scripts --silent); fi
# Hosted Ubuntu restricts unprivileged user namespaces: bubblewrap (on the runner image; the module sandbox tests fail, never skip,
# without it) needs its AppArmor profile. A self-hosted runner has no bwrap and takes only legs that don't need it (select.ts).
if [ -x /usr/bin/bwrap ]; then
  printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
  sudo apparmor_parser -r /etc/apparmor.d/bwrap
fi
if [ "${PW:-}" = true ]; then (cd core && bunx playwright-core install chromium-headless-shell); fi
until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done
[ "$(cat "$RUNNER_TEMP/pg.done")" = 0 ] || { cat "$RUNNER_TEMP/pg.log"; exit 1; }
cd core
# The cached timings order the files (the slowest start first); with --shard=1/1 bun writes this leg's measured files only.
if [ -f ~/core-timings/timings.json ]; then cp ~/core-timings/timings.json "$RUNNER_TEMP/timings.json"; fi
# shellcheck disable=SC2086 # FILES is the plan's space-separated list of ./paths
bun test --parallel=4 --timeout "$TIMEOUT" --timings "$RUNNER_TEMP/timings.json" --update-timings --shard=1/1 $FILES
mkdir -p "$RUNNER_TEMP/measured" "$RUNNER_TEMP/ran"
cp "$RUNNER_TEMP/timings.json" "$RUNNER_TEMP/measured/"
jq -r '.files | keys[]' "$RUNNER_TEMP/timings.json" > "$RUNNER_TEMP/ran/ran.txt"
