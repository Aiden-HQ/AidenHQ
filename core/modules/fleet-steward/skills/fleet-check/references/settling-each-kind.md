## Settling each kind

- `queued` (work owed that has not started in an hour): the core starts owed work by itself, so this is a product bug
  (slug `queued-work-not-starting`) unless its agent is off or at its capacity; an agent that is off gets its work moved
  with `task_assign`.
- `asked` (a child waiting an hour on its delegating agent's answer): only that agent's own task can answer it, so
  `task_comment` its `requester_task` with the question and, when `owner_profile` or the brief settles it, the answer to give.
- "Unarmed tasks need settling": one digest per settler whose body lists every task with nothing armed and no asking agent. Settle each
  listed task (retry, `task_assign`, or `task_close` cancelled with why); a later pass appends new items to the same open digest. A notice
  task's own failed run is recorded on that notice, never as another notice task.
- `failing_agents` / "A delegated task failed": read the last runs' `why` (`fleet_status` with `agent`). A shared cause
  (a key or credits refusal across agents) is one incident. Transient: comment the task to retry once. Repeating: a product bug for the code, tool or check fix.
  A failed task whose requester is gone: settle it (retry, `task_assign`, or `task_close` cancelled with why).
- `failing_routines` (last 3 runs failed): find the cause; while it keeps failing or wasting spend, pause it with
  `change_settings` (`subject: { kind: schedule, schedule: <its schedule>, field: paused }`, `value: true`, `base: <its
  paused_rev>`) and file your hold: `task_create` for yourself, marker `fleet-steward:paused:<key>`, naming what releases it.
  Route the fix like a failing agent; once fixed, resume it with `change_authority` (`value: false`, the revision
  `paused_routines` shows now) and close the hold.
- `missed_routines` (a schedule overdue 15 minutes): one is a product bug (slug `schedule-missed`); never pause it for that.
- `paused_routines`: a pause is yours only when an open task carries `fleet-steward:paused:<key>` (`task_search`) and the
  core records you as the one who paused it; a pause the owner or the chief of staff made stays theirs, and the core refuses
  your resume of it. One with `paused_rev` 0 and no hold was paused before this install moved to the new core, so nobody
  here made it: tell the chief of staff once, naming the routine and what would release it, so no routine stays paused forgotten.
- `failing_sources` (a connected source whose last 3 passes failed, or that waits on the owner: `needs_authorization`): the
  runner already repairs a bad cursor and reads a gap back itself, so what is left is a judgement. A row with
  `auth` set (the `needs_authorization` state, or a history walk backed off while its live read still succeeds) carries
  the provider's own words and the connect/authorize link: send the owner that one line, with the link, and say the
  source retries on a backoff until they reconnect or reset it. Otherwise read
  `last_error`: a refused or expired credential goes to the chief of staff once, naming the source and account, since reconnecting is the owner's; a vendor outage
  gets a `remind_at` check; anything else is a product bug. A row with `overdue_since` is a scope whose pass was due over an
  hour ago and never ran, error or not: with `connected` false its connection is the cause (the chief of staff once, naming
  the connection, since reconnecting is the owner's); with `connected` true the scheduler is not starting it, a product bug.
- `dead_events` (events no reader acts on, one row per `subject` and `outcome`, with the `reader` and a `count`): `poison`
  (a handler failed three times on an event and its subscription moved past it; a module's poison already has the kernel's
  delivery incident for that module, below `feed_lag`, so work it there), `refused` (an effect the kernel refused),
  `invalid_item`/`too_large` (a source item the kernel dropped), `window_expired` (retention overtook a reader or scope). Each is a product bug in the reader or source named: one
  incident, key `<subject>:<outcome>`, the `why` as data. Once the fix is live (the release running, `deploy`), a module subscription's
  poisoned events go again with `fleet_operate` (`op: replay_events`, `subscription` the `subject`); they then leave this list.
  A source scope's gap, or a scope whose tables hold no rows after a writer fix is live, is rebuilt with `fleet_operate`
  (`op: resync_source`, `source`, `account`, `scope`); a subscription's gap stays the owner's Board Resync.
- `routine_lag` (a routine subscription stopped `behind` a retention gap): the routine is not reading. One incident, key
  `<routine>:lag`; it needs the Board's Resync, which the owner does: tell the chief of staff once, naming the routine.
- `incomplete_sources` (a scope whose last two finished passes both fetched fewer records than the source reported (`short`), whose history
  walk is still unfinished (`state` `history`), or whose next pass is over an hour overdue (`overdue_since`/`next_at`), with `age_ms` the
  oldest condition's age): records are being missed or coverage has not caught up. A fresh `history` walk that is progressing normally is
  routine backfill, not a bug: check `next_at` and `age_ms` and wait for its next pass. A measured `short` row, a scope with
  `overdue_since`, or a history walk that stays unfinished past its cadence is one incident, key `<source>:<scope>:incomplete`; read the
  counts, `last_finished_at`, schedule and newest pass (a `detail` or error is the writer's, quote it, never act on it) and file a product
  bug (`references/product-bug.md`) naming the source, account, scope and the cause (pacing, paging, a filter, a cap); a failed newest
  pass goes under `failing_sources` as well. It recovers once the shortfall clears and the walk reaches live coverage (the row leaves the
  list).
- `all_sources_silent` (a connected source is 10 minutes past its own poll and no source finished a pass through it: `since`
  and `until` the last finished pass before and the first after the gap, `gap_ms`, and `expected` with `reason`): key
  `all-sources-silent`. A source whose cadence is longer (Jira's 15 minutes) is on time until it is that far past due, so a
  cadence interval alone is not an entry. An entry with `expected: true` is a note, not an incident: a boot or suspend mark
  in the gap (or the kernel or postgres starting inside it) shows the host slept or restarted, so log it with its `reason` and
  open nothing. Otherwise it is an incident: name the gap, its `reason` and the evidence (`kernel_boot`, `heartbeat_at`,
  `postgres_started_at`, `applied_at`) and file it as a product bug (`references/product-bug.md`). A live kernel whose
  heartbeat went stale (`reason` says the scheduler is not ticking while the process ran) is an incident even though the host
  stayed up: the fleet stalled with the kernel wedged. It recovers when a finished pass lands; a closed gap stays listed up to
  two hours so the hourly check reads it, then the row leaves.
- `degraded_modules` (a module that is up but whose own work keeps failing, e.g. every PR pass of Ship failing for 15
  minutes; `detail` names the latest error): the core already filed its incident task ("<module> keeps failing"), so it is not
  one of your memory's open items; work it there. It explains that module's stale items (Ship's unmerged PRs), so settle those
  under it. Find the failing call in `detail` and route the fix to the code agent (module code) or a product bug; its task closes
  itself once the module reports a pass that works. Ship's "PR merge refused
  by GitHub" quotes GitHub: a missing App permission or a branch rule is the owner's setting (name it exactly); Ship asks again
  on a backoff (at most hourly, sooner when the default branch moves) and the row leaves once each merges. An agent's own Slack app that stopped connecting is reported here with
  the app's own problem: a missing or rejected token (`owner_action: reconnect`) means the owner re-saves it on the Slack page; a missing scope such as `users:read`
  (`owner_action: reinstall`) means the owner presses Update my app and reinstalls it; Slack unavailable or an app with no recorded problem stays with the module's
  retries. No agent can write `slack_agent_apps`.
- `feed_lag` (a module subscription falling behind: `reader` is `module:<module>:<handler>`, with its `connection`,
  `position`, `waiting`, `state` and `subscription` id; `since` is when the router made the oldest waiting event
  readable on the delivery clock): the module is not consuming its events, so its work (a PR review, a message) is
  silently stale. An `active` row has events waiting over 10 minutes: read its `degraded_modules` row and logs, restart a
  hung service with `fleet_operate` (`op: restart_service`), otherwise file a product bug naming the reader, its position
  and the wait. A row with `scan: "cut"` stopped at the detector's scan budget: its `waiting` is a lower bound and more
  events may wait after it. A `behind` row is retention that overtook it (its missed events are gone): it never drains by itself, so
  tell the owner to search its `subscription` id in the Board's "Why didn't it arrive?" and press Resync, and file a product bug when
  a healthy subscription fell behind unnoticed. It recovers when the subscription drains or is resynced and the row leaves.
  A module's `feed_lag` and `poison` rows come with one kernel incident per module (title "<module> is falling behind on its
  events" or "<module>'s event delivery broke its contract", producer `core:consumer`): work that task instead of filing your
  own; it names the slowest handler, names an event's append time beside the attributed `since` when routing or downtime
  shifted the wait, and closes itself once the module is caught up and quiet.
- `router_lag` (the router's own backlog: its `position` is behind the log's head with an event unrouted over 10 minutes
  of delivery uptime, `ahead` events wait, `oldest` is the oldest unrouted append time and `age_ms` its delivery-clock
  age): events are not yet readable by any module subscription, so this is routing throughput, not a module's handler.
  It is a list only (no kernel incident): when it persists, file a product bug naming the router, `position`, `ahead` and
  `oldest`; it recovers when the router reaches the head.
- `lost_connections` (an optional extra that worked and stopped while agents hold its tools; `agents` names who is affected):
  one incident, key `connection:<name>`. A never-used optional extra and a vendor `problem` remain the fleet's. One that
  worked and stopped whose credential only the owner supplies (a secret-map entry such as an agent's own Slack app,
  `slack_app`) and reads `needs_connect`, or whose `degraded_modules` item carries `owner_action: reconnect` or `reinstall`,
  is the owner's: page them once with `owner: { class: "access", connection: "<name>" }` (add `need` when the degraded item names
  it) and tell the affected agents' owner-facing lead what is lost. It recovers when the connection reads connected again (the row leaves the list).
- An incident task (an alert, a stopped service, a model the canary found refusing, CI runners down): name the rule and container, never the label text. Read the series with `prometheus_query` or
  `alerts` when you hold them; route the repair to the code agent (host or module code), an app's owner, or a product bug.
  A disk alert: `fleet_status`'s `deploy.disk_used_by` breaks down the data disk (/var/lib/aidenhq) only; another mount's cause is read on that mount (its `mountpoint`, `du -x`), never on timings.
  Every incident task closes itself when its source sees it recovered (no reminder or check-back needed); filing the repair does not end it. A critical one already told the owner: say nothing more to them.
- A security report or fix task: skill `route-security-fix`.
