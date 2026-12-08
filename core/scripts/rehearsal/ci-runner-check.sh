#!/usr/bin/env bash
# Live CI runner registration, as root, with the release's own ci-runner image: it must register with GitHub and listen for jobs.
# The rehearsal vault's credentials are scrambled, so the kernel cannot mint a registration token; the operator mints one for a
# THROWAWAY org (never an org whose repositories have jobs: an ephemeral runner with the `aidenhq` label would take one) and gives it
# on stdin, never argv:
#     gh api -X POST orgs/<throwaway-org>/actions/runners/registration-token --jq .token | ssh root@<vm> 'bash ci-runner-check.sh <throwaway-org>'
# In an org whose repositories have jobs, give a runner group as the second argument instead: one whose visibility is `selected` with no
# repository selected and public repositories refused, so the runner can take no job at all (the label `aidenhq` is the image's own):
#     gh api -X POST orgs/<org>/actions/runner-groups -f name=rehearsal-none -f visibility=selected   (delete it afterwards)
#     ... | ssh root@<vm> 'bash ci-runner-check.sh <org> rehearsal-none'
# The container is the launcher's own (core/launcher/runner.ts runnerCreateArgs: runc, ALL caps dropped, no-new-privileges, the same
# limits, the start file copied in before start), on the default bridge instead of the CI network. The allowed list names no real
# repository, so a job that did arrive would be refused by the job-started hook.
# Env: REHEARSAL_CI_IMAGE (default: the ci-runner image the host holds).
set -uo pipefail
ORG="${1:?usage: ci-runner-check.sh <throwaway github org> (the registration token on stdin)}"
[[ "$ORG" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,38}$ ]] || { echo "FAIL not an org name"; exit 2; }
# This host holds no GitHub credential to read the group's settings, so the operator makes it fresh, as above; the org-wide Default group
# reaches every repository and is refused.
GROUP="${2:-}"; [[ "$GROUP" =~ ^[A-Za-z0-9._-]{0,80}$ ]] || { echo "FAIL not a runner group name"; exit 2; }
[ "${GROUP,,}" != default ] || { echo "FAIL the Default group reaches every repository: make a selected-only group with none selected"; exit 2; }
IFS= read -r TOKEN || true; [ -n "$TOKEN" ] || { echo "FAIL no registration token on stdin"; exit 2; }
fail=0; pass() { echo "PASS $*"; }; bad() { echo "FAIL $*"; fail=1; }
IMG="${REHEARSAL_CI_IMAGE:-$(docker images --format '{{.Repository}}@{{.Digest}}' | grep -E '/ci-runner@sha256' | head -1)}"
[ -n "$IMG" ] || { echo "FAIL no ci-runner image on this host (set REHEARSAL_CI_IMAGE)"; exit 1; }
NAME="rehearsal-ci-runner"; docker rm -f "$NAME" >/dev/null 2>&1
# A private folder, a file the image's runner user can read once inside (docker cp makes it root-owned), as the launcher does.
DIR="$(mktemp -d)"; F="$DIR/runner"; trap 'rm -rf "$DIR"; docker rm -f "$NAME" >/dev/null 2>&1' EXIT
printf 'url=https://github.com/%s\ngroup=%s\nallowed=rehearsal-none/none\ntoken=%s\n' "$ORG" "$GROUP" "$TOKEN" >"$F"; chmod 0644 "$F"; TOKEN=""
docker create --name "$NAME" --runtime=runc --init --cap-drop ALL --security-opt no-new-privileges --memory 8g --memory-swap 8g --cpus 4 --pids-limit 2048 \
  --entrypoint /opt/aidenhq/start.sh "$IMG" >/dev/null || { echo "FAIL docker create"; exit 1; }
docker cp "$F" "$NAME:/opt/aidenhq/start/runner" || { echo "FAIL could not place the start file"; exit 1; }
rm -f "$F"
docker start "$NAME" >/dev/null || { echo "FAIL docker start"; exit 1; }
for _ in $(seq 1 90); do
  logs="$(docker logs "$NAME" 2>&1)"
  case "$logs" in
    *"Listening for Jobs"*) break ;;
    *"Http response code: "[45]*|*"start.sh:"*|*"Failed"*) break ;;
  esac
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = true ] || break
  sleep 2
done
logs="$(docker logs "$NAME" 2>&1)"
case "$logs" in *"Runner successfully added"*|*"Connected to GitHub"*) pass "the runner registered with GitHub (org $ORG${GROUP:+, group $GROUP})" ;; *) bad "registration did not complete: $(printf '%s' "$logs" | tail -3 | tr '\n' ' ' | cut -c1-300)" ;; esac
case "$logs" in *"Listening for Jobs"*) pass "the runner listens for jobs" ;; *) bad "the runner never listened for jobs" ;; esac
docker exec "$NAME" sh -c 'test ! -e /opt/aidenhq/start/runner' && pass "the start file (with the token) is gone from the container" || bad "the start file is still in the container"
echo "INFO the ephemeral runner is removed from GitHub when its container stops and GitHub reaps it; remove it now with: gh api -X DELETE orgs/$ORG/actions/runners/<id> (list: gh api orgs/$ORG/actions/runners)"
[ "$fail" = 0 ] && echo "ci-runner-check: all PASS" || echo "ci-runner-check: FAIL above"
exit "$fail"
