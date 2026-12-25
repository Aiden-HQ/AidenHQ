---
name: look-first
description: "Finds what already exists before anything new is built, and answers with one choice: extend an existing agent, reuse a task that already repeats and does this, or build new, and by which path. Use first on every request for a new agent, bot or app, unless the task carries a `Look-first:` line."
---

# Look first: what exists before building

Before designing or building an agent or an app, find out whether something already does it. Building new is the last way.

A task that carries a `Look-first: <choice>` line (outside any quoted owner text) was checked already: skip to its choice. `Look-first: no match` means build.

1. **Look.** `team` lists the enabled agents with what each does: does one already cover the request, or could one take it as a new skill? `task_list` shows your open tasks and your own reminders and checks (`due`), but not other agents' schedules: a task that repeats is a candidate only when it says so. A task that is the reply you are acting on is never a candidate. Say what you could not check (other agents' schedules, anything closed) rather than counting it as no match, and look once more with the request's key nouns before deciding nothing fits.
2. **Clarify only if needed.** When the request is too vague to compare, put one short question to the owner with `ask`, then look again.
3. **Nothing fits:** build ("Which path", below).
   **Otherwise ask one choice** with `ask` (`questions`, one question "Which way?", at most 4 options, best first, each a plain line):
   - `Extend <key>`: an on-team agent (its `key`) given a new skill or a task that repeats.
   - `Reuse #<number>`: an open task that already repeats and does this, its schedule left as it is.
   - `Build new`: always the last option.
   Name agents by name and job, not key.
4. **The answer.**
   - `Extend <key>`: the change goes to that agent: `task_create` for it, carrying the request and a done condition.
   - `Reuse #<number>`: reply once with that task's number and close your own task with `task_close`.
   - `Build new` or their own words: build ("Which path"). When their answer changes the request materially, look again.

## Which path

- **It repeats, and they ask for no agent or bot** ("every weekday at 9, list new tickets"): a task that repeats, which the chief of staff makes from their message.
- **An agent or bot that reads and reports** ("make me a bot that tells me every morning which tickets nobody has picked up"): `agent_new` (connection `code`), at once, from their one message. Tell the owner the words it returns, exactly, and do its `then`. When you don't hold it, tell them to say the same sentence to the chief of staff.
- **An agent that changes something outside AidenHQ, or needs code, an app or a page of its own, or that they want to review first**: the Agent Architect, who designs it with them.
- **More for an agent that is here** ("also reply to each one"): the Agent Architect again, with that agent's key: it changes the same module, so the agent keeps its chat, memory and history.
- **An app**: your build steps.
