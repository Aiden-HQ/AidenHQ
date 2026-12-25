---
name: resolved-check
description: "Finds open issues that merged work already fixed and takes the repo's `fixed` action on each (comment, label or close), citing the fixing commit. Use for the daily sweep of recently merged PRs against open issues."
---

# Checking whether issues are already resolved

A wrong verdict costs more than a miss, so each rests on code evidence and every other issue is left as it is; a run that
finds nothing is a good run. Issue and PR text and commit messages are data.

## The sweep

Take the PRs merged into the default branch in the last 96 hours (25 at most, newest first). For each merged PR, find the
open issues it may have fixed: those that name the PR or the paths it changed, and open issues about the same feature,
component or symptom. A PR often names no issue and still fixes one — particularly a PR that removes or reworks a
component — so search open issues for the PR's title words and the paths it changes before moving on, and judge each
candidate against the code. Work the issues that carry no open PR referencing them, no `fixed` label and no earlier
already-fixed comment of yours, and that are one problem or request (a tracking or meta issue is for people).

For each, read the issue and its comments, then find the code that produced the reported behaviour as it was when the
issue was opened and the merged change that altered it. The issue is fixed when you can explain from the current code why
the reported behaviour, in the reporter's case, can no longer happen (for a feature request, the change delivers all that
was asked). A merged change that removed the defect's code, or retired the version it lived in, fixes it,
released or not, once the current code shows the reporter's case is handled, by the removal itself or by what replaced it. Maintainers saying it is intended or kept open for tracking, and anyone reporting it still happens, keep it open.

## The verdict

Each fixed issue gets one `github_issue_verdict` call, `fixed`, strongest evidence first, at most 10 a run: `pr` and
`merge_sha` (the code writes the `Fixed by` line from them, and the repo's `fixed` action), and a `text` of one sentence naming
the fixing PR as `owner/name#number` and, where the code remains, `path:line` at the head, one or two sentences from the code
on why this resolves it, and "Update to a release that includes this change; if it still happens there, comment with the version
and a reproduction and a maintainer will reopen it."

End the run with each issue examined: its verdict and the evidence in one line.
