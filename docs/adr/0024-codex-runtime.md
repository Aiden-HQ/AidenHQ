# ADR 0024: Every agent runs as Codex in its computer

Status: accepted (2026-12-08)

## Context

The owned loop (ADR 0004, 0016) lost to legacy on the replay eval, and every traced loss came from leaving Codex: the
shell, the session carried across a task's runs, and rules the harness gave for free. Legacy's 17 s wake was 12 s of
queue, which the new kernel removed. Owner, 2026-12-08: "Codex for all agents now." Legacy's Codex job is the reference.

## Decision

- **One runtime.** Every attempt (crew, Engineers, owner chat) is a `codex app-server` turn (Codex 0.166.0, legacy's pin)
  in the agent's computer: ADR 0022's `session` box in an `agent` mode, where the task's named repos arrive as bundles
  and no repo is needed. The agent's own model pick goes through the box gateway, ZDR, with one spend envelope per run.
- **A task keeps its Codex thread.** CODEX_HOME is on the task's workspace volume. A run resumes the thread its task's
  last run left, under the handbook frozen when the thread began. A thread starts fresh after 20 runs or when the
  provider changes. A thread Codex can't find reruns the turn once, fresh, on the full prompt. A task's home goes with
  its volume (1 day after it closes, 3 idle), as legacy.
- **Prompt as legacy.** AGENTS.md is the agent's compiled handbook with the owner's profile and decisions; skills sit in
  CODEX_HOME/skills. The turn input is legacy's job prompt (`buildPrompt`, short form on a resumed thread), built from the
  item's context.
- **The attempt waits on its box,** as `code_session` does: launch, the durable `sandbox` wait, collect. A kernel restart or
  deploy loses nothing and holds no engine slot while Codex works.
- **Web search as legacy.** Codex's own `web_search` is live unless the agent's `web_search: disabled` (or its recipe)
  turned it off, and never on an untrusted task. The box gateway sends it up as OpenRouter's bounded hosted search (the one
  the loop's `web.search` uses) and reserves its most cost with the call. The kernel's `web` tools stay offered as well.
- **Tools over the kernel's MCP.** `/sandbox/mcp` lists the tools the loop would offer the item, less
  `code_session`, and runs each call through the loop's own dispatch as the attempt that holds the box's work item now
  (from the box token), one at a time per box. Grants,
  fencing, the write record, AI review and signatures are unchanged.
  - A write never blocks a turn: a held or escalated write returns at once, and its outcome reaches the task.
  - A question never blocks either: `ask` (or `task_handoff` with `questions`) posts it with its one-tap options and
    ends the turn, and the answer wakes the task.
  - What a call leaves for the finish (a close and its note, a report) is written on the box's row before Codex hears it.
  - A comment that arrives mid-run steers the turn (`turn/steer`), as legacy did.
  - The reply, close note and `NO_REPLY` follow legacy's `outcome()`. Legacy's progress watchdog stops a box that stalls.
- **Owner chat** runs the same way, under the lane's rules kept in code: the 8 s acknowledgement, the promise check (one
  more turn on the thread), the failure reply after the last retry, the 30-minute check on filed work, no destructive
  tools.
- **Early start.** A box starts when its work item is committed, so box start and Codex boot overlap dispatch.
- **One switch.** The engine picks this runtime for every agent. The owned loop stays in the tree, unused, until the
  replay eval shows Codex-on-core at least matching legacy.

## Consequences

Engineers are plain Codex agents and publish from their run (`code.publish`, under `code.push`'s rules). An untrusted task's
run gets only the core's own tools (ADR 0022). Wake → first model call is measured against legacy's
17.7 s, and Aiden's replay drives Codex's MCP calls through the tape.

## Supersedes

ADR 0004 (an owned loop for every agent) and ADR 0016's loop for agents and owner chat.
