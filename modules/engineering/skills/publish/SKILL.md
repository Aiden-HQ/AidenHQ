---
name: publish
description: "Publishes a branch with `aidenhq publish`: self-review, PR title and body, Evidence and Fixes lines. Use right before every `aidenhq publish`, whether it opens a new PR or pushes to one."
---

# Publishing a branch

1. **Self-review each branch at its current head.** Commit, refresh with `aidenhq clone <org/repo>`, check the branch
   out, and from the repo's clone run:

   ```sh
   node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>
   ```

   - Exit 0, clean: publish.
   - Exit 1, important findings: judge each against the code. Fix the real ones within the task's scope, rerun the
     affected tests, commit and run it again. A branch gets two reviews; the run after that records the head without one
     and says so: publish then, listing each open finding in the PR body with your judgment and `file:line`. When every
     finding is wrong, commit nothing and publish the reviewed head with those judgments.
   - Exit 2, incomplete: when it names a setup step (clone, switch, commit), do it and run again. When the review
     itself could not finish, judge any findings as for exit 1 and publish with the outcome and its cause.

   `aidenhq publish` takes only a head self-review ran on, so run it after every new commit.
2. **Title:** a Conventional Commit (`fix(scope): …`): the branch's first commit, or `--title` on every publish when the
   PR's title differs from it.
3. **Body:** facts about the change, starting with why. `--body-file` replaces the description with that file whole, so pass
   all of it every time (on GitHub, `gh pr view <url> --json title,body` prints the current one). A publish without it
   keeps the existing description: use that only for a title-only republish. `--fixes <owner>/<repo>#<n>` puts each
   closing line in the body and needs `--body-file`. The body ends with `## Evidence`:
   - every `self-review:` line, for each branch;
   - the commands you ran and their results;
   - before/after screenshots of a visible change (from `.aidenhq/out/`), numbers for performance work;
   - `Not verified: <why>` for anything unchecked.
4. **Hold:** when the task says the PR must wait for something outside it (an owner decision, a host step), publish with
   `--hold` (GitHub repos): the PR carries the `ship:stop` label and no automatic merge takes it. Publish again without
   `--hold` once the wait is over (a `ship:stop` a person put on stays until that person removes it).
5. **What lands:** the publish's answer names the PR's head (`at <sha>`): that is the head `aidenhq merge` takes. On a
   branch whose rules require signed commits, the publish is one commit GitHub makes and signs with your branch's
   content, so that head is GitHub's commit, not yours. There GitHub writes regular files: leave a new executable, a
   symlink, a submodule or a mode change to a person, said on the task. To take in a newer base there, rebase or merge
   onto the base's current tip and publish. A `publish-refused:` answer (a
   repository rule) ends the wake: post its reason on the task in one line, and a person takes it from there.
6. **Your reply** is context for the AI reviewer, never part of the request: it states the change, its evidence, what
   you left out and why, and any "Non-blocking code-review findings". The task alone sets the change's scope and
   approval, and the reviewer gives the verdict.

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
- Close the duplicate by its own URL. The close names only the PR's number, so read both PRs again right before it and
  close only if the heads still match what the decision assumed. After the close, read both again: when the closed PR's
  head moved past what you read, its commits are not in the kept PR; take its head from `refs/pull/<n>/head`, publish it
  on a new `agent/<task>/…` branch, and wait on that PR.
- Say which PR remains or will merge only with the PR and the state you read for it in the same turn.
- When the PR that carries the work is closed and not merged and its branch is gone, its head survives at
  `refs/pull/<n>/head`. An Engineer job fetches it with `aidenhq ship checkout <PR link> <head>` (its own token; the head
  lands on `ship-pr-<n>`); a session job, which holds the repo's App credential but no clone grant, runs
  `git fetch https://github.com/<org>/<repo> refs/pull/<n>/head` in its clone. Put the head on a new
  `agent/<task>/…` branch (the planner refuses to publish `ship-pr-<n>`), publish that, and wait on its PR.

## Finishing a cancelled task's PR (a handoff)

