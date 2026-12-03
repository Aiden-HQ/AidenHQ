#!/usr/bin/env bash
# The host's Docker reclaim: prune-docker.service runs it every four hours and every apply runs it once on any outcome
# (reclaimAfterApply in ops/apply-config-work.sh, which sources this file before it checks anything out, so a rollback's
# older checkout still has it). Each step runs whatever the ones before it did; any step failing makes the whole fail.
# Sourced, it defines aidenhq_prune_docker and sets `cache_gb`; run, it runs it. `DOCKER` and `DF` name the binaries.

# The build-cache ceiling: 15% of the filesystem Docker's root directory lives on, clamped to [20, 60] GB (a fixed 20 GB
# evicted the shared base layers on a roomy disk, so every deploy rebuilt every image). The disk unreadable gives the floor.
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
  [ "$gb" -le 60 ] || gb=60
  printf '%s\n' "$gb"
}

# Seconds container $1 has been stopped; fails for one that is running, a compose service, a computer box, never started
# or unreadable. The stop time (not `container prune --filter until=`, which reads CREATED time) keeps a compose service an
# apply's snapshot just stopped from ever being a candidate.
aidenhq_stopped_for() {
  local running finished service computer t
  IFS='|' read -r running finished service computer <<< "$(timeout -k 5s 60s "${DOCKER:-docker}" inspect \
    -f '{{.State.Running}}|{{.State.FinishedAt}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "aidenhq.computer"}}' "$1" 2>/dev/null)" || return 1
  [ "$running" = false ] && [ -z "$service" ] && [ -z "$computer" ] || return 1
  t="$(date -u -d "$finished" +%s 2>/dev/null)" && [ "$t" -gt 0 ] || return 1
  echo $(( $(date +%s) - t ))
}

# A container started with `docker run` and no --rm keeps its writable layer forever (two syft scans left 140 GB). Only one
# labelled aidenhq.oneoff=1 that has been stopped over a day goes, re-checked just before `docker rm`; no volume is touched.
aidenhq_prune_oneoffs() {
  local docker="${DOCKER:-docker}" ids id s rc=0 end=$((SECONDS + 300))
  ids="$(timeout -k 5s 60s "$docker" ps -aq --filter label=aidenhq.oneoff=1)" || { echo "prune-docker: could not list the one-off containers" >&2; return 1; }
  # shellcheck disable=SC2086 # container ids, one word each
  for id in $ids; do
    # The whole sweep is bounded (the apply holds its lock here), not only each docker call.
    [ "$SECONDS" -lt "$end" ] || { echo "prune-docker: the one-off sweep ran out of time" >&2; return 1; }
    s="$(aidenhq_stopped_for "$id")" && [ "$s" -ge 86400 ] || continue
    s="$(aidenhq_stopped_for "$id")" && [ "$s" -ge 86400 ] || { echo "prune-docker: container $id changed state since it was inspected, kept"; continue; }
    if timeout -k 5s 60s "$docker" rm "$id" >/dev/null 2>&1; then echo "prune-docker: container $id removed, stopped $(( s / 3600 )) h ago"
    elif timeout -k 5s 60s "$docker" ps -aq 2>/dev/null | grep -qx -- "$id"; then echo "prune-docker: container $id could not be removed" >&2; rc=1
    fi
  done
  return $rc
}

aidenhq_prune_docker() {
  local docker="${DOCKER:-docker}" rc=0
  # A daemon that does not answer fails the run, but the steps below still try: it may be up again by then.
  timeout -k 5s 15s "$docker" info >/dev/null 2>&1 || { echo "prune-docker: the Docker daemon does not answer" >&2; rc=1; }
  cache_gb="$(aidenhq_build_cache_ceiling_gb)"
  # Least recently used first (`-a` counts the shared and internal records `docker system df` counts). buildx and the classic
  # builder each know one flag form, so the first failing is expected on an older CLI; both failing capped nothing.
  timeout -k 30s 15m "$docker" builder prune -af --max-used-space "${cache_gb}GB" >/dev/null 2>&1 \
    || timeout -k 30s 15m "$docker" builder prune -af --keep-storage "${cache_gb}GB" >/dev/null 2>&1 \
    || { echo "prune-docker: neither builder prune form capped the build cache" >&2; rc=1; }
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
