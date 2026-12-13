# Work: waits, unarmed tasks, guards, approvals, teams, dispatch and incidents

Task-level behaviour the kernel enforces in code. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`. The index is `core/AGENTS.md`.

## Waits on a fact

- Waits on a fact (`src/work/fact-waits.ts`, `core.fact_waits`): a task waits on (source, key) and the source ends it with a one-line outcome, which wakes the task's agent once (`wait.ended`), in the ending transaction; a module arms and ends its own through the host functions `waits.arm {key,label}` (the calling attempt's task) and `waits.end {key,outcome}` (source = the calling module). An unknown write is one such wait (source `core:writes`, key `write:<id>`): the owning module proves it through `hook:status` (http and worker connections; no handler is `unsupported`, an answer of `unknown` is "not yet"), and a proven outcome moves the write through `resolve` and ends the wait, the same transition as the owner's word. An unprovable write stays `unknown`, is told once on its task and never resent; no task is made for it. `stale` (`scheduler.ts`) skips a task agent work waits on (`work/blocking.ts`, `blocksAgentWork`).

## Work left open with nothing armed

- Work left open with nothing armed is told once, by code (`src/work/unarmed.ts`). One predicate (`unarmedSql`) finds an open task an enabled agent holds whose newest work item finished and that has no run or owed input, timed wake, open fact wait, module wait (`hook:waits`, asked outside any transaction; a module that cannot answer counts as holding one), or reachable blocker or child; chats, standing tasks, a stopped item and a task that never ran are intentional idle. A run's end and a close's dependents request the check in their own transaction (`core.unarmed_checks`), the scheduler runs it right after commit, and an hourly safety net runs it for any task with no report. The report is claimed under the item's episode key (`episodeKey`, shared with a parked failure's and a parking refusal's report) and goes to whoever asked: the asking agent's input (`child.unarmed`), the filing module as the addressed core event `task.unarmed` (only the module its body names takes it, and only when one of its subscriptions selects it; else the settler; its body's `why` says which: `idle` (the run ended with nothing left), `parked` (a failed run waiting for input or a retry; `reason` is the failure), `refused` (a refused run that parked; `reason` is the code) (both parked kinds go through the same post-commit check as an idle item, so a module's own waits hold them back); `item` is what a `close_marked` effect's `unarmed_item` guard rereads, accepting an idle item or a parked one; Ship records it and its next round ends the fix task it filed (`core/modules/ship/src/subscriber.ts` `onTask`, `settleFixes`)), or, for the owner's own task, nothing pushed: Home's "Needs you" lists it and `fleet_status.unarmed` shows what stands reported. The owner is paged once when a task of theirs first blocks agent work (`ownerWaitStarts`, key `owner-wait:<task>`); the 09:00 digest says what still waits on them. A report is never a wake of the holder. A `report` on a task with no parent is the run's reply there.

## Loop guards

- Guards the loop keeps: a run that makes no progress for 35 minutes fails with its reason (`src/sandbox/stall.ts`, `stallJudge` and `WINDOW_MS`, applied by the box reconciler in `src/sandbox/reconcile.ts`: progress is a finished step or output from a call still running, and a shell command repeated with the same result counts once); an agent sends at most 5 notices about one task since the owner last wrote there, a decision excepted (`src/notify/brake.ts`, applied to the `notify` core tool and a module's `notify`); the github connection's review, reply and comment posts have the instance's hosts, home paths and addresses taken out before signing and refuse any left (`core/sdk/src/instance-details.ts`, used by `core/modules/github/src/writes.ts`: a module that posts to a public thread calls the same helpers); an agent's Activity leaves out the runs of a routine that found nothing (`QUIET_RUN_EVENT` in `src/board/reads/agents.ts`); a run's `task_comment` on its own task (without `note`) is part of the run's one reply, posted when it ends (`src/loop/tools/tasks.ts`); a hand-back or reassignment of that task posts them first (`src/loop/codex-tools.ts`).
- Machinery ends: a box the launcher saw killed for memory (`oom` in `src/sandbox/decide.ts`) ends like a lost box, code `lost`, and its item resumes by itself; a second memory kill of the item in a row parks it saying it ran out of memory (`src/loop/codex-body.ts`). Any run that ends after it asked to close its task keeps that close (`src/loop/codex-outcome.ts`). An attempt the machinery ended (code `lost` or `fault`) keeps its row, code and why but is no failure of the agent's: `AGENT_FAILED` and `AGENT_ENDED` (`src/kinds/sql.ts`) are the one rule fleet_status's failing agents and routines, the Steward's health flags, the Board's failure counts and the upgrade-problem check read.

## Phone approvals

- Phone approvals: every decision the core opens is announced as a `decision` notice (`announce` in `src/writes/record.ts`) holding only who asks for what; only the core's own notice names its decision (`AgentNotice` can't). The notice queue hands a channel the request too (`decisionText` in `src/notify`: the reviewer's reason, the arguments, the account and what each vendor request does, or a pointer to the Board when it won't fit) and the card's write, plus the decision's id and digest while it is pending, whole and covered by `push_decide` (`phoneDecides`). The Board's worker draws its own Approve and Reject. Turning notifications on (`POST /api/push`) pairs the browser as a device: the worker keeps the key in IndexedDB and sends a tap to `POST /api/decisions/:id` in the `x-aidenhq-device` header with the digest and the text it showed, which must be the kernel's own `decisionText` for that decision. Removing or re-keying a push device revokes its old key in SQL (`core.revoke_push_device` triggers on `core.push_subscriptions`); a key recovery (`rekey`) never re-enrolls a removed device.

## Agent teams

- Agent teams (the core setting `teams`): each member is an agent copied from its team's template (`core.agents.template`,
  written by `syncTeams` in `src/modhost/declarations.ts` when the template's module publishes and when the setting saves).
  A task created for or assigned to the template goes to one member (`routeTo` in `src/work/teams.ts`: repo, then
  continuity on the parent or the repo, then load), with the decision as a notice on it; its own chat and standing routine
  tasks stay its own. With no enabled member the task stays on the address, quiet, with a "Blocked: no member of team X can take this task"
  notice, and the requester is told (`tellRequester`); a router-placed task (`core.team_routes`) that never ran and waits on a busy member
  moves to a free member that scores strictly higher (`rebalance` in `src/work/rebalance.ts`, from the scheduler's due pass).

## Dispatch rules

- Dispatch rules the loop keeps (`src/work/decide.ts`, `src/work/tasks.ts`): an agent's comment starts work only for the
  task's own asker or a fleet overseer (the settler, or the lead nobody manages that others report to; `mayStartWork`), any other agent is told once
  whom to ask (a notice), and a task handed to its agent with no description and nothing said on it starts nothing: the owner's gets one "what would
  you like me to do" notice, an agent's tells its asker (`greetEmpty`). Chats, held inputs and explicit inputs are exempt.

## Incidents

- Incidents (`src/work/incidents.ts`): one raise/resolve lifecycle for every producer, on existing records. `raiseIncident(w, producer, { cause, episode, title, body, to?, severity?, facts? })` files one task per open cause for the
  responsible agent (`to` while it is on, else the fleet's settler, else the chief of staff, else the owner), marked `incident:<producer>|<cause>` and `incident-of:<producer>`; a replay of an episode
  (receipt `incident:<producer>|<cause>|<episode>` in `core.effects`) is nothing, a new episode while open is one notice line (wakes no one), and after a close a new task naming the last.
  `critical` also pages the owner once per episode. The task's own record (`incident-task:<task>`) holds the newest episode: `resolveIncident(w, producer, { cause, episode, evidence })` closes the task
  only for that episode and only on the recovery its producer observed (absence is never passed in); `openIncidents` lists a producer's open ones. Core producers: the updater's alert spool
  (`core:updater`: an entry with `cause`/`episode` is raised, kind `resolved` resolves; `/status?incidents=1` lists those only to a kernel that asks), the CI runners (`core:runners`), the model canary
  (`core:canary`). Modules call `incident.raise|resolve|open` (producer: the module; a third-party module's `critical` pages no one) and `module.health` (`degraded` raises its `health` incident beside
  `core.module_health`; `ok` needs `evidence` of the success it observed and resolves it). A service stopped for 5 minutes (the updater's health loop, `composeServices`) is `service:<name>`
  (critical for a core service), resolved when the listing shows it running.
