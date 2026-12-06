#!/usr/bin/env bash
# The host's Docker reclaim: prune-docker.service runs it every four hours and every apply runs it once on any outcome
# (reclaimAfterApply in ops/apply-config-work.sh, which sources this file before it checks anything out, so a rollback's
# older checkout still has it). Each step runs whatever the ones before it did; any step failing makes the whole fail.
# Sourced, it defines aidenhq_prune_docker and sets `cache_gb`; run, it runs it. `DOCKER` and `DF` name the binaries.

# The build-cache ceiling: 15% of the filesystem Docker's root directory lives on, clamped to [20, 45] GB (a fixed 20 GB
# evicted the shared base layers on a roomy disk, so every deploy rebuilt every image: keep the floor). The disk unreadable gives the floor.
aidenhq_build_cache_ceiling_gb() {
  local docker="${DOCKER:-docker}" df="${DF:-df}" root kb gb
  root="$(timeout -k 5s 15s "$docker" info -f '{{.DockerRootDir}}' 2>/dev/null)" || root=""
  kb=""
  [ -z "$root" ] || kb="$("$df" -Pk "$root" 2>/dev/null | awk 'NR==2 {print $2}')"
  case "$kb" in
    ''|*[!0-9]*) gb=20 ;;
    *) gb=$((kb * 1024 * 15 / 100 / 1000000000)) ;; # df -k blocks are 1024 bytes; Docker's GB are 10^9
  esac
  [ "$gb" -ge 20 ] || gb=20
  [ "$gb" -le 45 ] || gb=45
  printf '%s\n' "$gb"
}

# Seconds container $1 has been stopped. Fails with 1 for one that is not a candidate (running, a compose service, a computer
# box, never started) and 2 when its state could not be read. The stop time (not `container prune --filter until=`, which
# reads CREATED time) keeps a compose service an apply's snapshot just stopped from ever being a candidate.
aidenhq_stopped_for() {
  local out running finished service computer t
  out="$(timeout -k 5s 60s "${DOCKER:-docker}" inspect \
    -f '{{.State.Running}}|{{.State.FinishedAt}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "aidenhq.computer"}}' "$1" 2>/dev/null)" || return 2
  IFS='|' read -r running finished service computer <<< "$out"
  [ "$running" = false ] && [ -z "$service" ] && [ -z "$computer" ] || return 1
  t="$(date -u -d "$finished" +%s 2>/dev/null)" && [ "$t" -gt 0 ] || return 1
  echo $(( $(date +%s) - t ))
}

# Whether container $1 is still there: 0 yes, 1 gone, 2 the listing failed.
aidenhq_listed() {
  local all
  all="$(timeout -k 5s 60s "${DOCKER:-docker}" ps -aq 2>/dev/null)" || return 2
  grep -qxF -- "$1" <<< "$all"
}

# A container started with `docker run` and no --rm keeps its writable layer forever (two syft scans left 140 GB). Only one
# labelled aidenhq.oneoff=1 that has been stopped over a day goes, re-checked just before `docker rm`; no volume is touched.
# A container whose state could not be read, or that could not be removed, fails the sweep (the others are still tried).
aidenhq_prune_oneoffs() {
  local docker="${DOCKER:-docker}" ids id s rc=0 end=$((SECONDS + 300)) st
  ids="$(timeout -k 5s 60s "$docker" ps -aq --filter label=aidenhq.oneoff=1)" || { echo "prune-docker: could not list the one-off containers" >&2; return 1; }
  # shellcheck disable=SC2086 # container ids, one word each
  for id in $ids; do
    # The whole sweep is bounded (the apply holds its lock here), not only each docker call.
    [ "$SECONDS" -lt "$end" ] || { echo "prune-docker: the one-off sweep ran out of time" >&2; return 1; }
    s="$(aidenhq_stopped_for "$id")"; st=$?
    if [ "$st" -eq 0 ] && [ "$s" -ge 86400 ]; then
      s="$(aidenhq_stopped_for "$id")" && [ "$s" -ge 86400 ] || { echo "prune-docker: container $id changed state since it was inspected, kept"; continue; }
      timeout -k 5s 60s "$docker" rm "$id" >/dev/null 2>&1 && { echo "prune-docker: container $id removed, stopped $(( s / 3600 )) h ago"; continue; }
    elif [ "$st" -ne 2 ]; then continue
    fi
    # The state could not be read, or the removal failed: only a container confirmed gone is fine.
    aidenhq_listed "$id"; [ $? -eq 1 ] || { echo "prune-docker: container $id could not be inspected or removed" >&2; rc=1; }
  done
  return $rc
}

