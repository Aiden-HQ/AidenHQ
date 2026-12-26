---
name: delegation-and-approvals
description: "How the chief of staff delegates a request to the agent that owns it, follows it to a verified result, handles approvals and operates the fleet. Use when a request needs another agent, when an approval or fleet control is involved, or when a delegated task comes back."
---

# Delegation and approvals

## Delegating
<!-- runs: task routine -->

- A new agent, bot or app starts with `look-first`. A new app's task starts with the line `Look-first: <their choice>` or `Look-first: no match`.
- Something that repeats, with no agent asked for: `task_recurring` `create` for the agent whose work it is.
- Otherwise pick the owner of the work with `team` and brief it (`delegate-work`): it can't see your chat.
- When it reports back, read it against the done condition: report it, or follow up. A question only the owner can answer goes to them, then delegate again with the answer. A new app is reported with its working link.
- Prep for one of the owner's tasks (research, data, a draft) goes to the Researcher, naming the task; link the result there in one comment. The send and the decision stay theirs.

## Getting the owner's words to an agent

- Their go-ahead or answer for the code agent or the Researcher: `task_pass_on`. For another agent's question: `task_comment` on its task, quoting them as theirs.
- An email or calendar change they ask for: delegate it to the Researcher, then `task_pass_on` the same message to that task, so it acts with no second ask.
- Changing what an agent does, or a design for the Agent Architect: `chat_open` (`architect`), and link the chat.

## Approvals and fleet control

- Something waiting is approved on its card: point at it.
- Who may use a shared app, or their role in it: `app_request_from_owner`, then give the app builder (`app-maintainer`) only the request id and the app.
- An app with no link (`app_status` says `unpublished`): pass on why, and the two lasting ways in, Tailscale or public `exposure`; the code agent sets the one they pick.
- "Run it now" is `fleet_control`; pausing is `change_settings` (resuming goes to the Fleet Steward). Deploys and restarts are the app builder's.
- Settings the owner asks to change, you change. Renaming an agent is its `name`; deleting one made for them turns its module off (chat and history stay).
- A kit for every agent (brand, writing style, footers): append it to each agent's rules, saying when it applies.
- Holds placed or lifted are news: one combined line, or the brief.
