#!/usr/bin/env bash
# Where the heavy jobs (the packages shards and board) run: GitHub-hosted, unless CI_SELF_HOSTED is 'true', the run is a push to
# main or a same-repo PR, this repo's other runs already hold BUSY+ hosted jobs (queued or running), and our self-hosted runners
# (CI_SELF_HOSTED_RUNNERS, default 1) have a free one for each heavy job: a job queued behind a busy self-hosted runner waits
# longer than one in GitHub's queue (2026-11-20: 10+ minutes behind the only runner). Any API error keeps them hosted. Fork PRs
# and merge trains never route there; the runners' job-started hook (modules/ci/runner) refuses them anyway.
# Env: ENABLED, HEAVY, RUNNERS, GH_TOKEN, REPO, RUN_ID. Writes `runner` (a JSON `runs-on` value) to $GITHUB_OUTPUT.
set -uo pipefail
BUSY=12 # of the free plan's ~20 concurrent hosted jobs, leaving room for this run's own
runner='"ubuntu-latest"'
if [ "$ENABLED" = true ] && [ "${HEAVY:-0}" -gt 0 ] && counts=$(set -o pipefail; for status in queued in_progress; do
    gh api "repos/$REPO/actions/runs?status=$status&per_page=100" --jq ".workflow_runs[] | select(.id != $RUN_ID) | .id" || exit 1
  done | while read -r id; do
    gh api "repos/$REPO/actions/runs/$id/jobs?per_page=100" --jq '[.jobs[] | select(.status == "queued" or .status == "in_progress") | (.labels | index("self-hosted") != null)] | "\(map(select(. | not)) | length) \(map(select(.)) | length)"' || exit 1
  done | awk '{h += $1; s += $2} END {print h + 0, s + 0}'); then
  read -r hosted self <<< "$counts"
  echo "other runs hold $hosted hosted and $self self-hosted jobs; this run has $HEAVY heavy jobs, $RUNNERS self-hosted runner(s)"
  [ "$hosted" -ge "$BUSY" ] && [ $(( RUNNERS - self )) -ge "$HEAVY" ] && runner='["self-hosted","aidenhq"]'
fi
echo "heavy jobs run on $runner"
echo "runner=$runner" >> "$GITHUB_OUTPUT"
