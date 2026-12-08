# Finishing a cancelled task's PR (a handoff)

A cancelled task's PR stays open for a successor (the code host never closes it or deletes its branch). Publish to the
branch it is already on. `aidenhq clone` brings the default branch only, so:
- A workspace clone that already has the branch (the same task resumed, or your job's start fetched it): check it out there.
- Otherwise take the PR's head (`pr_state`'s `head`) with `aidenhq ship checkout <PR link> <head>`, which puts it on
  `ship-pr-<n>` through the box's read token, and name the branch it is on again:

```sh
aidenhq ship checkout https://github.com/<org>/<repo>/pull/<n> <head sha>
git -C <clone> checkout -B agent/<old-task>/topic ship-pr-<n>
# ... your commits on top, then skill `publish`'s self-review ...
aidenhq publish <org/repo> agent/<old-task>/topic
```

Then `pr_update` the open PR's title and body (its whole description).

A branch outside your own `agent/<your-task>/…` is normally refused. On the product repo and outside the agents org, the
planner grants exactly that branch as a **handoff** once the PR's recorded task is no longer
open (`handoff-pr`/`handoff-push`); the push records your task as the PR's. It never relaxes the default-branch
rule, and it refuses when that PR's task is live again: then make your own branch.
