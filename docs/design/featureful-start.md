# Featureful start: a new install runs what its connections allow

A new install starts working on day one. Every routine is created as its module declares it. A routine that needs a connection
waits until that connection is ready, and then starts by itself. Nothing runs empty or fails for want of a sign-in. The owner
turns anything off with the controls that already exist.

## 1. A routine runs once what it needs is connected

- **Declared on the routine.** `needs: [<connection>, ...]` in the module's `manifest.yaml` lists the connections a routine's
  slots wait for (`core/sdk/src/manifest.ts`, `Routine`); a `name?` one is never waited on. It is declared, not derived: an
  agent's grants are broader than any one routine's work (Aiden is granted most connections, yet the daily brief runs with
  none).
- **Ready.** A connection is ready when its row in `core.connections` is `connected`.
- **The gate is the slot.** The scheduler (`core/src/work/scheduler.ts`) checks a routine's schedule row when a slot comes
  due: while the routine is paused, its agent is disabled or a connection it needs is not connected, the slot passes without a
  task and says why. A waiting tick makes no task. Catch-up covers downtime, never time the routine was turned off, so the
  routine starts at its next slot once everything it needs is ready, not with a catch-up of the slots it waited.
- **One-off runs** are owed on the schedule row and filed once ever, when the routine is eligible (not paused, its agent
  enabled, every connection it needs connected): `after_connect: <connection>` the first time that connection connects (`web` and `core`, which AidenHQ serves itself, always are),
  `after_setup: true` when the owner finishes Get started, and `trial` for a teammate's first run.

**No model yet, nothing runs.** Until a model provider has worked on the install (one connected now or once, or a call one
answered: `modelHasWorked`, `core/src/board/connections.ts`), no agent run starts, routine slots pass without a task and are
not caught up, events routines would read pass unread, and one-off runs stay owed. Work a task already carries waits and
starts within a minute of the first working model. A model that stops later pauses runs as before.

Declared today: Aria, Calendar Guard and Doc Summaries wait for Google, and the Maintainer's weekly pass for GitHub.

## 2. On by default

- **Aiden's first brief** runs once the owner finishes onboarding (Get started's finish, or `finish_onboarding`): the
  chief-of-staff module's `daily-brief` routine declares `after_setup: true`. It reports what runs and what each unconnected
  connection would add, each with its off control (the routine's Pause on its module page, or asking Aiden). It runs again the
  first time Google connects (`after_connect`), then on its schedule.

## 3. The install's spend limit

A new install gets the defaults: `spend_day_usd` 50 (the owner's day), `spend_month_usd` 1000 (the owner's calendar month) and
`task_usd` 20 per task (`core/src/settings/core-settings.ts`). These are the one spend limit, and raising them is the owner's.

- The meter (`core/src/policy/spend.ts`) counts every model call against them: agents, Engineer jobs, check jobs, the AI
  reviewer and the rest. Spent is the ledger's sum for the period (settled and in flight).
- Past the day or month limit every call is refused and the owner is told once. Past `task_usd` that task's calls are refused
  and whoever asked for the task is told.

## New installs

Routines with `needs` wait for their connection and start at their next slot once it is
connected; the rest run on schedule. Aiden's first brief runs when the owner finishes onboarding. An owner's own module
declares `needs` the same way.
