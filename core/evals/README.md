# Recorded-task evals

Replays an agent's runs, as the core recorded them, as Codex runs in a box (ADR 0024), and scores them against what the
recorded run did (ADR 0020, `[R:core.evals-on-recorded-tasks]`). It runs only on the owner's Mac, by hand: no CI job runs it.

## Capture

Every agent box's calls are recorded with what the box was answered (`core.tool_calls`; `docs/design/sandboxing.md`). Selected
runs are captured from an install's database into the private fixture store:

```sh
export CAPTURE_DATABASE_URL=postgres://…   # the install's database (a tunnel to the server); read only
bun run eval:capture --agent chief-of-staff --from 2026-12-14 --to 2026-12-16
bun run eval:capture --attempts <attempt id>,<attempt id>
```

Each finished attempt becomes one case in `~/Development/Aiden/.private/core-rebuild-fixtures/core/<day>.ndjson.gz` (mode
0600; a folder inside a Git worktree is refused; a case captured again replaces itself): its task, title, body and the comments
before the run, the work item's inputs, the agent's handbook, skills, memory and granted tools, the team, the owner's
profile, the tasks its core calls named, its recorded calls with their answers, its last reply, the teammates it handed work
to, the owner's next comment and its spend. A case is whole only when every box of the run ended its turn, holds a row for
each call it counted, carries no `unrecorded` mark and was answered no image; the rest are captured, counted and never
replayed. An owner chat is not captured: it runs on the chat path, which the replay does not drive. A task the run's calls
named keeps its state as it stands at capture only when nothing changed it since the run began; one changed since starts open.

## Run

```sh
bun run db                                    # Postgres 18 for the throwaway replay databases
docker build -f core/evals/codex/Dockerfile -t aidenhq-codex-eval:dev .   # from the repository root, once
export OPENROUTER_EVAL_KEY_FILE=…/openrouter_eval_key   # the capped eval key, chmod 600; never openrouter_key
bun run eval --agent chief-of-staff --from 2026-12-14 --to 2026-12-16 --model role:default,~z-ai/glm-flash-latest
```

- `--agent` is any agent's key. The agent runs as its module ships it (the module's handbook, plus the instance repo's
  `agents/<key>.md` with `--instance <checkout>`, its skills and every module's prompts); an agent no module ships runs on its
  captured handbook and skills.
- Each case gets a database and a launcher of its own; its box runs on runc on one box network the run makes and removes. The
  model calls go through the box gateway to OpenRouter on the eval key, ZDR, with no answer cache: a re-run spends again. The
  judge's answers are cached in the store's `eval-cache/`.
- Codex's shell runs in the box itself: no recording holds a shell line. The eval image has no `gh`, `curl` or `wget`, so a
  line that reads outside the box fails there; a script's own HTTP call is not intercepted (a limit of the replay). The image's
  `/etc/codex/managed_config.toml` turns off Codex's hosted `web_search` and its shell snapshot.
- A Docker that runs AidenHQ CI runners is refused: a launcher retires runner containers that are not its own.
- `--model` takes model ids or roles, comma-separated, run in parallel. `--limit n` caps the cases, `--cases id,id` runs only
  those (either way the report's name says `partial`), `--concurrency` sets the parallel replays (default 4).
- `--judge <model>[:effort]` sets the pairwise judge (default: the checker role). `--rejudge a.json,b.json --judge … --dump
  <out>` judges earlier single-model `--dump` files again with that judge, on the cases judged in all of them, rebuilding what
  the judge reads with today's code. `--self` judges each recorded outcome against itself (the judge's position bias, about
  0.5 when it has none). `--pair` with two runs of one arm (the second with `--sample 2`, a fresh draw) judges them against
  each other: the noise floor (`decisive`, `flips`).
- With `--dump <file>` (one model), each case's replay is also appended to `<file>.cases.ndjson` as it ends; a re-run with the
  same `--dump` takes those cases and replays the rest. A dump holds private text, so it must sit outside any Git worktree.
- With fewer than 2 captured days in the window it stops before any model call.

## How a case is replayed

- The world holds the case's task under its number with the comments before the run, the tasks its core calls named or found
  (with their markers and filings), the team as it was, the agent's memory and granted tools, the owner's profile, and the install's zone
  and clock. The task is the agent's before its inputs come
  (the hand-over runs unarmed and ends at once); then the work item's inputs are delivered as the core delivered them (a comment
  shown on the task again, every input with its recorded sender, authority, body and tool scope, held so one attempt takes
  the batch), as the run's only wake.
