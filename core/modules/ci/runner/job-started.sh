#!/usr/bin/env bash
# The runner's job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED, set in the Dockerfile): runs before any step of every job; a non-zero exit fails the job
# before checkout. Defence in depth for public repos (a fork PR can edit the workflow that routes jobs here). The decision is job-started.ts, run under
# `env -i` with only the three GITHUB_* values it needs, so a workflow's `env:` (NODE_OPTIONS, an allow list) can't reach it. The allow list is
# /opt/aidenhq/allowed, written by start.sh before the runner starts. /opt/aidenhq/node is the tool cache's node for this platform.
exec env -i GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}" GITHUB_EVENT_NAME="${GITHUB_EVENT_NAME:-}" GITHUB_EVENT_PATH="${GITHUB_EVENT_PATH:-}" \
  /opt/aidenhq/node /opt/aidenhq/job-started.ts
