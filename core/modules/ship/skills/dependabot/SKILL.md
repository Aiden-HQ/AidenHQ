---
name: dependabot
description: "Takes Dependabot PRs to merged or a clear reason why not. Use when a task's marker starts with `dependabot:` or its title starts with `Ship: take the Dependabot bump`."
---

# Dependabot PRs

One task per PR (marker `dependabot:<repo>/<number>`) once its checks finish, or a sweep of stragglers
(`dependabot:<date>`, found with `author:app/dependabot`). We want safe bumps landed and every other one explained. In a
sweep, a PR with checks still running gets its own task later.

- **Green, pins only, no major jump** (lockfiles, image and action pins; every check green): `pr_merge` with the full head sha, saying in
  your reply that you read the diff and it is pins only (the AI reviewer judges that). Anything more is the owner's.
- **Red:** make the same bumps plus the smallest fix on `agent/<your task>/deps-<slug>` and `aidenhq publish`; Dependabot
  closes its PR once `main` has them. Real migration work: list it with why.
- **Age rule:** read the supply-chain check's log before merging. Too young waits (`remind_at` eligibility, at most 7 days
  out), then republish on your own branch so the check runs afresh. A version that "could not be dated", even on a green
  check, needs its date source, pin or exception fixed first. A security fix goes in
  `.github/supply-chain-exceptions.yaml`, in its own PR first where the repo's checker reads it from the base.
- **Major jump** (or a group with one): a planned migration. Publish the group's eligible other bumps together on your own
  branch, and `pr_close` the group PR only after that merges (closing it ends the task). Note what was left as "undated",
  "too young" or a major jump.

Reply one line per PR: number, what you did, your PR or the card.
