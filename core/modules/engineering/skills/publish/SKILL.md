---
name: publish
description: "Gets a branch reviewed, published and merged. Use before every `aidenhq publish`, and for a PR's hold, merge or handoff."
---

# Publishing

1. **Simplify** before a branch's first publish or apply: send the advisor your plan and the diff (excerpts, no credentials or private data) and ask what to delete, merge or reuse.
2. **Self-review** the committed head from the clone, with the branch checked out: `node /opt/aidenhq/code-review/self-review.ts <base-branch> <branch>`.
   - Exit 0: publish. Exit 1: fix the real findings and run it again. Exit 2: incomplete; do the setup step it names, else publish and say why.
   - `publish` takes only a head self-review recorded. When it says the branch had its reviews, publish and list what is still open, with your judgment.
   - A finding that the change could act on the wrong record or person: `pr_hold` its open PR (or ask whoever opened it to), confirm the intent with who asked, and lift the hold once the corrected head has passed.
3. A review finding that points at the design goes to the advisor before you patch around it.
4. **Publish:** `aidenhq publish <org/repo> <branch>`, then `pr_open`, or `pr_update` when the change already has a PR (`change_open` for a `local/…` repository).

## The PR

- A Conventional Commit title. The body starts with why, has `Fixes <owner>/<repo>#<n>` for each issue closed, and ends with `## Evidence`: the `self-review:` lines, commands and results, screenshots or numbers, and `Not verified: <why>`.
- `pr_update` replaces the whole body.
- Review findings: fix the real ones together in one commit, then answer each with `code_review_resolve`. An unlikely one is `by design`, with why it can't happen or fails loudly: simplicity wins over added code.
- It must wait on something outside it: `pr_hold` right after opening, and lift it when the wait ends.

## Merging

- Ship merges the PRs it adopts. Merge with `pr_merge` (or `change_merge`) only a Dependabot PR, one a notice asks you to, or one Ship did not adopt. `wait:` and a merge queue mean: come back with `remind_at` and confirm with `pr_state`.
- A PR waiting only on a person's review of a supply-chain exception already shows on the owner's board: leave its head as it is.
- Your final reply is all the next wake knows beyond the PR: what changed, what you left out and why. A new app's reply names the app and repository for the app builder. Once merged, `task_close`.

## Other cases

- A cancelled task's open PR is yours to finish: `aidenhq ship checkout <PR link> <head>`, `git checkout -B <its branch> ship-pr-<n>`, and publish to that branch.
- Close a duplicate PR only after a live read shows the one you keep is open and holds all its commits.
- The AI reviewer rejecting the same change twice with nothing left to fix: stop and ask what it must do.
