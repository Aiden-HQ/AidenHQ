# ADR 0020: Models per workload are chosen by evals on recorded tasks

Status: accepted (2026-12-06); the model choice is pending the first report

## Context

The loop (ADR 0016) replaces Codex for Intake and Aiden, so its prompts and model picks need evidence that they match
today's decisions. Production deletes job prompts after 14 days, so the evidence comes from the private fixture store,
which has recorded tool transcripts since 2026-12-05.

## Decision

- `core/evals` replays recorded Intake batches (in recorded order, on shared task state) and chief-of-staff jobs on the
  real loop and Postgres. Connection reads are served from the tape and writes are recorded, never sent. It uses
  OpenRouter with ZDR and the capped eval key, whatever provider the install uses (`[R:core.evals-on-recorded-tasks]`).
- Intake is scored per item against today's recorded decision, overridden by an owner correction found in the capture
  (a rule set, a cancellation) with no correction window: the owner rarely corrects, and every recorded day counts at once. A disagreement on an
  uncorrected item goes to a blind judge. Pass: accuracy at least today's, noise at most 5%, no duplicate tasks, owner
  tasks on the owner, evidence closes and urgent recall kept. Aiden passes on a blind pairwise judge share of 0.5 or more
  and a 90% delegation match. Both need 80% coverage, at least 300 items or 100 runs, and 2 tape days. The eval reports and does not block: it is re-run as more
  days arrive (owner, 2026-12-07; it was a 7-day window and 5 tape days).
- Per workload, the pick is the cheapest of DeepSeek Flash (high), GLM Flash and GPT Luna that passes; ties go to
  DeepSeek Flash. It is stored as the agent's OpenRouter pick only. The Aiden set also decides the `chat` role.

## Consequences

- The picks are recorded here once the store holds 2 tape days.
- Aiden's coverage stays low until phase 3a serves `gh` and the fleet tools as connection tools.

## Supersedes

none
