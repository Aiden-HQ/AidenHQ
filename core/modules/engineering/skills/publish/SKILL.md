---
name: publish
description: "Publishes a branch with `aidenhq publish` and its PR with pr_open or pr_update: an advisor simplify pass, self-review, PR title and body, Evidence and Fixes lines, a hold, a merge. Use right before every `aidenhq publish`, whether it opens a new PR or pushes to one."
---

# Publishing a branch

1. **Simplify** before a branch's first publish (or first `aidenhq apply`), unless the change stays in one file and
   changes no exported function, type or schema. On that branch, its work committed, send the advisor (`advisor_ask`) your plan and the diff (`git diff origin/<base>...HEAD`, read first:
   send excerpts, never credentials or bulk private data) and ask what to delete, merge or reuse. Apply what fits, rerun
   the checks and commit.
2. **Self-review each branch at its current head.** Commit, check the branch out, and from the repo's clone run:

   ```sh
   node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>
   ```

   - Exit 0, clean: publish.
   - Exit 1, important findings: judge each against the code. Fix the real ones within the task's scope, rerun the
     affected tests, commit and run it again. A branch gets two reviews (a Ship fix that merged the base in: one); the
     run after that records the head without one: publish then, listing each open finding in the PR body with your
     judgment and `file:line`. When every finding is wrong, commit nothing and publish the reviewed head with those judgments.
   - Exit 2, incomplete: when it names a setup step (clone, switch, commit), do it and run again. When the review
     itself could not finish, judge any findings as for exit 1 and publish with the outcome and its cause.
   - A finding that the change could act on the wrong record: `references/reviews-and-rejections.md`, before anything else.

   `aidenhq publish` takes only a head self-review ran on: run it after every new commit.
3. **Publish.** `aidenhq publish <org/repo> <branch>` pushes the branch; its PR is the `github` connection's `pr_open`
   (head: the branch), or `pr_update` for the PR already open on it. A `local/…` repository's change is
   `codehost_local`'s `change_open`. When a PR already exists for the change, publish to its own head branch
   (`references/duplicates-and-merging.md` before closing any duplicate). A cancelled task's open PR:
   `references/handoff.md`.
4. **Title:** a Conventional Commit (`fix(scope): …`).
5. **Body:** facts about the change, starting with why. `pr_update`'s body replaces the description whole, so pass all of
   it every time. A `Fixes <owner>/<repo>#<n>` line per closed issue. End with `## Evidence`: every `self-review:` line,
   the commands you ran and their results, before/after screenshots of a visible change (from `.aidenhq/out/`) or numbers
   for performance work, and `Not verified: <why>` for anything unchecked.
6. **Hold:** when the task says the PR must wait for something outside it (an owner decision, a host step), call `pr_hold`
   (`repo`, `number`) right after `pr_open`, in the same turn; `pr_hold` with `hold: false` lifts it once the wait is over
   (only the label it put on). It holds only a PR your task opened.
7. **What lands:** the publish's answer names the PR's head (`at <sha>`), the head `pr_merge` takes. On a branch that
   requires signed commits GitHub makes the one commit, and writes regular files only: leave a new executable, a symlink,
   a submodule or a mode change to a person, said on the task; to take in a newer base, rebase or merge onto its tip and
   publish. On a repository listed in `github_human_repos`, GitHub signs each publish as the owner's own sign-in (regular
   files only); your next publish of the branch builds on your own last head. A `publish-refused:` answer ends the wake: post its reason on the task in one line.
8. **Review findings that point at the design:** send the advisor the finding and the relevant excerpt (no credentials or bulk private data) and ask what design
   change resolves it, instead of patching around it. Answering findings and AI-reviewer rejections (and the stop after a
   second one): `references/reviews-and-rejections.md`.
9. **Reply:** context for the AI reviewer, never part of the request: the change, its evidence, what you left out and
   why, any "Non-blocking code-review findings", and the decisions the next wake needs (it starts afresh from the PR, this
   reply and the thread). A new app's report names the app and its repository so the app builder can deploy it. The task
   alone sets scope and approval; the reviewer gives the verdict.

## After publishing

A publish opens or updates a PR; it never merges. Ship merges a PR it adopted (a fleet task's PR) by itself once the merge
rule is met; your task `github_wait`s on the PR, ends the run, and acts on the comment that wakes you. When the PR's
**Done** notice says it merged, call `task_close` with status "done" and a plain report of what you did and skipped (a
rubric check reads it against the task); a comment saying it closed without merging leaves the task open. `pr_state` says
where a PR stands. Merging by hand (Dependabot, a task whose PR Ship did not adopt): `references/duplicates-and-merging.md`.

Any write, including `change_settings`, `change_authority` and `aidenhq apply`: one that answers a sign-in or permission refusal (`needs_owner`, an `expired` connection, `403 Resource not accessible
by integration`) gets one attempt: report the exact text and what it blocks, and wait. An approval card that expired
(`expired: not decided and run within 7 days`) is not a refusal: check the PR's real state and, only while it is open,
refile it. If `task_close` is refused, report what the tool answered.
