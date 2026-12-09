# Recorded-task evals

Replays any agent's recorded jobs as Codex runs in a box (ADR 0024) and scores them against today (ADR 0020,
`[R:core.evals-on-recorded-tasks]`), and replays recorded GitHub events into code review's and the Maintainer's own code. It
runs only on the owner's Mac, by hand: no CI job runs it.

## Run

```sh
bun run db                                    # Postgres 18 for the throwaway replay databases
export OPENROUTER_EVAL_KEY_FILE=…/openrouter_eval_key   # the capped eval key, chmod 600; never openrouter_key
bun run eval --workload aiden --from 2026-12-05 --to 2026-12-09 --model role:default,~z-ai/glm-flash-latest,~openai/gpt-luna-latest
bun run eval --workload fleet-steward --from 2026-12-06 --to 2026-12-07 --limit 60   # any agent key
```

`--workload` is `aiden` (the chief of staff) or any agent's key: one replay and one judge for every agent, from its own jobs,
handbook and memory in the store. `--workload intake` replays Intake's batches in recorded order on one shared task state,
each batch a box run in a world of its own (two replays of the window, for the noise figure), and scores the decisions
against today's and the owner's later corrections, with the item-level judge on those that differ.

### The runtime

The agent runs as ADR 0024 does, the only arm: a Codex turn (0.166.0) in a box on the real launcher, its tool calls over the
box's MCP back to the replay's own tools, so reads and writes are served and recorded as the core serves them.

```sh
docker build -f core/evals/codex/Dockerfile -t aidenhq-codex-eval:dev .   # from the repository root, once
bun run eval --workload aiden --from 2026-12-05 --to 2026-12-07 --concurrency 2
```

- Each case's world starts a launcher of its own (a launcher serves one kernel) on one box network the run makes and removes;
  boxes run on runc. The world removes its boxes and volumes when the case ends.
- The model calls go through the box gateway to OpenRouter on the eval key, ZDR, with no answer cache: a re-run spends again.
  The judge still uses the cache.
