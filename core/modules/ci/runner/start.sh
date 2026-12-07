#!/usr/bin/env bash
# The runner container's entrypoint (the launcher's `runner` kind). Before `docker start` the launcher copies one file into the
# fresh container, /opt/aidenhq/start/runner: data lines `key=value` with exactly the keys url, group, allowed and token. It is
# read here as data (never sourced), deleted at once so no job step finds the registration token, and checked. Then the runner
# registers ephemerally (one job, then it deregisters) with the label `aidenhq`, into `group` when one is given (another org's
# restricted group: the kernel never sends a non-fleet org without one), the job-started hook's allow list is written read-only,
# and the runner runs only once registration succeeded. AIDENHQ_RUNNER_ROOT prefixes both folders (tests only).
set -euo pipefail
root="${AIDENHQ_RUNNER_ROOT:-}"
aidenhq="$root/opt/aidenhq"
start="$aidenhq/start/runner"

url="" group="" allowed="" token="" seen=" "
if [ ! -f "$start" ]; then echo "start.sh: no start file at $start" >&2; exit 1; fi
while IFS= read -r line || [ -n "$line" ]; do
  key="${line%%=*}"
  [ "$key" != "$line" ] || { rm -f "$start"; echo "start.sh: a start line is not key=value" >&2; exit 1; }
  case "$seen" in *" $key "*) rm -f "$start"; echo "start.sh: $key is given twice" >&2; exit 1 ;; esac
  seen="$seen$key "
  value="${line#*=}"
  case "$key" in
    url) url="$value" ;;
    group) group="$value" ;;
    allowed) allowed="$value" ;;
    token) token="$value" ;;
    *) rm -f "$start"; echo "start.sh: unknown start key" >&2; exit 1 ;;
  esac
done < "$start"
rm -f "$start"

[[ "$url" =~ ^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]{0,38}$ ]] || { echo "start.sh: url is not https://github.com/<org>" >&2; exit 1; }
[[ "$group" =~ ^[A-Za-z0-9\ ._-]{0,80}$ ]] || { echo "start.sh: group is not a runner group name" >&2; exit 1; }
[ -n "$token" ] || { echo "start.sh: no registration token" >&2; exit 1; }
entries=()
# Split on spaces without globbing (`owner/*` stays as written).
read -r -a list <<< "$allowed" || true
for a in "${list[@]}"; do
  [[ "$a" =~ ^[A-Za-z0-9._-]+/(\*|[A-Za-z0-9._-]+)$ ]] || { echo "start.sh: allowed entry is not owner/* or owner/name" >&2; exit 1; }
  entries+=("$a")
done
[ "${#entries[@]}" -gt 0 ] || { echo "start.sh: no allowed repositories" >&2; exit 1; }

# The job-started hook's allow list, then read-only.
printf '%s\n' "${entries[@]}" > "$aidenhq/allowed"
chmod 0444 "$aidenhq/allowed"

cd "$root/home/runner"
args=(--unattended --ephemeral --disableupdate --url "$url" --name "aidenhq-$(hostname)" --labels aidenhq --work _work)
[ -z "$group" ] || args+=(--runnergroup "$group")
# The token goes to config.sh alone, in its environment (the runner reads ACTIONS_RUNNER_INPUT_<ARG>), never in an argv that
# any process on the host can list; run.sh never gets it.
ACTIONS_RUNNER_INPUT_TOKEN="$token" ./config.sh "${args[@]}"
unset token args
exec ./run.sh