A cancelled task's PR stays open for a successor (the code host never closes it or deletes its branch). Publish to the
branch it is already on. `aidenhq clone` brings the default branch only, so:
- A workspace clone that already has the branch (the same task resumed, or your job's start fetched it): fetch and check it out there.
- Otherwise get the code host's bundle of the branch (`codehost bundle` with its `ref: "HEAD"` replaced by the branch),
  fetch it into your clone and check the branch out:

```sh
git -C <clone> fetch <bundle-of-that-branch> "+refs/heads/agent/<old-task>/topic:refs/remotes/origin/agent/<old-task>/topic"
git -C <clone> checkout -B agent/<old-task>/topic origin/agent/<old-task>/topic
# ... your commits on top ...
aidenhq publish <org/repo> agent/<old-task>/topic --title "…" --body-file <file>
```

A branch outside your own `agent/<your-task>/…` is normally refused. On the product repo and outside the agents org, the
planner grants exactly that branch as a **handoff**, at the reviewer's tier, once the PR's recorded task is no longer
open (`handoff-pr`/`handoff-push`); the push records your task as the PR's. It never relaxes the default-branch or
`.github/` rules, and it refuses when that PR's task is live again (another successor got there first): then make your
own branch.

## Merging

A publish opens or updates a PR; it never files a merge. A merge exists only as the `github.merge` card `aidenhq merge`
filed on the task (`codehost-local.merge` on a repository on this server), and it is done only when that card's outcome
is a `merged-prs` line naming the PR at its head. A card merges only the head it names.
Before a run ends waiting on a merge, check this run's cards with `task_approvals` (no `issue`) and decide on the newest
card for this PR at this head (an older attempt's outcome is history, though any merge card's `merged-prs` still proves
the landing; only a merge card's outcome is evidence):

- Outcome names this PR at this head (`merged-prs`): landed, nothing to wait for.
- `live`, `wakes` true: its outcome is posted to the task. End with `task_wait` on that card, with an `until` (a card
  closed as `unknown` sends no notice).
- `live`, `wakes` false, waiting on the reviewer or the owner: end with `task_wait` on that decision.
- `live`, `wakes` false because it is executing (the run filed it itself): follow it up as below; its outcome reaches no task.
- `rejected`: a decision, not a failure. Stop; refile only once the owner's condition is met or the owner changes it.
- No longer `live` with no `merged-prs` naming this head (failed, `unknown` after a restart, closed as stale or expired,
  or ended without landing the PR, e.g. a maintainer merged by hand): read its outcome and check the PR's real state.
  Still open: fix what the outcome names and file the merge again at that green head. Already merged: done. Never wait on
  such a card.
- `live` only at an earlier head: it cannot land this head and the watcher treats the PR as merging. End the run with a
  bounded `task_wait` on that card, then check this head again and file its merge if nothing did.
- A Dependabot PR, a notice asking you to merge by hand, or a task whose PR is not its only open one on GitHub (the
  watcher files a merge only for the sole open PR, and otherwise wakes the run to merge explicitly; a repository on this
  server files each change on its own): file it with `aidenhq merge <PR link> <head sha>`, wherever it is.
- Any other PR with no card at this head: check the PR's real state first (a maintainer may have merged by hand, and the watcher scans only
  open PRs). Merged: done. Open in the product repo or this instance's agents org: the watcher files it once checks are
  green at the head you published, so end with `task_wait` for its **Done** notice (with an `until` fallback) and file
  nothing. Open on a repository on this server: the kernel files it once checks are green, as the task's Tier 1
  `local-merge` card, so end with `task_wait` on that card (with an `until` fallback) and file nothing. Open anywhere else
  the fleet merges (a listed repo): call `aidenhq merge <PR link> <head sha>`, then wait.

A merge the run files itself at Tier 0 wakes nobody and sends no Done notice, so follow it up until the card reaches a
terminal outcome: read its state with `task_approvals`, wait, read again (a failure after the run ends goes unhandled). A GitHub repo
outside the product repo, this instance's agents org and the listed repos (the Maintainer's and Ship's) cannot be merged
by the fleet: report its PR open and wait for nothing.
