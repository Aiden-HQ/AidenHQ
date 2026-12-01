# code-review

## What it does

Reviews pull requests on the repos you list, or one PR on request, and a whole repository at a commit on request. Each moment (a PR opens, each push) runs a list of
combos, each an engine (Codex, Claude Code or Codegenie), a model and an effort, in a credential-free box; each combo posts
its own GitHub review, a write the AI reviewer approves. Every run keeps its engine, model, effort, billed cost, tokens,
duration and findings (with their later outcome) in the module's SQLite, read through `code_review_overview`, `code_review_run_detail` and `code_review_runs`.

The review computer is the only boundary, as for Engineers; nothing is jailed inside it. Claude Code runs with its own sandbox off
(gVisor can't give it a network namespace); Codex keeps its read-only sandbox. Threat model and why: `docs/design/code-review.md`.

## Connect

Needs the `github` module. Add repos by asking Aiden (the Reviewer Manager changes `code_review`) or in the module's
settings. It hears what changes on watched repos from the github module's change feed (within about a minute), so nothing
polls GitHub.

## The merge gate: `aidenhq/review`

A repo with a mandatory reviewer in any tier is gated: every open, non-draft PR head gets one final commit status
`aidenhq/review` (success when reviewed or no review is needed; failure with what unblocks it: open findings, a review that
failed, wasn't posted or hit the spend limit, a backlog PR that needs `aiden review`). Nothing is written while a review runs.
Ship and the code host's merge queue require it on a gated repo whatever the ruleset says; so that GitHub's own Merge button
waits too, a repo admin adds it to the default branch's ruleset as a required status check beside `ci-required`, with no
`integration_id` (the App and the owner both write it) and strict ("branch up to date") off. Design and costs:
`docs/design/code-review.md` ("The status `aidenhq/review`").

**Retiring a gated repo** (it stops being gated: its mandatory reviewers removed, or the repo unwatched) goes in this order:

1. A repo admin removes `aidenhq/review` from the ruleset's required checks.
2. Then the repo is ungated in `code_review`. Code review stops writing the status at once; heads keep the last one they got.

In the other order, open PRs without a status wait on GitHub's "Expected" until step 1 is done.

Notes for other installs: the check isn't pinned to one GitHub App (both identities write it); GitHub's merge queue needs a status
on its own merge-group commits, which code review doesn't write, so keep the merge queue off on a gated repo.

## What agents get

- The `code_review` connection. Read: `code_review_config`, `code_review_runs`, `code_review_findings`, `code_review_combos`
  (the gate's reviews for a change: an Engineer's self-review runs them), `code_review_overview`, `code_review_run_detail`, `code_review_report`, `code_review_catalog`,
  `code_review_available`. Write: `code_review_run`, `code_review_configure`, `code_review_resolve` (answer a finding),
  `code_review_dismiss`.
- The `reviewer-manager` agent is conversation only: it reads review threads, holds no code tools and no delegation, and
  also gets `github_pr_threads` and `github_issue_comment`.

## New installs

In the default bundle. Idle until a repo is added: nothing runs or spends by itself, and the Reviewer Manager has no
heartbeat or schedule.
