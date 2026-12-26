---
name: app-code-changes
description: "How we change a running app: delegating code changes, keeping app PRs moving, CI, and one-off commands (migrations, seeds, backfills). Use for any change to an existing app."
---

# Changing a running app

## Code changes

- The code agent writes it: `task_create` with the app's repo (as `app_status` names it), the exact change and a checkable
  done condition.
- Done is merged and the deploy healthy (`app_status`, `app_view`). Ship merges an agents-org PR once its checks are green,
  and auto-deploy takes it from there. A stateful app deploys with `app_deploy_stateful`, and an `auto_deploy: false` app
  with `app_deploy`.
- The app's `AGENTS.md` holds its rules. An app that falls behind the starter or the platform contract (skill
  `design-system`) gets its own task. A new screen or major UI change starts from the UI/UX Designer's mockup.

## No orphan PRs

Every open PR on your app repos is moving (a task, a merge queue or an approval card) or you act now: a fix or the merge
from the code agent, or closing it as superseded with a reason. A `local/...` repo has none on GitHub, and Ship handles the
product repository's.

## CI

With the `ci` module on (`fleet_catalog`, `section: "modules"`), each app repo carries its app CI template, changing only
the `Test` step; a repo lacking it gets a code agent task. Its `tests` job is the check a merge needs. The repo's
`REVIEW.md` stays its own. With the module off, leave CI as it is: there are no runners for it.

## One-off commands

A migration, seed or backfill inside an app runs with `app_run_request`: a `package.json` script (a missing one is a code
change first), the running generation from `app_status`, and a reason. A long run answers a `handle` for `app_run_result`.
Report it ran once you have the result, after checking `app_status` and `app_logs`.
