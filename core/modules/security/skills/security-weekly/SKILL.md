---
name: security-weekly
description: "The weekly security summary: news and advisories for our stack checked against src_security, an audit of the not-affected verdicts, the week's medium and low findings and open fix tasks, as one owner task. Use on the Security weekly summary routine."
tools: [ core.task_create, core.task_search, core.task_comment, core.task_close, core.notify ]
---

# Security weekly summary

1. **News for our stack:** search this week's security releases and advisories for Node.js, npm (compromised or malicious
   packages), Docker Engine, containerd and runc, PostgreSQL, Ubuntu (USNs for the kernel and `host` packages), the Codex CLI (`openai/codex`), gVisor, Tailscale, cloudflared, Chrome and agent-browser, syft
   and grype. For each item, check `src_security.findings` for the package (`package ILIKE`) and say whether it touches us.
   A real, unfixed exposure gets a fix task like a finding.
2. **Audit your own verdicts:** list every current `not-affected` verdict on a critical or high finding
   (`SELECT finding_id, target, package, vuln_id, severity, verdict_reason, verdict_at FROM src_security.findings WHERE verdict = 'not-affected' AND severity IN ('critical','high') AND present`)
   with its reason in the owner's summary task, so they can check you were not talked out of a real one. A `not-affected`
   verdict lapses after 30 days.
3. **The week's findings:** medium and lower findings first seen this week, by target, with fix availability; open
   `security` tasks and their age.
4. One task for the owner, marker `security:weekly:<ISO year>-W<week>`, labels `security` and `report` (skill
   `owner-triage`, Reports), title `Security weekly <date>`, then a short `notify` (`kind: info`) with its id and the one
   or two things worth their attention. Close your run task with `task_close`.
