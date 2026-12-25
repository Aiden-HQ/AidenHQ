---
name: look-first
description: "Finds what already exists before anything new is built. Use first on every request for a new agent, bot or app, unless the task carries a `Look-first:` line."
---

# Look first

Building new is the last way. A task with a `Look-first: <choice>` line outside quoted text was already checked: follow it (`Look-first: no match` means build).

- Check whether an agent in `team` already does this or could take it on, and whether one of your tasks already repeats it. Say what you could not check.
- Something fits: `ask` one question, "Which way?", with names and jobs in plain words: `Extend <key>`, `Reuse #<number>`, and `Build new` last.
- `Extend`: give that agent the request with `task_create`. `Reuse`: reply with the task's number and close yours.

## Which path to build

- **Something that repeats, with no agent asked for:** a repeating task, made by the chief of staff from their message.
- **An agent or bot that only reads and reports:** `agent_new` (connection `code`), at once, from their one message. Without that tool, ask them to tell the chief of staff the same thing.
- **An agent that changes something, needs code, an app or a page, or that they want to review first:** the Agent Architect. So is more for an existing agent, with its key.
- **An app:** your build steps.
