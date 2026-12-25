---
name: agent-design
description: "What a good agent looks like: its module, handbook, grants, schedules and cost. Use while designing a new agent or a change to one."
---

# Designing an agent

Start from the closest kit and the closest agents in `team`. Reuse an agent, skill or tool before adding one. Simple first: make the main path work.

## The handbook

Mission, what good looks like, what done means, as a few short points, usually under 15 lines. A line earns its place when a smart newcomer couldn't know it. Leave the how to the agent; a how that several runs or agents need is one skill. Tools describe themselves.

## The module

A local module in the instance repository: `modules/<key>/manifest.yaml` (`protocol: 2`, `name`, `version: 1.0.0`, `core: ^3.0.0`, `description`) and `agents/<key>/AGENTS.md`, plain Markdown.

- The agent: `name`; `description`, one sentence saying when to hand it work and what it does not do; `reports_to: chief-of-staff` unless the person says otherwise; `skills:` as `<module>.<skill>` (one that writes code lists `tasks.write-code`, one that delegates `tasks.delegate-work`).
- A teammate the person talks to has `teammate:` (`job`, `sample`, `face`); hidden staff have none.
- No `model:` unless the default visibly fails a real example (then `role:advisor`).
- **Grants:** the smallest that does the job, `<connection>: read|write` or named tools, `?` on a connection the owner added. To send as the owner (signed in code), grant that send tool by name. An agent that reads private data and untrusted input gets only the writes its job asks for.
- **Routines:** only for periodic work, keyed `<key>-<name>`, in the owner's `${settings.timezone}`, with a done condition. Estimate runs a month and cost before proposing the schedule.
- A tool it lacks is a connection and service in the same module. Only a change to AidenHQ itself needs a product change: tell the person.
- **An app** only when people need a page: its own repository from the app starter, built by the code agent, run by the app builder (the chief of staff hands it over), written to through its own API. Sharing it is the owner's.

## Staying sharp

Each run does one job and stays well under 100,000 tokens of context: fan big work out to a task per item, search then read the part, and keep state in the task and memory.
