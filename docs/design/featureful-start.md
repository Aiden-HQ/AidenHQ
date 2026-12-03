# Featureful start: a new install runs what its connections allow

A new install starts working on day one. Every routine and heartbeat is created as its module declares. A routine that
needs a connection waits until that connection is ready, and then starts by itself. Nothing runs empty or fails for want of
a sign-in. The owner turns anything off with the controls that already exist.

## 1. A routine runs once what it needs is connected

- **Declared on the routine.** `needs: [<connection>, ...]` in module.yaml lists the connections a routine's schedules wait
  for (docs/configuration.md, Routines). It is declared, not derived: an agent's grants are broader than any one routine's
  work (Aiden is granted most connections, yet the daily brief runs with none). Compile checks the names and warns about a
  connection that isn't installed (the routine waits until it is).
- **Ready.** The connection's `/healthz` answers `ok`. It waits on `state: "missing"` (not connected or not installed; the same
  signal the apply's live agent check reads) or `state: "empty"` (connected, nothing to work on yet: apps-mcp before the
  owner's first app; a module's own, like the warehouse, doesn't count). Any other answer (unreachable, a failure) is no verdict and changes nothing. An expired sign-in is ready, not a wait (it was signed in once):
  the run's failing call records the need, and the owner's digest names it (connection-state.ts).
- **The gate is the schedule trigger.** Paperclip's scheduler files a run's task itself, before the kernel's wake inbox sees
  it, so a gate there would leave a cancelled task per skipped tick. Instead the kernel (`kernel/src/routine-needs.ts`) alone
  owns `enabled` on the compiled schedule triggers of a routine with `needs`: off while it waits, on once everything it needs
  is ready. A waiting tick makes no task. Paperclip moves a schedule to its next tick from now on any update, so the routine starts at its next tick, not with a
  catch-up of the ticks it waited. Setup creates those triggers off and never turns them back on; the owner's pause stays the
  routine's status. The kernel checks at start, every 10 minutes and on the board's Connect.
- **Event and webhook routines need no gate.** With the source unconnected, no event or webhook arrives (Intake's Slack
  triage gets no batch until Slack is connected).
- **The module page** shows a waiting routine as "Waits for <connection>".

Declared today: Meetings and Aria wait for Google, the Maintainer for GitHub, Intake's Primer digest for Primer, Open Loops
for Slack and Google, and the Red Teamer's passes for the first app. A module's own service (Ship, the Maintainer's issue
watcher) idles on its own without its connection; heartbeats only look and nudge, on the cheap model.

## 2. On by default

- Fleet Steward checks, digests and its detector's check tasks run from day one.
- Security scans run; the Red Teamer waits for an app (above).
- The Maintainer triages each new issue of a repo the owner adds (`triage` defaults to `new`, kernel/sdk/src/maintained-repos.ts).
- **Aiden's first brief** runs once the owner finishes onboarding (Get started's finish, or `finish_onboarding`): the
  `daily-brief` routine declares `after_setup: true`, and the board runs it once through Paperclip's `/run` with a fixed key.
  It reports what runs and what each unconnected connection would add, each with its off control (the routine's Pause on its
  module page, or asking Aiden). It runs again the first time Google connects (`after_connect`), then on its schedule.

## 3. The install's spend limit

A new install gets the defaults: `spend_day_usd` 50 (the owner's day) and `spend_month_usd` 1000 (the owner's calendar month), and
`task_usd` 20 per task. These are the one spend limit.

- Compile writes the limits into `config/gateway.json` (`install_day_usd`, `install_month_usd`).
- The gateway counts them in the same transaction as every other check (`reserve`), for every model call: agents,
  Engineer jobs, check jobs, the AI reviewer, completion checks, the source writers, the board's side chat and CI review. Spent is
  the ledger's sum for the period (settled and in flight).
- Past either, a call gets `402 cap_reached` (worded so Paperclip doesn't retry it) and the owner is told once per limit,
  period and value through the kernel's notify path (no card). The owner changes the setting in Settings.
- Past `task_usd`, that task's calls get 402 and the delegator is told once. Admission holds new jobs on such a task, and on
  every task while the install's limit is used up (reason `spend_cap`).
- The board header shows today's spend against the day limit ("$3.20 / $50 today", linking to Costs), read from the gateway
  (`GET /v1/spend/summary`).
- `ops/setup.sh` mints the OpenRouter key with no limit of its own, and the model page says AidenHQ stops at the day limit
  whatever the key allows. A key from OpenRouter Connect (PKCE) has the limit OpenRouter's own page sets.

## 4. Existing installs

An install that ran with the removed `quiet_start: on` still has it in instance.yaml. Compile ignores it with a note.
Setup resumes, once, each routine quiet start paused that nobody touched since (`resumeQuietStart`, scripts/paperclip-diff.ts):
compiled active, scheduled or event-driven, paused now, and every revision Paperclip keeps of it paused. A routine the owner
or an agent paused was active in some revision, so it stays paused. A routine with `needs` has its schedules turned off
first, for the kernel to turn on; any other has its schedules updated first, which moves each to its next tick (no catch-up). A marker
(`config/grants/quiet-start-resumed`) records that it finished; until then each apply that reaches setup runs it again. Heartbeats need no resume: compile now creates their routines.

Follow-up: the step can't retire itself, because an install may upgrade from any older release. Delete `resumeQuietStart`
and its `DROPPED_SETTINGS` entry in compile once every install has applied a release that carries it.

## New installs

Every routine is created active. Those with `needs` wait for their connection and start at their next tick once it is
connected; the rest run on schedule. Aiden's first brief runs when the owner finishes onboarding. An owner's own module
declares `needs` the same way.
