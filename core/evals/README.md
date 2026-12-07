# Recorded-task evals

Replays recorded Intake batches and chief-of-staff jobs on the new loop and scores them against today (ADR 0020,
`[R:core.evals-on-recorded-tasks]`). It runs only on the owner's Mac.

## Run

```sh
bun run db                                    # Postgres 18 for the throwaway replay databases
export OPENROUTER_EVAL_KEY_FILE=…/openrouter_eval_key   # the capped eval key, chmod 600; never openrouter_key
bun run eval --workload intake --from 2026-12-05 --to 2026-12-09
bun run eval --workload aiden --from 2026-12-05 --to 2026-12-09 --model role:default,~z-ai/glm-flash-latest,~openai/gpt-luna-latest
```

Every recorded day is run (and counts in coverage), scored against the recorded outcome unless the owner's correction
in the days read overrides it, with no waiting period; with fewer than 2 such
days it stops before any model call. `--coverage` prints how many eligible jobs have a tape the new core can serve, and why the rest do not, with no key, database or model call. `--model` takes model ids or roles, comma-separated, and runs them in parallel. `--limit n` caps the cases. Aiden cases
replay in parallel (`--concurrency`, default 4); Intake replays its window in order, and runs its noise pass in parallel.

## What it reads and what leaves the Mac

- It reads `~/Development/Aiden/.private/core-rebuild-fixtures/<day>.ndjson.gz`, from the day before `--from` (the open
  tasks it starts from) through `--to`, and the skills under `modules/*/skills`. Phase 8 calls `runEval` with its manifest's files.
- Model calls go to OpenRouter with ZDR on the eval key. Answers are cached in the store's `eval-cache/`, keyed by the
  request body, so a re-run after a scorer change costs nothing. The noise pass has its own cache namespace.
- It prints, and writes to the store's `reports/`, one JSON report per model: counts, rates, coverage, model ids and
  prompt revs. A report with any string over 64 characters other than a model id is refused. Only that JSON may be
  committed (the instance repo's `baselines/`).

## How a case is replayed

- A connection read is served the recorded result for the same tool and arguments, ignoring the ones that only size or
  format the answer (`limit`, `response_format`). A read the case's own tape lacks is served the same read as the store
  recorded it last at or before the case (another batch's read of that chat, Intake's rules); a read with no arguments
  (a source's state) falls back to the first one after. Anything else is `not_recorded` and marks the case `tape_miss`.
  A write is recorded as an outcome and never sent. Core tools run for real.
- The tools offered are the ones the agent's module grants it in its manifest, as in the core: each that the agent was
  seen to call anywhere in the store, with the module's declared schema when one exists, else a schema inferred from the
  shape most recorded calls used, and each declared one the store never saw; plus the core tools the module grants
  (`fleet_status`, `change_settings`, …) and the ones its tapes map to (`self_change`). A tool the legacy agent used that
  its module no longer grants (a retired connection, `gh` for the chief of staff) is not offered: the case still runs and
  is judged, so the gap shows in the verdict. A tool name's verb
  decides read or write until phase 3a's manifests carry access tags.
- The legacy-to-core mapping is one table, `tool-map.ts`. `paperclip_tasks` calls map to the core task tools (`task_cancel`
  to `task_close`; `fleet_status`, `fleet_catalog`, `task_approvals`, `task_schedule`, `task_update`, `task_stale`,
  `self_change` and `change_settings` to the core tools of the same name; `memory_read` needs no call, the memory is in
  the context). `owner_channel.notify_recent` is the core's. A `gh` read in a shell call (`gh pr view`, `gh run view
  --log-failed`, `gh api repos/…`) maps to the github module's read tool for the same question: the new agent's call to
  that tool gets the recorded output, whatever its arguments. A shell read of the agent's own skill files (by path, through
  a redirect, or from inside the skill's folder) is `skill_read`, and the legacy CLI's task commands are the core task tools.
  Shell plumbing around them (`cd`, `which`, `date`, env assignments, `for` loops, pipes, redirects) is ignored.
- A case whose tape needs a tool the new core lacks (`gh` writes, repository greps, `git` and `curl` in a checkout) is
  `tape_incomplete` and counts as uncovered, with the legacy tool named in `unmapped`. So does a job with no tape or no
  handbook record.
- Every legacy task the tape read (`task_get`, `task_comments`, `task_list`, `task_search`) is made in the replay world from the
  tape's own recorded answers, under its legacy number, and the case's own task takes its legacy number too.
- A case whose attempt fails (or never settles) is reported `failed`, never waited on: core parks a failed attempt's input (the
  board shows it failed; an owner retry or new input runs it again), so the replay does not wait for it.

## Parity

The release gate runs both workloads on the instance repo's frozen fixture set (`baselines/fixtures-manifest.json`, written by
`freeze-fixtures.mjs`) and writes one JSON:

```sh
bun run parity --manifest <fixtures-manifest.json> --release <sha> --out <parity.json>
```

- It verifies every manifest file's sha256 before the eval key is read or any model call is made. A changed or missing file
  exits non-zero naming it: that is the only non-zero exit (a missing eval key is reported per workload). A workload that fails, has too little data or cannot run is
  reported (`fail`, `insufficient`, `error`), never blocks.
- The window runs from the manifest's `first_tape_day` to its last day (`--from`/`--to` override). `intake` and `aiden`
  are `runEval` on the manifest's files; `coding` and `review` are `unavailable` until their harnesses exist. A workload is
  one entry in `WORKLOADS`.
- The JSON holds per workload the verdict, coverage, calls and dollars per case, and the model id, plus the release sha and the
  manifest's sha256. It carries no text (`textFree`).
