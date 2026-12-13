---
name: publish
description: "Publishes a branch with `aidenhq publish` and its PR with pr_open or pr_update: self-review, PR title and body, Evidence and Fixes lines, a hold, a merge. Use right before every `aidenhq publish`, whether it opens a new PR or pushes to one."
---

# Publishing a branch

1. **Self-review each branch at its current head.** Commit, check the branch out, and from the repo's clone run:

   ```sh
   node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>
   ```

   - Exit 0, clean: publish.
   - Exit 1, important findings: judge each against the code. Fix the real ones within the task's scope, rerun the
     affected tests, commit and run it again. A branch gets two reviews (a Ship fix that merged the base in: one); the run after that records the head without one
     and says so: publish then, listing each open finding in the PR body with your judgment and `file:line`. When every
     finding is wrong, commit nothing and publish the reviewed head with those judgments.
   - Exit 2, incomplete: when it names a setup step (clone, switch, commit), do it and run again. When the review
     itself could not finish, judge any findings as for exit 1 and publish with the outcome and its cause.

   `aidenhq publish` takes only a head self-review ran on (a head with none exits 2 and publishes nothing): run it after
   every new commit.
   `aidenhq publish <org/repo> <branch>` pushes the branch; its PR is the `github` connection's `pr_open` (head: the
   branch), or `pr_update` for the PR already open on it. A `local/…` repository has no GitHub: its change is
   `codehost_local`'s `change_open` (which also updates an open one and starts its checks).
2. **Title:** a Conventional Commit (`fix(scope): …`): the branch's first commit, or the PR's own title when it differs.
3. **Body:** facts about the change, starting with why. `pr_update`'s body replaces the description whole, so pass all of
   it every time (on GitHub, `gh pr view <url> --json title,body` prints the current one). A `Fixes <owner>/<repo>#<n>` line
   per closed issue goes in the body. The body ends with `## Evidence`:
   - every `self-review:` line, for each branch;
   - the commands you ran and their results;
   - before/after screenshots of a visible change (from `.aidenhq/out/`), numbers for performance work;
   - `Not verified: <why>` for anything unchecked.
4. **Hold:** when the task says the PR must wait for something outside it (an owner decision, a host step), call `pr_hold`
   (`repo`, `number`) right after `pr_open`, in the same turn (a new head has no green checks or code-review verdict yet, so
   nothing merges it before the label): the PR carries the `ship:stop` label and leaves the merge queue, so no automatic merge
   takes it. Call `pr_hold` with `hold: false` once the wait is over (it lifts only the label it put on: a person's own
   `ship:stop` stays until they remove it). It holds only a PR your task opened.
5. **What lands:** the publish's answer names the PR's head (`at <sha>`): that is the head `pr_merge` takes. On a
   branch that requires signed commits, the publish is one commit GitHub makes and signs with your content, so that
   head is GitHub's. There GitHub writes regular files: leave a new executable, a symlink, a submodule or a mode change
   to a person, said on the task. To take in a newer base there, rebase or merge onto the base's tip and publish.
   On a repository the owner listed in `github_human_repos`, each publish is one commit GitHub makes and signs as his own
   sign-in with your content (regular files only, as above); your next publish of the branch builds on your own last head.
   A `publish-refused:` answer (a repository rule) ends the wake: post its reason on the task in one line.
6. **Your reply** is context for the AI reviewer, never part of the request: it states the change, its evidence, what
   you left out and why, and any "Non-blocking code-review findings". The task alone sets the change's scope and
   approval, and the reviewer gives the verdict. End it with **Decisions**: 5 to 10 lines, the choices you made and why:
   the next round (findings, a red check, a comment) starts afresh from the PR, this reply and the thread.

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
files the "Ship: fix …" tasks for the findings, red checks and conflicts its settings cover. While it has an open such task
for the PR, only that task pushes. Until then your pushes are allowed: repair what it reports, including a blocker its
settings do not cover. Your task also watches: `github_wait` on the PR, end the run, and act on the comment that wakes you. When Ship
holds the PR, its comment says what resumes it: a stall hold's new commit is yours to push; a cap or fork hold needs a person.
Close the task when its **Done** notice says the PR merged; a comment saying it closed without merging leaves
the task open.
`pr_state` (`repo`, `number`) says where a PR stands; its `merge` field is what `pr_merge` would do at its head now.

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
