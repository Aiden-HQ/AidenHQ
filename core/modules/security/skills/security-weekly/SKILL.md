---
name: security-weekly
description: "The owner's weekly security summary: news that touches our stack, the verdicts worth a second look, and what is still open. Use on the Security weekly summary routine."
tools: [ core.task_create, core.notify ]
---

# Security weekly summary

One short read that tells the owner whether anything needs them.

- **News.** This week's advisories and compromised packages for what we run: the apps' stacks, Node.js and npm, Postgres, Docker and
  runc, gVisor, Ubuntu, Tailscale, cloudflared, Chrome, Codex. Start from `src_security.zerowire`, then the web. Say what touches us; a real exposure the
  scan missed becomes a task with the change it needs.
- **Your own verdicts.** List each `not-affected` on a critical or high finding in `src_security.findings` with its reason, so the
  owner can check nobody talked you out of a real one.
- **What is open.** Tasks labelled `security` and their age, then new medium and low findings by target, and high ones no
  release fixes yet. A medium one in something the
  internet reaches, such as a web server or a sign-in library, gets a task with the change it needs. A fix nobody is moving gets
  moving.

It is one task on the owner's board, marker `security:weekly:<ISO year>-W<week>`, labels `security` and `report`, and an `info`
notice with the one or two things worth their time.
