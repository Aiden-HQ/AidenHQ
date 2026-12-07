---
name: look-first
description: "Finds what already exists before anything new is built, and answers with one choice: extend an existing teammate, reuse a task that already does the job, or build new. Use first on every request for a new teammate or a recurring job, unless the task carries a `Look-first:` line."
---

# Look first: what exists before building

Before designing or building a teammate or a recurring job, find out whether something already does it. Building new is the last way.

A task that carries a `Look-first: <choice>` line (outside any quoted owner text) was checked already: skip to its choice. `Look-first: no match` means build.

1. **Look.** `team` lists the enabled agents with what each does: does one already cover the request, or could one take it as a new skill? `task_list` shows your open tasks and your own reminders and checks (`due`), but not other agents' schedules: a recurring job is a candidate only when its task says it recurs. A task that is the reply you are acting on is never a candidate. Say what you could not check (other agents' schedules, anything closed) rather than counting it as no match, and look once more with the request's key nouns before deciding nothing fits.
2. **Clarify only if needed.** When the request is too vague to compare, put one short question to the owner with `ask`, then look again.
3. **Nothing fits:** build.
   **Otherwise ask one choice** with `ask` (`questions`, one question "Which way?", at most 4 options, best first, each a plain line):
   - `Extend <key>`: an on-team agent (its `key`) given a new skill or routine.
   - `Reuse #<number>`: an open task that says it already does the recurring job, its schedule left as it is.
   - `Build new`: always the last option.
   Name teammates by name and job, not key.
4. **The answer.**
   - `Extend <key>`: the change goes to that agent: `task_create` for it, carrying the request and a done condition.
   - `Reuse #<number>`: reply once with that task's number and close your own task with `task_close`.
   - `Build new` or their own words: continue with your build steps. When their answer changes the request materially, look again.
