#!/usr/bin/env bash
# Runs a job's suites side by side, one per CPU (node's count: `nproc` shows the host's CPUs inside a container with a quota). The
# plan is the job's matrix entries, a JSON array in $ENTRIES (name, dir, run, secs). Each suite gets its own timeout, 3x its listed
# time (`secs` in areas.json: its share of a shard's time) and at least 180 s (the CPU-bound suites run 2-3x slower side by side),
# so a hang fails with its own log instead of the job's. No retries: a flaky test is removed, never re-run (owner). Prints each
# suite's log in a group, then the failed suites, and adds a table of times to the job summary (the numbers that keep `secs` honest).
# Env: ENTRIES; TESTED_SHA (the immutable commit the checkout came from); KIND (`modules`: the kernel's and the scripts' packages are
# installed for it whatever the suites).
set -uo pipefail
list=$(mktemp)
jq -r '.[] | [.name, .dir, .run, .secs] | @tsv' <<< "$ENTRIES" > "$list" || exit 1
echo "Suites: $(cut -f1 "$list" | tr '\n' ' ')"
# The packages these suites share, installed once, here, side by side; no suite's run installs them, since two installs in one
# directory delete each other's files under the suites reading them: scripts/node_modules (the scripts suites, the kernel's
# authority CLI, the twin), the kernel's (its suite, the scripts suites import kernel sources, kernel/sdk's tests, every module
# suite), kernel/sdk's (its suite, the twin's pack), core's (its two entries) and the two modules the kernel's tests import (shared by its entries).
dirs=$(cut -f2 "$list"); pids=()
need() { [ "${KIND:-}" = modules ] || grep -qxE "$1" <<< "$dirs"; }
need 'scripts|kernel|fixtures/twin' && { (cd scripts && bun install --frozen-lockfile --ignore-scripts --silent) & pids+=($!); }
need 'scripts|kernel|kernel/sdk' && { (cd kernel && bun install --frozen-lockfile --ignore-scripts --silent) & pids+=($!); }
grep -qxE 'kernel/sdk|fixtures/twin' <<< "$dirs" && { (cd kernel/sdk && bun install --frozen-lockfile --ignore-scripts --silent) & pids+=($!); }
# `core` and `core/modules-gate` share one, so neither installs it: two bun installs in a directory delete each other's files.
grep -qx 'core' <<< "$dirs" && { (cd core && bun install --frozen-lockfile --ignore-scripts --silent) & pids+=($!); }
for d in modules/dispatch/service modules/github; do
  grep -qx kernel <<< "$dirs" && { (cd "$d" && bun install --frozen-lockfile --ignore-scripts --silent) & pids+=($!); }
done
for p in "${pids[@]}"; do wait "$p" || exit 1; done
# A plan entry whose directory is missing runs as `gone:` and exits 0, so a shard could be green with a suite that never ran. A
# directory the tested commit still has as a tree but the workspace does not is exactly that: fail the shard. `HEAD` would not do:
# the suites make commits, so PR code can commit a deletion and move `HEAD` off the tested tree. Checked before the run too, so a
# lifecycle script that deletes one fails here rather than passing as `gone:`, and after it, so a deletion during the run is caught.
vanished() {
  while IFS=$'\t' read -r name dir _; do
    if [ -n "$dir" ] && [ "$(git cat-file -t "$TESTED_SHA:$dir" 2>/dev/null)" = tree ] && [ ! -d "$dir" ]; then
      echo "::error::$name: $dir is in the tested commit but not on disk ($1)"
      return 1
    fi
  done < "$list"
}
vanished before || exit 1
logs=$(mktemp -d)
one() {
  IFS=$'\t' read -r name dir run secs <<< "$1"
  local n t start rc
  n=$(tr '/#' '__' <<< "$name")
  t=$(( secs * 3 > 180 ? secs * 3 : 180 ))
  start=$(date +%s)
  # The map is read from the base, so a PR that deletes a suite's folder still lists it: nothing is left to test.
  if [ -d "$dir" ]; then (cd "$dir" && timeout -k 10 "$t" bash -eo pipefail -c "$run") > "$logs/$n.log" 2>&1; rc=$?; else echo "gone: $dir" > "$logs/$n.log"; rc=0; fi
  echo "$rc $(( $(date +%s) - start )) $t" > "$logs/$n.rc"
}
export -f one
export logs
grep -v '^$' "$list" | tr '\n' '\0' | xargs -0 -r -P "$(node -p 'require("os").availableParallelism()')" -I{} bash -c 'one "$1"' _ {}
status=0
failed=()
summary="| suite | took (s) | listed secs |"$'\n'"|---|---|---|"
while IFS=$'\t' read -r name dir run secs; do
  [ -n "$name" ] || continue
  n=$(tr '/#' '__' <<< "$name")
  read -r rc took t < "$logs/$n.rc"
  what="exit $rc"
  case "$rc" in 124|137) what="timed out after ${t}s" ;; esac
  echo "::group::$name ($what, ${took}s)"; cat "$logs/$n.log"; echo "::endgroup::"
  [ "$rc" = 0 ] || { echo "::error::$name failed ($what)"; failed+=("$name"); status=1; }
  summary+=$'\n'"| $name | $took | $secs |"
done < "$list"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "$summary" >> "$GITHUB_STEP_SUMMARY"
[ "$status" = 0 ] || echo "Failed suites: ${failed[*]}"
vanished after || status=1
exit $status
