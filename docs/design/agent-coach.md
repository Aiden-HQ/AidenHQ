# Agent Coach: agents that improve agents

The Coach is a job of the Fleet Steward (`core/modules/fleet-steward`), not a separate agent. It reviews whether other agents'
ongoing output is right (not just whether runs succeeded) and files the cheapest durable fix through the usual tiers.

- **Skills:** `agent-review` (the review), `review-digest` (weekly owner digest), `knowledge-lint` (dead and stale text).
  The routines are in `manifest.yaml`.
- **Reads (code, `core/src/work/fleet-steward.ts`):** `coach_due` picks at most 3 agents per run among enabled,
  non-internal agents with at least one run (new agents often, others weekly, plus any with a health flag that changed or
  an owner correction); `fleet_status` gives the evidence for each; `coach_record` keeps the review log `coach_due` reads.
  Code decides who is due; the model judges.
- **A review** checks purpose, output quality (precision), misses (recall), inputs, behaviour and cost, feedback, and
  instructions, then re-checks earlier fixes. No evidence means `inconclusive`, never a defect. Fixes carry a marker
  `coach:<agent>:<slug>`, at most 2 new ones per run.
- **Module state:** `fleet_status` with `agent` carries the agent's `module: { name, enabled, enabled_by }` (null for a
  hand-made agent). If the agent or its module is off, a Coach fix lands with it off and never re-enables it: turning it
  on is the owner's decision.
- **Cheapest durable fix:** a writer rule in the app (prevent), then a health check (detect), then a handbook line (advise).

## App quality checks

An app's `/api/health` may return `checks: [{name, ok, count, sample}]`: rules about its own data.
`core/modules/apps-platform/src/checks.ts` collects them (bounded) with the health probe. A failing check is returned in `app_check`'s `quality` field, for the app's owner to read; no finding is filed or routed, and
it is never an availability incident, so bad data never triggers a rollback or fails the overall check.
