# Duplicate PRs and manual merges

## Closing a duplicate PR

When a PR already exists for the change, publish to its own head branch; a second PR from a scratch branch (`ship-pr-<n>`)
is the duplicate, unless the live read below shows the other one closed.

- Before closing anything, read both PRs' live state (`state`, `merged`, `headRefName`). Close a PR only when it is open, the kept one is open, and the kept PR's head is the other's head or
  ahead of it. A PR already closed and not merged, or the only live copy of a fix, is not a duplicate: close nothing
  and work from the PR the state shows.
- When the PR that carries the work is closed and `merged`, the work has landed: close the PR you would otherwise keep
  and report the merged one as what landed (not a merge to wait on), only when that PR carries no change the merge does
  not. Compare the changes, not the commits (a squash merge never contains the head commit). A PR holding a change the
  merge does not stays open, and you work from it.
- Close the duplicate with `pr_close` (`repo`, `number`); right before it, read both PRs again and close only if the heads still match.
  After the close, read both again: when the closed PR's head moved past what you read, its commits are not in the kept
  PR; take its head from `refs/pull/<n>/head`, publish it on a new `agent/<task>/…` branch, and wait on that PR.
- Say which PR remains or will merge only with the PR and the state you read for it in the same turn.
- When the PR that carries the work is closed and not merged and its branch is gone, its head survives at
  `refs/pull/<n>/head`. Your box fetches it with `aidenhq ship checkout <PR link> <head>` (the box's read token for that one
  repository; the head lands on `ship-pr-<n>`). Put the head on a new
  `agent/<task>/…` branch (the planner refuses to publish `ship-pr-<n>`), publish that, and wait on its PR.

## Finishing a cancelled task's PR (a handoff)

A cancelled task's PR stays open for a successor and you publish to the branch it is already on: `references/handoff.md` has the fetch, checkout and publish steps.

## Merging

A publish opens or updates a PR; it never merges. A PR Ship adopted (a fleet task's PR, once opened) is Ship's: it merges by
itself once the merge rule is met at the head you published (checks green, code review passing, GitHub able to merge), and it

## Merging by hand

Merge one yourself with `pr_merge` (`repo`, `number`, `head`: the full 40-hex head the publish named; it merges only that
head) for a Dependabot PR, a notice asking you to merge by hand, a task whose PR Ship did not adopt, or a repository that
files each change on its own (`codehost_local`'s `change_merge`). Its answer decides what comes next:

- `ok`: merged, nothing to wait for; or entered the repository's merge queue, which can still drop it: end with `remind_at` a
  later time and confirm with `pr_state` that it merged.
- `refused` with `wait: …`: the PR is not ready yet (checks running, code review pending, the queue). End with `remind_at`
  a later time and ask again then; `fail: …` names what to fix, at the head the answer names.
- A write held for the AI reviewer or the owner returns at once and its outcome reaches the task (`task_approvals` lists
  it). A rejection is a decision, not a failure: stop, and refile only once the owner's condition is met or the owner changes it.
- Merged by someone else, or closed: read the PR's real state with `pr_state`; merged is done, closed needs its own answer.
  Never wait on a merge that cannot land.

A GitHub repo outside the product repo, this instance's agents org and the repos Ship covers cannot be merged by the fleet:
report its PR open and wait for nothing.
