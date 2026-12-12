#!/usr/bin/env bash
# One core-pg leg of the plan (ci.yml: `core-pg`, or `plan` itself when the plan is a single leg): core's deps installed, Postgres
# starting in the background (it writes $RUNNER_TEMP/pg.done), ~/core-timings restored. Env: FILES (the plan's ./paths), TIMEOUT,
# WEB and PW (true when a file builds core/web or drives Chromium; the Chromium cache is restored by the caller).
# Writes $RUNNER_TEMP/ran/ran.txt (what ran: ci-required fails a planned file no leg ran) and $RUNNER_TEMP/measured/timings.json.
set -euo pipefail
if [ "${WEB:-}" = true ]; then (cd core/web && bun install --frozen-lockfile --ignore-scripts --silent); fi
# Hosted Ubuntu restricts unprivileged user namespaces: bubblewrap (on the runner image; the module sandbox tests fail, never skip,
# without it) needs its AppArmor profile.
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/bwrap
if [ "${PW:-}" = true ]; then (cd core && bunx playwright-core install chromium-headless-shell); fi
until [ -f "$RUNNER_TEMP/pg.done" ]; do sleep 0.5; done
[ "$(cat "$RUNNER_TEMP/pg.done")" = 0 ] || { cat "$RUNNER_TEMP/pg.log"; exit 1; }
# Postgres at its container address, not the published 127.0.0.1 port: every byte through that port crosses docker-proxy, which
# took ~12% of a leg's wall on the 4-vCPU runner (lane 9.18c: 75.3/75.9 s through it, 67.1/67.3 s direct, same runner).
pg=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(docker compose -f core/compose.dev.yaml ps -q postgres)")
[ -n "$pg" ] || { echo "::error::no address for core's Postgres container"; exit 1; }
DATABASE_URL=$(sed -E "s#@[^/]+/#@$pg:5432/#" <<< "$DATABASE_URL")
export DATABASE_URL
cd core
# The cached timings order the files (the slowest start first); with --shard=1/1 bun writes this leg's measured files only.
if [ -f ~/core-timings/timings.json ]; then cp ~/core-timings/timings.json "$RUNNER_TEMP/timings.json"; fi
# shellcheck disable=SC2086 # FILES is the plan's space-separated list of ./paths
bun test --parallel=4 --timeout "$TIMEOUT" --timings "$RUNNER_TEMP/timings.json" --update-timings --shard=1/1 $FILES
mkdir -p "$RUNNER_TEMP/measured" "$RUNNER_TEMP/ran"
cp "$RUNNER_TEMP/timings.json" "$RUNNER_TEMP/measured/"
jq -r '.files | keys[]' "$RUNNER_TEMP/timings.json" > "$RUNNER_TEMP/ran/ran.txt"
