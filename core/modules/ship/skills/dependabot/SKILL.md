---
name: dependabot
description: "Handles Dependabot PRs on the repos whose Ship entry has Dependabot on, one task per PR (marker `dependabot:<repo>/<number>`) or a sweep of stragglers (`dependabot:<date>`). Use when a task's marker starts with `dependabot:` or its title starts with `Ship: take the Dependabot bump`."
---

# Dependabot PRs

A task per PR arrives once its checks finish (its link is in the description; the repo is in your workspace). A sweep lists
them with `github_search_issues` (`is:pr is:open author:app/dependabot`, per repo). Read a PR and its `check_runs` with
`github_issue_read` and a job's failing step with `github_job_log` (`full: true` pages the whole log). Per PR:

1. **Major jump** (or a group including one): a planned migration; never merge the group's PR (step 5 is for PRs without
   one). Take each other bump through steps 2-4 on its own terms: a bump that cannot go yet (undated, or too young) is posted
   on the task now as "undated" or "too young, not taken". Publish the eligible ones together on your own branch
   (`agent/<your task>/deps-<slug>`, `aidenhq publish`; a security fix takes its exception entry); its Done notice wakes you when it merges
   (in a repo without agent-PR merge notices, merge it with `pr_merge` once its checks pass).
   Close a major-jump group PR only after the replacement PR carrying its eligible bumps has merged: closing the group PR ends the task, and a replacement still open at that point is closed without merging, so the bumps never land.
   With nothing eligible there is no replacement to wait for, so that rule does not hold the PR: close now. Then `pr_close`
   (`repo`, `number`), confirm it reads closed (`pr_state`) before `task_close`, and say "major jump: a planned migration, not a routine bump".
2. **Version can't be dated** (no publish date: the age check fails with a lookup error or, even with every check green, logs "could not be dated"; a known date under the minimum age is step 3; read the supply-chain check's log with `github_job_log` before any merge): fix the dating source, pin or exception entry on your own branch as in 4, or list it with the reason; never merge it.
3. **Too young** (fails the age check, even as the only red check). A security fix goes to its exception entry as in 4; any
   other: `remind_at` the earlier of eligibility (the release date plus the minimum age) and 7 days ahead. On waking, if it is still young wait again; once eligible, publish the same
   versions on your own branch as in 4 (a fresh head runs the age check anew) and Dependabot closes its PR.
4. **Other red checks** (an age failure is step 2 or 3): read the failed job's `github_job_log`; make the same version changes plus the smallest fix on
   `agent/<your task>/deps-<slug>` and `aidenhq publish <repo> <branch>`; Dependabot closes its PR once `main` has those versions. A red
   supply-chain check on a security update needs its `.github/supply-chain-exceptions.yaml` entry first (own PR; one naming the
   advisory merges once a code review covered it). Real migration work: list it with the reason.
5. **Green, pins only** (lockfiles, Dockerfile `FROM`, compose image pins, action SHAs; every check green, supply-chain
   included): `pr_merge` (`repo`, `number`, `head`: its full head sha), saying in your reply that you read the diff and it is pins only (the
   AI reviewer reads the reply and judges that). Anything more (your commit on its branch, a `run:` line, a new dependency) is the owner's.
6. **Checks running** (sweep): leave it; its own task comes when they finish.

Reply one line per PR (number, what you did, the card or your PR); no open PRs is one line.
