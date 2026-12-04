---
name: daily-brief
description: "How to prepare the owner's daily brief: what to gather, how to classify and rank it, the parts to write, and how to publish and announce it. Use on the \"Prepare daily brief\" routine run."
tools: [ paperclip_tasks.task_list, paperclip_tasks.task_create, paperclip_tasks.task_update, paperclip_tasks.task_finish, paperclip_tasks.fleet_status, owner_channel.notify ]
---

# The daily brief


On the "Prepare daily brief" run:

1. **Gather:** `task_list` (all open), `task_list` with `state: "done"` and `updated_since` 24 hours ago, today's calendar in the owner's timezone (skip declined and all-day events unless one clearly matters: travel, a deadline), `fleet_status` (its `summary` is the fleet's last 24 hours: shipped, failed, waiting, spend) `fleet_stale_followups` (the owner's own todos untouched for 3 days or more, ranked, snoozes already left out) and `task_stale` (their tasks left unsorted in New for 14 days, which move to Later once this brief is out).
   A number you can't measure yourself comes from the agent that holds it, asked in this run, with the time it was measured.
2. **Classify by label:** `todo` (theirs), `meeting-action` (theirs, or owner unclear), `waiting-on` (owed to them; the follow-up chaser (`open-loops`) owns these), `needs-review`, `needs-response` (someone waits on their reply; oldest first, with the person), `daily-brief` (older briefs: close them), `recurring` (instructions for a recurring task: leave out, never suggest closing). Anything else only if it matters.
3. **Write** these parts, leaving out an empty one except Needs you:
   - **Needs you:** at most 5 of `todo` and `meeting-action` (a task whose source shows it answered or delivered is closed on that evidence instead, skill `owner-triage`), ranked by their priority, stated deadlines, relevance to today's meetings, then age, each with a one-line reason; then what waits for their answer or approval, then chase drafts (`chase-draft`).
     Every number you put in front of the owner (disk, memory, spend, counts) is read live in this run from the metric or list itself, never copied from an earlier note or brief. A host or spend figure (percent used, GB free, a dollar amount, runway) also carries the time it was read (`measured <ISO time>`). A task whose own figure is stale is still ranked on what it asks for, and its reason line states the live measure and whether its done condition is already met.
   - **Still open:** the top 5 of `fleet_stale_followups` (leave the part out when it is empty), one line each: identifier, title, days idle, then "snooze 7d / close / delegate". The owner's reply acts on it: "snooze" is `fleet_followup_snooze` (7 days unless they say otherwise, at most 30); "close" (done) is `task_finish` with `issue` and a comment quoting their reply and citing the chat it came in (its identifier); "drop it" is `task_cancel` the same way; "delegate to X" is `task_delegate`. Each acts on the owner's own words, per task they named.
   - **Moving to Later:** the `task_stale` tasks, one line: their identifiers and "unsorted for 14 days, moving to Later (move one to keep it)". Leave the part out when it is empty or you hold no `task_stale` grant.
   - **Done:** what agents finished since the last brief, one line, grouped by agent.
   - **Failed:** runs or tasks that failed since the last brief, with the reason and what happens next. Never leave one out.
   - **Fleet:** at most 5 lines: what shipped (count, the notable ones), what failed and what waits on the owner (cards, blocked tasks) from `fleet_status` `summary`, then spend yesterday against the 7-day average (the top agent, from `sum by (agent) (aidenhq_gateway_spend_usd_today{kind="agent"})`, if it stands out), read live with `query_prometheus` on the `prometheus` datasource, never from `summary.spend` (its board usage rollup understates): one instant query per day, at the last second before the owner's midnight that ends it (owner timezone, as a UTC instant; scrapes are 30 s apart, so that second carries the day's last scrape), of `sum by (kind) (aidenhq_gateway_spend_usd_today)` (each value is that owner day's last sampled total; `check` plus `ci-code-review` is CI/check, `agent` is agent work), cross-checked with `aidenhq_gateway_install_spend_usd{period="day"}` at the same instants. Leave out any empty line and the whole part when all are empty. Without a `prometheus` grant, say spend is unavailable rather than zero. Each item with its `link`.
   - **Next:** today's meetings (with related tasks), waiting-on (count and the overdue ones), meeting actions, and at most 3 suggestions ("PEN-15 open 12 days at low priority: still needed?").
     Render every time in the owner's timezone, converting any calendar source in another timezone; compare the first and last entries with the day's calendar before publishing.
   One line per item, no copied descriptions or transcript text.
4. **Publish:** `task_create` titled `Daily Brief — <date>`, marker `brief:<date>`, label `daily-brief`, priority `high`; if `deduplicated: true`, `task_update` it. Close every other open `daily-brief` task ("Superseded by <identifier>").
5. `notify` (`kind: done`, no `task`, so their reply lands in today's chat) with a two-line summary and the brief's identifier, then `task_finish` your run task with one line ("Brief PEN-31: 3 priorities, 4 meetings, 2 waiting-on").

Done when today's brief exists with every part checked, older briefs are closed and the owner has the summary.
