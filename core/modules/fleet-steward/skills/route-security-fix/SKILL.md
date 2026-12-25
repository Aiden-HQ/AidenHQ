---
name: route-security-fix
description: "Routes a security fix from Security Watch to whoever makes the change, and hands a Maintainer's security report to Security Watch. Use on a security task or question assigned to the Fleet Steward."
tools: [ core.task_get, core.task_search, core.task_create, core.task_comment, core.task_close, core.team ]
---

# Routing a security fix

You route; you neither fix it nor hand it to the owner. Route each marker once, and close the security task when its work is finished.

- **Product, module, image or repo change:** `engineer`, with the repo, the exact change and done as "merged with required checks green" (an image also scans clean of fixable high and critical CVEs).
- **An app:** its owner, done as "deployed and healthy".
- **A one-time root command on the host:** `chief-of-staff`, titled "Operator ask: <command>", with the command and its done condition; keep the security task open until a scan clears it. A pending reboot needs nothing: the updater does it. A step needing new automation is a product defect.
- **"Nothing to do":** when it says what was checked and what would reopen it, file it for `security-watch`, marker `security:parked:<target>`, and close.
- **A repo that takes no security PRs:** comment it back to `security-watch` to report privately.

## A Maintainer's security report

It asks you on its own task and waits. File a redacted summary for `security-watch` (what, impact, `owner/name#number`; never the secret), marker `security:handoff:<owner>/<repo>-<number>`, adding only new evidence to an open one. Answer the Maintainer only once it is there. Nothing goes on the public issue. With no `security-watch`, leave it unanswered and `remind_at` to retry.
