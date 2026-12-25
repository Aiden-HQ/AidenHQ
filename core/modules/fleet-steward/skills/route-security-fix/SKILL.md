---
name: route-security-fix
description: "Gets a host command Security Watch needs run to the owner, and hands a Maintainer's security report to Security Watch. Use on a security task or question assigned to the Fleet Steward."
tools: [ core.task_get, core.task_search, core.task_create, core.task_comment, core.task_close, core.team ]
---

# Security work that passes through you

Security Watch owns its fixes. Two things come to you.

## A command to run once on the host

File it for `chief-of-staff`, titled "Operator ask: <command>", with the command and its done condition. A pending reboot needs nothing: the updater does it. A step needing new automation is a product defect.

## A Maintainer's security report

It asks you on its own task and waits. File a redacted summary for `security-watch` (what, impact, `owner/name#number`; never the secret), marker `security:handoff:<owner>/<repo>-<number>`, adding only new evidence to an open one. Answer the Maintainer only once it is there. Nothing goes on the public issue. With no `security-watch`, leave it unanswered and `remind_at` to retry.