# The Build Cache row of `docker system df` as "<size bytes> <reclaimable bytes>"; nothing when unreadable.
aidenhq_cache_bytes() {
  timeout -k 5s 30s "${DOCKER:-docker}" system df --format '{{json .}}' 2>/dev/null | awk '
    function field(key,  s, n, u) {
      if (!match($0, "\"" key "\":\"[^\"]*\"")) return ""
      s = substr($0, RSTART + length(key) + 4, RLENGTH - length(key) - 5); sub(/[[:space:]].*$/, "", s)
      if (!match(s, /^[0-9]+(\.[0-9]+)?/)) return ""
      n = substr(s, 1, RLENGTH) + 0; u = substr(s, RLENGTH + 1)
      if (u == "TB") n *= 1e12; else if (u == "GB") n *= 1e9; else if (u == "MB") n *= 1e6; else if (u == "kB") n *= 1e3; else if (u != "B" && u != "") return ""
      return sprintf("%.0f", n) }
    /"Type":"Build Cache"/ { a = field("Size"); b = field("Reclaimable"); if (a != "" && b != "") print a, b; exit }'
}

aidenhq_prune_docker() {
  local docker="${DOCKER:-docker}" rc=0
  # A daemon that does not answer fails the run, but the steps below still try: it may be up again by then.
  timeout -k 5s 15s "$docker" info >/dev/null 2>&1 || { echo "prune-docker: the Docker daemon does not answer" >&2; rc=1; }
  cache_gb="$(aidenhq_build_cache_ceiling_gb)"
  local before size reclaimable
  read -r before _ <<< "$(aidenhq_cache_bytes)"
  # Whatever no build has used for 7 days goes first, however far under the ceiling the cache is.
  timeout -k 30s 15m "$docker" builder prune -af --filter until=168h >/dev/null 2>&1 \
    || { echo "prune-docker: the build cache prune of unused records failed" >&2; rc=1; }
  # Then the ceiling, least recently used first (`-a` counts the shared and internal records `docker system df` counts). buildx and the classic
  # builder each know one flag form, so the first failing is expected on an older CLI; both failing capped nothing.
  timeout -k 30s 15m "$docker" builder prune -af --max-used-space "${cache_gb}GB" >/dev/null 2>&1 \
    || timeout -k 30s 15m "$docker" builder prune -af --keep-storage "${cache_gb}GB" >/dev/null 2>&1 \
    || { echo "prune-docker: neither builder prune form capped the build cache" >&2; rc=1; }
  # An exit 0 is not a cap: `--max-used-space` budgets only unshared records, so a prune can leave the cache over its target.
  # 10 GB of headroom above the target is that overshoot. Over it with reclaimable bytes left and nothing freed means the prune did
  # nothing; one that shrank the cache after a heavy build day passed, and the next run carries on (AidenHQ#2911).
  read -r size reclaimable <<< "$(aidenhq_cache_bytes)"
  if [ -n "$size" ] && [ "$size" -gt $(( (cache_gb + 10) * 1000000000 )) ] && [ "${reclaimable:-0}" -gt 0 ] \
    && { [ -z "$before" ] || [ "$size" -ge "$before" ]; }; then
    echo "prune-docker: the build cache is $(( size / 1000000000 )) GB with $(( reclaimable / 1000000000 )) GB still reclaimable after the prune (ceiling ${cache_gb} GB)" >&2; rc=1
  fi
  # Two days of images for rollbacks; the computer images (aidenhq.keep=true) are removed by ops/prune-computer-images.sh.
  timeout -k 30s 10m "$docker" image prune -af --filter until=48h --filter label!=aidenhq.keep=true >/dev/null 2>&1 \
    || { echo "prune-docker: the image prune failed" >&2; rc=1; }
  aidenhq_prune_oneoffs || rc=1
  return $rc
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  aidenhq_prune_docker
  exit $?
fi
