---
name: agent-design
description: "How to size an agent's work, handbook, schedules and settings so it stays sharp. Use while designing a new agent or a change to one, before the Engineer builds it."
---

# Designing an agent that stays sharp

A model's quality drops once its context passes about 80,000 to 130,000 tokens (owner, 2026-11-28, from the fleet's prompt-size
work in #2075). Design every agent so each run stays well under that.

## Small tasks

- **One task, one PR.** A change too big for one PR becomes slices, each its own task and PR, and each slice merges before
  the next starts. Changes that must deploy together (a contract and its callers) go in one PR.
- **Each run does one job.** A routine that covers a lot fans out to one task per item rather than reading everything in one run.

## A lean handbook

- The handbook states the mission; how-to lives in skills ([modules/agent-anatomy.md](../../../agent-anatomy.md)).
- Tag a section that only one kind of run needs with `<!-- runs: task routine heartbeat -->` (the run types it serves; the
  handbook loader's run-type sections, #2075), so the others' handbooks leave it out.
- Every skill and handbook section the agent reads stays under 10,000 characters (modules/agent-anatomy.md "Required reading").

## How it reads

- **Search, then read the range.** Its steps find the place (search, a cursor, a line number) and read just that part, never a
  whole file, thread or list.
- **Note what it learned.** A fact it worked out (where something lives, how a person replies) goes in its memory with
  `memory_note`, so the next run reads one line instead of re-reading the source.
- **A long-lived chat keeps its state outside the session**: in the task, its memory and its files. Sessions restart (a
  fresh one after many jobs on one task, #2075), and the next one picks up from there.

## Schedules and settings

- Scheduled work is a declared routine (modules/agent-anatomy.md, Routines). An official module's routine that
  declares `status: paused` starts paused, and a schedule the owner switches on starts paused under quiet start; a local
  module's routines always start active, so a design that must start off belongs in an official module.
- Give it a setting only when most owners need one, each with a `title:`. Official modules declare settings in
  `module.yaml`; a local one takes only name, description, agents and routines, so its knobs go in the routine's prompt
  (modules/AGENTS.md "Settings pages"; modules/teammates.md "Local modules").
