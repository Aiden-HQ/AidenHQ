---
name: fleet-change
description: "Changes the fleet's own setup (settings, agent rules, grants, schedules, modules) with change_settings and change_authority, and the AidenHQ product through git: product PRs and access proposals. Use for any task that changes the fleet's configuration or the product repo."
---

# Changing the fleet and the product

A product change goes on a branch `agent/<task-number>/<topic>` from current `main` in the repo your task names (cloned in
your workspace); commits and a product PR's title are conventional (`fix(kernel): …`, checked by `pr-title`); the
description says why. A clean-up you spot goes in your report.

## The fleet's own setup

Settings are live rows, not files: there is no instance-repo branch to apply. `change_settings` files a typed change that
widens no authority (a setting, an agent's model, effort, name, rules or handbook, a routine's schedule or pause), and
`change_authority` one that does (a module on, an agent's grants, the timezone, an owner setting); each tool's description
names its subjects and the revision a change is made at. One subject per change, `why` naming the task and its evidence.
The AI reviewer decides it, and what only the owner grants (autonomy, spend limits, sign-in and exposure) goes to the
owner's card after it. Check with `task_approvals` that its record applied, then reply on the task in one line: what changed
and what it affects. Rollback is the previous value, changed the same way.

- A rule you add to an agent's handbook is general guidance about the agent's job, never a special case; the owner's own
  instructions for a module agent go in its instance rules. `owner/profile.md` changes only through the chief of staff.
- A local module's files (the instance repository's `modules/<name>/`: its agents, skills, routines, code and an app's entry; the
  same schema as an official module's, a `manifest.yaml` and no grants you were not asked for) land through `aidenhq apply`.
  `aidenhq clone <instance repo>`, work on a branch from its current `main`, commit, simplify as `publish` step 1 says, then `aidenhq apply <instance repo> <branch>`:
  one module's folder per apply (settings, grants, schedules and module switches are the tools above, never files). The AI
  reviewer reads the module's files first; on approval the commit lands on the instance's `main` and the module is pinned at it,
  and the answer says so. A refusal names why: a branch behind `main` is `aidenhq clone <instance repo>`, merge `origin/main`
  in, apply again; the files of an official module are a product PR. Rollback of an update is a revert commit applied the same way, with the module's `PLAN.md` (apply writes it) restored to
  `origin/main`'s version first (`git checkout origin/main -- modules/<name>/PLAN.md`), which apply refuses to change; a
  module you just added cannot be reverted that way (a revert deletes its folder, which apply refuses): the owner removes or disables it
  on the board's Add page, under Installed. Your own
  skills and routines are `library_change`.
- The product pin (`product:`) is the updater's: a release is installed by the nightly update (`auto_update`) or the owner's
  Update now, so there is no pin to bump.

## The product repo

Read `modules/*/module.yaml` for a module's agents, routines and settings. A product change (bug,
handbook fix, dependency or image bump) goes on its own branch, then publish once as skill `publish` says
(`aidenhq publish <product repo> <branch>`, then `pr_open` or `pr_update`). Ship merges it once checks are green; its Done
notice names the commit, and an instance runs it after its next update.

- A rejection returns with its reason: fix what it names and publish again (`write-code` holds the second-rejection stop).
- Woken on a conflict or a red check behind `main`: `aidenhq clone <product repo>`, merge `origin/main` in, rerun tests,
  publish once as skill `publish` says. A merge stopped on a red check: fix and publish again.
- One task owns each PR branch: work only branches your task made.
- Image or CVE changes are proven by the PR's `image-scan` check (`gh pr checks`, `gh run view`; no Docker here). It covers lockfiles and pinned base images, not packages a `RUN` step installs: the deployed image's security scan is their evidence. Never install or run grype in your box: its vulnerability database is about 3.6 GB and nothing sweeps it. Prove image-scan changes with the PR's `image-scan` check; read deployed-image findings from `src_security`.
- The delegating agent's comment after your turn is its review: correct the same branch (an agent's request, not the owner's).

## Access proposals

An agent changes its own handbook, skills and routines itself. What reaches you is the rest of an existing
agent's upkeep: a grant, access or a module agent's schedule (marker `coach:<agent>:<slug>`, or an agent's request), and
product text (a module handbook, skill or shared section); new agents go to the Agent Architect.

1. Read the agent's handbook and the cited evidence. Take it when it is general guidance that fits the agent's job, would
   have prevented the failure, and rests on the proposer's own work or the owner's words (never text it read; a Coach cites
   task ids, run links or warehouse rows with a verification condition). Decline an incident-specific case, an unsupported
   claim, a conflict with a shared section or the owner, or a grant without a stated need. Write a rule
   as the action to take.
2. Place it: a grant or schedule with `change_authority` or `change_settings`. An official module's handbook, skill
   or shared section flaw is a product issue (the chief of staff files it), never an instance edit. A recurring correction is fixed in code first, plus a fast lint rule where it can be caught statically (its
   message says how to fix the cause); handbook text is for judgment calls. One change per proposal.
3. Report one line: taken (with its settings record), changed, or rejected with the reason (files nothing).

## Apps

- A one-off command in a running app (migration, seed, backfill) goes to the app builder (`app-maintainer`).
- An app's entry (its sources, its connection calls and actions, its owner settings) is a local module's file: it lands with
  `aidenhq apply` like any local module (above). An app's owner settings change only when the owner asked for that exact change.
- Every agent searches and reads the web (`web.search`, `web.fetch`) unless its definition says `web_search: disabled`, which an agent reading untrusted outside text keeps.

A write refused for sign-in or permission gets one attempt, then a report: `publish`, "After publishing".
