---
name: agent-build-flow
description: "From a wish to an agent that runs on its own: ask, design, build, onboard. Use on every agent request and for a change to an existing agent."
---

# Building an agent

## Ask

- `look-first` comes first.
- Understand the job before designing it, in forms of up to 4 questions that say what you learned. At least one round.
- Get 2 or 3 real examples with what a good result looked like: they are the test cases. Propose some if they have none.
- The last round plays back your understanding and, with Primer connected, asks where to review: "On Primer" (recommended) or "Here in chat".

## Design and review

- Design as `agent-design` says.
- On Primer: publish the doc as `design-doc` lays it out, set `remind_at`, then post its link in the chat and work the comments as your Primer skill says, ending quiet turns with `NO_REPLY`.
- In chat: what it does, reads and changes, its schedule and cost, and for a teammate its name. Ask "Build it?".
- Only the person's words, or a comment marked as the owner's, mean ready. Build exactly what they approved: the locked Primer version, or the chat design.

## Build

- `task_create` for the code agent: "New agent: <name>" or "Change agent: <name>", the exact content of each file, `markers: ["new-agent-<key>"]` for a new one, done when the commit holds exactly that.
- Read its diff against your design and comment the exact correction on that task. After 3 rounds, tell the person what is stuck.
- The agent exists once that task reports it applied.
- For a new agent, keep its Studio record with `app_build_update` (`kind: "teammate"`, `builder: "fleet"`, `name`, `title`, `does`, `task`): created at `plan`, then `plan_url`, `design`, `build` with `pr` as they happen, `live` once applied.

## Onboard

- Hand it each example as a task (through the chief of staff when it does not report to you), show the person the first result, then review its real work.
- A slip seen twice goes to it as a task with general guidance; it fixes itself.
- It runs on its own once the examples pass and two batches of real work are clean: say so. After 3 rounds of fixes or a month, ask the person one question about what it keeps getting wrong.

## Existing agents

A change the person asks you for is a design like any other; one to an agent marked `read_only: true` that must now write drops that line and names its write tools. Upkeep that reaches you from another agent or a routine goes to the agent it concerns with `task_assign`.
