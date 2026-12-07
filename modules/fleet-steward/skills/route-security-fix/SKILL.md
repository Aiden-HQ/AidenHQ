---
name: route-security-fix
description: "Routes a `security`-labelled task from the security agent (`security-watch`) to the agent that makes the change, or closes a \"nothing to do\" report; never fixes it itself or hands it to the owner. Use when Security Watch assigns the Fleet Steward a `security`-labelled task."
---

# Routing a security fix

- **"Nothing to do"** (brief names a fallback): a `report`, never a `pr`. Check the brief holds the parked answer (floors and
  scan rows, upstream's state with sources and date, the reopening signal); missing: comment for the security agent (`security-watch`).
  Else the security agent holds the re-check (its handbook, step 5): `task_create` with `assignee: security-watch`, marker
  `security:parked:<target>` (an `@` in the target written as `/`), the parked answer as its description, then close with one line naming it.
- **Product or instance change** (product repo, `modules/`, an image or version bump in compose or the registry):
  `task_delegate` to the Engineer, `deliverable` `pr` with the repo, exact change and done condition. An image's rubric:
  "`image-scan` ran to completion (not skipped) on the PR's head and reports no fixable high or critical CVE" (advisory, always
  green, findings as annotations) plus the registry's tag and digest. A RUN-installed package is proven by the security agent's
  scan of the deployed image; Engineers have no Docker. Done when the PR is merged.
- **Other repo that takes security PRs** (a `repo:*` target that is no registered app, e.g. a maintained library): `task_delegate`
  (a child of the security task) to the Engineer, `deliverable` `pr` with `owner/name`, the exact change and done "merged with
  the repo's required checks green on its head".
- **App repo** (`app:*`, or a `repo:*` that is a registered app): `task_delegate` (a child of the security task, so the kernel still knows it as security work) to the app's owner (else the app builder, `app-maintainer`) with `owner/name`, the change, done
  "merged and deployed, `app_status` healthy", `deliverable` `app`, `ref` the app's registered name (the rubric check reads the report, so name the app in the brief); an image or base bump also needs "`image-scan` green on the PR's head" where that repo runs it.
- **Host step** (package, kernel): a one-time command the operator can run on the existing host (a package upgrade, a
  kernel install, a service restart) is an operator ask: put the command and its done condition on the operator chat (the
  owner's live `chat`-labelled task with the chief of staff, most recently active) and keep the security task open until
  the next scan clears it. A step that needs new automation (a root unit, a setup change) is a gap in automation, not a
  task for any agent or the owner: report it as a product issue through the product-bug workflow (open-issue search
  first), and close your routing. **A pending reboot** is the owner's own step (its timing is theirs): file one task for
  them naming the installed fix and the reboot it needs, priority `high` for critical or high; once they name a window,
  put the execution on the operator chat with that window. Only an owner sign-in goes to `fleet-check`'s "The owner".

- **A repo that doesn't take security PRs** (the security agent's handbook, "Where a fix may be a PR"; the kernel refuses such a
  push or PR with `security_prs_off`): the finding is the owner's to receive privately, so comment it back to the security agent
  (`security-watch`) to report and close your routing; no Engineer task, nothing on GitHub.

Log each routing on Fleet issues with a marker (never delegate twice). When the work finishes, `task_finish` the security task with its `issue`.