- Codex's shell is the image's tape shim (`codex/tape-shell.ts`). Codex runs every command as `bash -lc <command>`; the shim asks
  the replay first (`shell-tape.ts`): a line the legacy run's shell recorded gets that output and exit code, once per recording,
  and a plain read of the agent's own skill files (`cat`, `sed -n 'a,bp'`, `head -n`) is answered from the skill index. Any
  other line runs in the box itself, which is real: `ls /workspace`, `pwd`, `env`, `git status`, `rg` give the box's own answer.
  Inside a running line, the commands that read outside the box never run: `gh`, `curl`, `wget` and `git` are shims there,
  answered by what they read, as GitHub tool reads are (a pull request or issue by repo and number, a commit by sha, a file by
  path and ref, any other URL by itself, a remote's refs, the commits a `git` read names), from the case's tape, then from the
  store's recordings in the hour before the case (any time before for a commit). A read with no recording of its object answers
  `not_recorded` and counts as a tape miss. What the box's own `gh` answers without a login (`gh auth status`, a call naming no
  repository, a refused write) is answered as the box does; `git` in a checkout the box holds runs for real. Other network
  access from a box (a script's own HTTP call) is not intercepted: a limit of the replay. Legacy shell work no longer leaves a
  case uncovered (a `gh` write still does).
- A Docker that runs AidenHQ CI runners is refused: a launcher retires runner containers that are not its own.
- The image's `/etc/codex/managed_config.toml` turns off Codex's hosted `web_search` (no tape serves it) and its shell
  snapshot, above the runner's flags.
- Each agent case's world holds the fleet's recorded calls of the 30 days before its day as `core.tool_use` (legacy names
  mapped as tapes are; the day files before `--from` are read for it, never the case's own tape), so its direct tools rank as
  they would live; the report's `codex.tail` counts the runs' calls of the tail tools (`core__tool_call`, `_find`, `_schema`).
- The report carries `codex`: the shell's lines by how each was answered (`recorded`, `skill`, `box`;
  `missed`: lines with an outside read no recording answered), its outside reads (`reads_served`, `reads_missed`, `reads_box`),
  the cases with a shell miss and with a non-shell miss, and Codex's own time per tool call (from its session log).
- With `--dump <file>` (one model), each agent case's replay is also appended to `<file>.cases.ndjson` as it ends; a re-run with
  the same `--dump` takes those cases as they are and replays the rest (the file goes when the dump is written). Every Docker
  call the eval makes is bounded (2 minutes): a wedged Docker fails one call, not the run.
- The replay world has the fleet's shape the modules declare (whom each agent reports to, the settler), so a lead's comment on a
  teammate's task starts work as in the core. A comment the agent posts on another task counts as done for the judge, as
  legacy's do.
- `--judge <model>[:effort]` sets the pairwise judge (default: the checker role). `--rejudge a.json,b.json --judge … --dump
  <out>` judges earlier single-model `--dump` files again with that judge, on the cases judged in all of them, rebuilding what the judge
  reads from each run with today's code: two runs compare on the same cases with the same judge.
  With `--self`, each of those cases' legacy outcome is judged against itself, whose share shows the judge's position bias
  (about 0.5 when it has none).
- The replay ceiling (the noise floor): run one arm twice on the same cases, the second with `--sample 2` (its model answers
  are cached apart, so it is a fresh draw; a Codex run has no answer cache), then `--rejudge first.json,second.json --pair
  --judge … --dump <out>` judges the two runs against each other, the first in today's place. Two runs of an equal agent share
  about 0.5 by symmetry, so it prints how often the judge still picks a side (`decisive`) and on how many cases the two runs'
  own verdicts against today differ (`flips`).
- `--cases id,id` runs only those cases (a proof run); its report's name says `partial`, as one with `--limit` does.
- `--prompt legacy` is the control arm: the agent runs on each day's recorded legacy handbook verbatim, with none of the core's
  rules, loop prompt or module prompts, so a harness effect is told apart from a prompt effect. Tool names stay the core's.
- `AIDENHQ_PRODUCT_REPO` and `AIDENHQ_INSTANCE_REPO` (legacy's names) set the product and instance repositories the facts line
  names, as the install's settings do.

## Every agent's eval

| Who | Eval | Run |
| --- | --- | --- |
| Intake | batch replay, decision agreement + judge | `bun run eval --workload intake` |
| Aiden, Fleet Steward, Maintainer (its runs), Meetings, App Maintainer, Security Watch, Aria, Architect, Server Manager, UI Designer, Red Teamer, Open Loops, Reviewer Manager, local-module agents (velocity, roadmap) | job replay + pairwise judge | `bun run eval --workload <agent key>` |
| Code review (which heads get which reviews, each head's risk tier) | recorded PR events into the real module, no model | `bun run evals/code-review.ts --from … --to … --settings <code_review.json>` |
| Maintainer (which issues get a fix, build, triage or decision task) | recorded issue events into the real module, no model | `bun run evals/maintainer.ts --from … --to …` |
| Engineers (coding) | `coding/` (a throwaway VM) | `coding/README.md` |
| Code review findings, Ship | not replayed: findings need the reviewer engines in a computer box; Ship's rounds read live PR state (mergeability, the merge verdict) that no capture records | |

Both decision replays need only `bun run db` (`DATABASE_URL`), print counts, and write the per-head or per-issue pairs (ids,
no text) with `--dump`. The private baselines for later reworks (the day files' sha256, the setting used, each report and a
short summary) are in `~/Development/Aiden/.private/core-rebuild-fixtures/evals/<agent>/`, never in the repository.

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
  (a source's state) falls back to the first one after. Arguments compare on their canonical keys: an empty value (`null`,
  `{}`, `[]`) and the install's own zone (`timezone: Asia/Dubai`) say nothing, so `{"edits":{}}` is `{}`. Anything else answers
  `not_recorded` and marks the case `tape_miss`; the case is still judged, and the judge is not told (only the replay can have
  such a read, so naming it would tell the judge which side is the replay).
  Coverage is reported with tape-miss cases (`covered`, `rate`, which the gate reads) and without (`covered_strict`,
  `rate_strict`). A write is recorded as an outcome and never sent, and answers as its module would: `github_wait` as the
  github module answers it (an object; `armed: true`, or ended already when the newest recording of that pull request or
  issue shows it merged or closed; a deploy wait against the newest generation recorded at or before the case, however old,
  as the module keeps the last settled deploy, and a merged pull request by its recorded merge commit), a write the tape
  recorded with legacy's answer (JSON as the object), `source_ack` with its view and cursor, any other `{ delivered: true }`
  (the vendor's answer, such as a filed issue's number, is not known). Core tools run for real, task search by words too
  (as the kernel wires it, on the replay's tasks); a web page read is a miss.
- The agent runs as its module ships it: the module's handbook (`agents/<key>/AGENTS.md`, plus the instance repo's
  `agents/<key>.md` with `--instance <checkout>`), its skills, every module's prompts, and the tools its manifest grants on
  each connection the install had connected (one any recorded run called, or one a module serves itself, whose grant
  expands as the module host expands it), never the recorded legacy handbook. A tool gets the module's declared schema when
  one exists, else one inferred from the shape most recorded calls used. With no module defining the agent (a local
  module's), the recorded handbook and the tools its tapes called run instead. A tool is a write when a module declares it
  write or destructive on that connection, when legacy recorded it as a write, or when its name has a write verb.
- What started the legacy job reaches the agent as the core delivers it, as the run's only wake: the task is the agent's
  before it (its hand-over runs unarmed and ends at once), then the owner's newest words or another's are a comment, a module's
  notice the system's comment, a due timed wait the agent's own reminder (its note), a closed blocker `unblocked`. A legacy
  wait ending on GitHub is the github module's comment (a pull request merged or closed; a deploy settled, naming the live
  release), and one ending on a task `unblocked`. A scheduled run or a module's task with no new input is woken by the one
  handing the task over. A legacy `heartbeat-<key>` job replays as the agent's own `<key>-check-in` routine run when its
  module declares one: a fresh task with the routine's title and description, handed over by that schedule. Notes only the legacy kernel wrote (an armed wait ending at every job start, a parked task)
  are dropped and listed per case.
- The legacy-to-core mapping is one table, `tool-map.ts`. `paperclip_tasks` calls map to the core task tools (`task_cancel`
  to `task_close`; `fleet_status`, `fleet_catalog`, `task_approvals`, `task_schedule`, `task_update`, `task_stale`,
  `self_change` and `change_settings` to the core tools of the same name; `memory_read` needs no call, the memory is in
  the context; `memory_rewrite` the core's). `owner_channel.notify_recent` is the core's. A `gh` read in a shell call (`gh pr view`, `gh run view
  --log-failed`, `gh api repos/…`) maps to the github module's read tool for the same question: the new agent's call to
  that tool gets the recorded output, whatever its arguments. Every GitHub read (a `gh` shell read, a `github` or
  `github_official` tool call) is also keyed by the object it is about (repo and PR/issue number, sha, run or job id, file
  path, a commit's CI runs (`gh run list --commit`, `actions/runs?head_sha=`, `workflow_run`'s `head`), or a search's repo and
  words; repo case, `owner`+`repo`, URLs and a loop's listed values are normalised), and any
  GitHub read tool on either connection is answered from a recording of the same object: the same call first, then the
  same object (the same tool, a shell read, any other tool), from the case's tape, then from the store within the hour. A
  search answers from a recorded search of the same repo whose words contain, or are contained in, its own. A shell read of the agent's own skill files (by path, through
  a redirect, or from inside the skill's folder) is `skill_read`, and the legacy CLI's task commands are the core task tools.
  Shell plumbing around them (`cd`, `which`, `date`, env assignments, `for` loops, pipes, redirects) is ignored.
- A case whose tape needs a tool the new core lacks (`gh` writes, repository greps, `git` and `curl` in a checkout; on the
  Codex runtime only `gh` writes, since its box answers any other shell line) is `tape_incomplete` and counts as uncovered, with
  the legacy tool named in `unmapped`. So does a job with no tape (`no_tape`: capture began on 2026-12-02, and some later jobs'
  Codex sessions were never found, `tape_why: no_session_id_and_no_home`), and, for the control arm or an agent no module
  defines, one with no recorded handbook for its day (a shipped agent runs its module's handbook, with the day's profile from
  any agent's handbook record).
- Every legacy task the case names (`WOR-n` in its prompt, its tape's arguments and answers) or its tape read is made in the
  replay world under its legacy number, as the store's runs last read it at or before the case (the case's own tape's
  answers first); a number no recording describes is a stub, listed per case. The case's own task takes its legacy number
  too. The owner's profile is the recorded handbook's "How the owner works" and "Owner decisions" of that day, as the
  `owner_profile` setting.
- The judge reads each side's "Did" (what took effect: writes, and the core's own changes named by the core tool that made
  them) and "Asked for" (the calls that did not take effect). A call and its effect are one when their tool and canonical
  arguments match (key order, white space and an instant's form aside); a core call matches any effect of its tool left, since
  the core states what took effect in its own terms.
- `--dump <file>` keeps, per case, the judge's verdict and reason beside both final texts and what the judge read, the reads
  the replay could not answer, and each side effect (an external write, an ask of the owner) made after one: those are
  for review, since the agent may have made them only because the read failed.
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
