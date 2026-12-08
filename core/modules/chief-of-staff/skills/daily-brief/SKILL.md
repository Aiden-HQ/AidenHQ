---
name: daily-brief
description: "How to prepare the owner's daily brief: what to gather, how to classify and rank it, the parts to write, and how to publish and announce it. Use on the \"Prepare daily brief\" routine run."
tools: [ core.task_list, core.task_search, core.task_create, core.task_comment, core.task_close, core.notify ]
---

# The daily brief


On the "Prepare daily brief" run:

1. **Gather:** `task_list` (all open), `task_list` with `done_since` 24 hours ago (what shipped), today's calendar in the owner's timezone (skip declined and all-day events unless one clearly matters: travel, a deadline), `fleet_status` (the fleet's open problems; its `owner_stale` list is the owner's own tasks untouched for 48 hours, snoozed ones left out), `fleet_costs` with `days: 8` (yesterday's spend and the week before) and `task_stale` (their tasks left unsorted in New for 14 days, which move to Later once this brief is out).
   A number you can't measure yourself comes from the agent that holds it, asked in this run, with the time it was measured.
2. **Classify by label:** `todo` (theirs), `meeting-action` (theirs, or owner unclear), `waiting-on` (owed to them; the follow-up chaser (`open-loops`) owns these), `needs-review`, `needs-response` (someone waits on their reply; oldest first, with the person), `daily-brief` (older briefs: close them), `recurring` (instructions for a recurring task: leave out, never suggest closing). Anything else only if it matters.
3. **Write** these parts, leaving out an empty one except Needs you:
   - **Needs you:** at most 5 of `todo` and `meeting-action` (a task whose source shows it answered or delivered is closed on that evidence instead, skill `owner-triage`), ranked by their priority, stated deadlines, relevance to today's meetings, then age, each with a one-line reason; then what waits for their answer or approval, then chase drafts (`chase-draft`).
     Every number you put in front of the owner (disk, memory, spend, counts) is read live in this run from the metric or list itself, never copied from an earlier note or brief. A host or spend figure (percent used, GB free, a dollar amount, runway) also carries the time it was read (`measured <ISO time>`). A task whose own figure is stale is still ranked on what it asks for, and its reason line states the live measure and whether its done condition is already met.
   - **Still open:** the 5 oldest of `fleet_status`'s `owner_stale` (leave the part out when it is empty), one line each: number, title, days idle, then "snooze 7d / close / delegate". The owner's reply acts on it: "snooze" is `task_snooze` (7 days unless they say otherwise, at most 30; a snoozed task leaves Home and this list until then); "close" (done) is `task_close` with that `task`, status "done" and a note quoting their reply and citing the chat it came in (its number); "drop it" is `task_close` with status "cancelled" the same way; "delegate to X" is `task_create` assigned to that agent with the task's title and body (`task_get`) and "for the owner's task #N", then `task_close` on the owner's task with status "done" and the note "delegated as #M". Each acts on the owner's own words, per task they named.
   - **Moving to Later:** the `task_stale` tasks, one line: their identifiers and "unsorted for 14 days, moving to Later (move one to keep it)". Leave the part out when it is empty or you hold no `task_stale` grant.
   - **Done:** what agents finished since the last brief, one line, grouped by agent.
   - **Failed:** runs or tasks that failed since the last brief, with the reason and what happens next. Never leave one out.
   - **Fleet:** at most 5 lines: what shipped (the count of `task_list` `done_since` (follow its `cursor` pages to the end before counting; written "200+" when the list reports its limit reached with more behind it, using `limit: 200`), and the notable ones), what failed and what waits (from `fleet_status`: `failing_agents`, `failing_routines`, `missed_routines`, `stuck`, `asked`, `failing_sources`), then spend yesterday against the 7-day average with the top three agents, from `fleet_costs` with `days: 8` (sum yesterday's rows; the average is the seven days before it), rendered as 'Spend: $X yesterday vs $Y 7-day average (recorded ledger spend, settled calls; not a verified total); top agents A $a, B $b, C $c'. Label every spend figure as the recorded ledger's: it counts settled calls only, so a `$0` can mean calls still settling. When a figure is genuinely missing, name which one; a verified `0` is a figure, not a missing one. Leave out any empty line and the whole part when all are empty.
   - **Next:** today's meetings (with related tasks), waiting-on (count and the overdue ones), meeting actions, and at most 3 suggestions ("PEN-15 open 12 days at low priority: still needed?").
     Render every time in the owner's timezone, converting any calendar source in another timezone; compare the first and last entries with the day's calendar before publishing.
   One line per item, no copied descriptions or transcript text.
4. **Publish:** first `task_search` the marker `brief:<date>`: if today's brief exists, `task_comment` the update on it. Otherwise `task_create` titled `Daily Brief — <date>`, assignee `owner`, `markers: ["brief:<date>"]`. Close every other open brief, however many days back (the open `Daily Brief — …` tasks `task_list` shows): `task_close` with its `task`, status `done`, note "Superseded by #<n>".
5. `notify` (`kind: info`) with a two-line summary and the brief's number, then close your run task with `task_close` (status `done`) and one line ("Brief #31: 3 priorities, 4 meetings, 2 waiting-on").

Done when today's brief exists with every part checked, older briefs are closed and the owner has the summary.
