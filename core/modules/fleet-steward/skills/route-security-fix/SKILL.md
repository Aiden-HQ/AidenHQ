---
name: route-security-fix
description: "Routes a security fix task from the security agent (`security-watch`) to the agent that makes the change, closes a \"nothing to do\" report, and hands a Maintainer's security report to Security Watch; never fixes it itself or hands it to the owner. Use on a security task assigned to the Fleet Steward."
tools: [ core.task_get, core.task_search, core.task_create, core.task_comment, core.task_close, core.team ]
---

# Routing a security fix

A Maintainer's security report (a question on its task about a report) is a handoff: `references/security-handoff.md`
in skill `fleet-check`.

- **"Nothing to do"** (the brief names a fallback): check the brief holds the parked answer (floors and scan rows, upstream's
  state with sources and date, the reopening signal); missing: comment for `security-watch`. Else `task_create` for
  `security-watch`, marker `security:parked:<target>`, the parked answer as its body, then close with one line naming it.
- **Product or module change** (the product repo, a module, an image or version bump): `task_create` for `engineer` with the
  repo, the exact change and done "merged with the repo's required checks green on its head". An image's done adds the
  image scan clean of fixable high or critical CVEs on the PR's head.
- **Another repo that takes security PRs**: the same, naming `owner/name`.
- **App repo**: the app's owner (else the app builder) with the change, done "merged and deployed, app healthy".
- **Host step** (a package, the kernel, a service restart): a one-time host-root command on the owner's host is an operator
  ask: `task_create` for `chief-of-staff`, titled "Operator ask: <the command>", with the exact command and its done
  condition in the body. The chief of staff posts the filed ask to its chat (the operator channel) with `chat_post`, which
  puts the task's title and body on the chat thread and relays a reply notice to a connected channel; keep the security
  task open until the next scan clears it. A step that needs new automation (a root unit, a setup change) is a gap in
  automation, not a task for any agent or the owner: a product bug through `fleet-check`'s reference. A pending reboot is
  the host's own: the updater reboots it when idle, in the quiet window, and records a `host.reboot` event, so file nothing
  for it and ask the owner nothing.
- **A repo that doesn't take security PRs**: the finding is the owner's to receive privately: comment it back to
  `security-watch` to report, and close your routing.

Log each routing on Fleet issues with its marker (never route twice). When the work finishes, `task_close` the security task.
