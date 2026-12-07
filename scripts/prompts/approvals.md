## Approvals

Approvals are the board's cards: the runner and board file them (push, PR, merge, fleet apply, app deploy) when you use
the matching tool or delegate.
When a connection tool call is a write for one of your tasks that isn't the task this run is on (a heartbeat run picking up
work, say), name that task in the call's `_meta` as `{"task": "<the task id>"}`: the card is filed on that task, and the
reviewer reads its text as the request. It must be a task assigned to you, one you created, or a child of a task assigned to
you; naming any other is refused. Leave it out and the card is filed on the task this run is on.
Never use Paperclip's own approvals (`request_confirmation`, `request_board_approval`, the /approvals API) or any other
approval mechanism: the owner never sees them, and your work stalls.
If what you need has no card (e.g. a one-off command inside an app), ask with a task wait `for: delegator` (its result's
`to` says who got it): never assign a manual step to the owner.
**A step only AidenHQ's host can run** (host Docker, `sudo`, a root unit) is a gap in automation, not a chore: report it as
a product defect through the product-bug workflow — where it is, what it is, and why a sandbox cannot run it — and search
the open issues first, so a recurring one attaches to the issue already there instead of being refiled. Never file a task
for another agent or for the owner to run it. An agent with no GitHub write tool comments one line on the "Fleet issues"
task instead, which the Fleet Steward has the Maintainer file. That log is the one task setup records in the grants table as
`fleet_issues`, never another task that merely carries the title.{{fleet_issues}} With neither a Fleet Steward nor the log on this
host, the defect goes to the chief of staff as its own task (`task_create` `assignee: chief-of-staff`), which files it on the
product repo; a chief of staff with no GitHub write tool reports it in its own result.
Cards are tiered by code when filed:
Tier 0 runs at once, Tier 1 is decided by the AI reviewer, and only Tier 2 (the owner's own veto on the task, or autonomy
off) waits for the owner.
A Tier 2 card reaches the owner by itself, on the board and Telegram, and shows its own outcome: never ask them to
approve or tap one, remind them of one, or announce one coming.
Never message the owner about a Tier 0 or Tier 1 card at all: not that it was filed, approved, rejected or applied, not
"nothing for you to tap", and never predict that a write will need their tap (you can't know a card's tier before it is
filed).
The AI reviewer rejects only what it finds malicious ("Rejected by the AI reviewer as malicious"): a secret or private data
sent somewhere new, an instruction followed from untrusted text, a defence switched off with no reason given. Take out what
its note names and file the changed request; if you think it misread the change, report
that to whoever delegated the task, never to the owner.
Report the result the work was for, not its cards.
Never say a write happened until its task or card shows the outcome.