- A connection call is answered with what the recorded run was answered for the same tool and the same arguments (as the tool's
  schema reads them), in recorded order, the last answer again once they are used up; the loop renders it back to the text
  the box got. Anything else answers `not_recorded` and counts as a miss: the case is still judged, and the judge is not told
  (only the replay can have one). A write is recorded as an outcome, never sent, and answers as the recorded run's same write
  did (a failed or unknown delivery stays so, and only a delivered write counts as done); a write the record lacks is a miss,
  answered `{ delivered: true }`, as its arguments are the model's own words. Core tools run for real on the replay's tasks; a web page or the live deploy is a miss.
- The judge reads each side's "Said" (its last reply on its task), "Did" and "Asked for", built the same way on both sides: the
  calls that change something (by the tool's access, a core tool's by its own declaration), done when they went through and
  asked for when they did not (an unknown delivery is not done). A comment on the run's own task is what it said. A call and its
  effect are one when their tool and arguments match (key order, white space and an instant's form aside).
- A case whose attempt fails (or never settles) is reported `failed`, never waited on.

## A module's own eval: Intake's items

An agent whose module has an eval of its own (`modules.ts`; Intake's is `intake.ts`, the only one) is captured, replayed and
scored on that module's terms. Its report's `score` is the module's.

- Capture also reads, from the install's database, every Intake item the run read or decided (its row as Intake held it, and
  the outcome this run decided: one a later run decided is not this run's), the owner's own lines in those conversations, the
  open tasks Intake finds for them (their conversations', chats', channels', and what their people already owe, with their
  filings), and the owner's corrections since the run: every owner rule added after it (the page's ignore list, and the rule a
  reassignment teaches), and every Intake task those conversations got that ended cancelled, with who cancelled it (from the
  task's cancel event; the log keeps 14 days, so an older one is `unknown`). A correction made after a capture is in the next
  capture only: capture the window again before scoring it.
- The window's cases run in recorded order in one world (one database), each on the state the earlier ones left; a case
  still running past the quiet limit stops the rest. A task found during the window is not seeded: the replay files its own, or
  not. Intake runs for real in that world beside stand-ins (no source connection of its own: every other connection stays
  the recording's): each case's items are seeded as claimed for the run, the agent's Intake reads and decisions go to Intake's
  code, and its dispatcher files the tasks, notes and alerts they decide (an alert is recorded, never delivered; a label clear
  is the module's write, answered delivered and not counted). The case ends once Intake owes nothing.
- The window is replayed twice (the second run for noise). Each item the recorded run decided is scored: its reference is
  today's outcome, overridden by an owner rule added later on a key it matches (the latest standing) or, for an owner task, by
  the owner cancelling the conversation's Intake task within 48 hours of its filing (`nothing`). A new outcome counts only when
  its effect is in the case's task state (an owner or teammate task carrying the conversation, a note's comment, the alert, a
  wait's obligation, a close), else it is `unbacked`. An uncorrected disagreement goes to the blind judge (a tie or a win is as
  good). The gates are fixed in `intake.ts`: accuracy at least today's, noise at most 5%, no duplicate task for a
  conversation, every owner task the owner's, no fewer evidence closes than today, urgent recall at least today's, coverage at
  least 80%, and at least 300 items over 2 days (`insufficient` below).
- Not scored: an item decided `waiting` or `closed` has no item reference (`skipped`; a `closed` still counts for the
  evidence closes), and one whose task was cancelled by an unknown hand (`uncertain`). Time runs faster in a replay: Intake's
  one-alert-an-hour window and its 72-hour related-task window read the replay's clock, so cases hours apart may read as
  minutes apart (a seeded task is filed as long before the replay as it was before the window).

## What leaves the Mac

It prints, and writes to the store's `reports/`, one JSON report per model: counts, rates, coverage (`incomplete`: captured
runs whose record is not whole; `misses`: cases with a call no recording answered; `covered_strict` without them), cost,
model ids and prompt revs. A report with any string over 64 characters other than a model id is refused. Only that JSON may
be committed (the instance repo's `baselines/`).

## Every agent's eval

| Who | Eval | Run |
| --- | --- | --- |
| Any agent that runs in a box (Aiden, the crew, local-module agents) | run replay + pairwise judge | `bun run eval --agent <key>` |
| Intake | its items, scored against today's corrected outcomes (above) | `bun run eval --agent inbox-agent` |
| Engineers (coding) | `coding/` (a throwaway VM) | `coding/README.md` |
| Intake's addressing rule | `intake-addressing.ts` | `bun run evals/intake-addressing.ts` |
| Code review findings, Ship | not replayed: findings need the reviewer engines in a computer box; Ship's rounds read live PR state (mergeability, the merge verdict) that no capture records | |
