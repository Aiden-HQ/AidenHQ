# ADR 0002: Paperclip is removed; tasks, schedules and approvals live in the core

Status: accepted (2026-12-06)

## Context

Paperclip is the control plane for tasks and schedules and holds about 2.75 GB of RAM. Task state is kept by two owners (it and the kernel), and state sync between them is a recurring bug cluster.

## Decision

Remove Paperclip. Approvals are a task state plus a decision row. Kept in the core schema: projects, parent and child tasks, reporting lines, "needs you" as a status, the activity log (events). Dropped: Paperclip goals, review stages, budgets, its UI, run history before cutover.

## Consequences

- One owner for task state removes the sync seam; the Board is the only console (ADR 0007).
- Cutover imports tasks, comments, attachments, projects, agents, memory, settings, grants, pending decisions and schedules.

## Supersedes

The earlier decision to keep Paperclip (#2300); `docs/design` and the conventions that name Paperclip as owner of tasks and schedules describe today's code until cutover.
