# The fleet's settler and owner calls

The agent that settles fleet incidents, and the owner-call gate. Paths are relative to `core/` unless they start with `core/`, `docs/` or `scripts/`. The index is `core/AGENTS.md`.
- The fleet's settler: the one agent of the module declaring `provides: [fleet_ops]` (the Fleet Steward, `core/modules/fleet-steward/`)
  gets `core.agents.settler`. A question or failure nobody nearer answers (its delegator gone, or a schedule's or the system's
  task) goes to it (`src/work/requester.ts`), a subscriber's `create_task` with `prefer: fleet_ops` files for it (the named agent while none is on), and so does an
  incident with no other agent named (`src/work/incidents.ts`), and it is offered `core.fleet_status` (`src/work/fleet.ts`; its `agent` review is the
  settler's alone; its `deploy` is the updater's live status, `deployPort` in `src/lifecycle/updater-client.ts`; its `lost_connections` are the optional extras (`core.connections.optional`, from the manifest's `optional: true`) that worked and stopped while an agent holds a tool of one: these, an outage, and a failed write stay with the fleet, while a secret map with no entry (such as `slack_app`) is not listed, since it may never have been set up: an entry that worked and was lost carries a verified `reconnect`/`reinstall` owner action in its module's health and is the owner's to repair on the module page, and a short-lived one nobody holds, Slack's 12-hour setup token, is no row; `degraded_modules` carries that structured `connection` and `owner_action` beside the module's words) and may `task_assign` any open agent task (with
  `comment`, and `unblock` to drop its blockers). Granted `core.fleet_operate` (`src/runtime/fleet-ops.ts`), the settler stops a
  task's live run (the task stays open), restarts one of the modules' own compose services through the updater's `GET /services` and `POST /restart` (under its
  lock), starts a module subscription that stopped behind a retention gap again (`resync_events`), or pauses and resumes one source account's scheduled passes (`paused_until`, with a required expiry of at most 24 hours): a destructive write the AI reviewer reads,
  checked for the settler at prepare and again at execute. Rollback is no op: a failed update rolls back by itself and a
  healthy release is never downgraded. Fleet work (`fleetWork`: the settler's run, a task it holds or filed, or any task under
  one, at any depth, short of the owner's own task) reaches the owner only as a typed owner call (`owner` on `ask`, `task_handoff`, `notify` and `task_create` for a task on the owner's board, one gate:
  `ownerGate` in `src/work/owner-call.ts`), checked against live state when sent: `access` (the connection is not connected and no page on its
  `connection:<name>` subject is queued or delivered since it last worked or within a day, reports the named need, or the named write the vendor failed is still its latest word: no later success on that repository
  and no release settled since; an optional connection passes only for an in-use secret map whose open module-health incident names its `reconnect`/`reinstall` owner action, and never for an outage or failed write), `limit` (`task_usd` with the capped `task`, which must really be near its cap; the day and month limits page the owner from the core), `grant
  {connection, tool}` ("no agent can": always refused with the way that is not the owner's hands: the agents that hold the
  tool, a grant proposed through `core.change_authority`, or a product gap to file) or, on an
  alert with no answers, `product_bug` (a product-bug link the fleet cannot file: the sender holds `github_issue_link` and
  not `github_product_issue`, and GitHub is not connected or no enabled non-internal agent holds `github_product_issue`) or
  `security` with its `signal` (`secret_exposed`, `outside_grants`); one-tap answers count as a
  decision. Without one, a question goes to the settler
  (`questionRoute` in `src/work/requester.ts`) and the settler's own is refused, so it decides and acts; a dropped call is
  logged. The digest says each line once and leaves out a line whose subject (`connection:<name>[:<need>]`) a delivered alert
  already told. Every run carries the owner's decisions (`ownerDecisionsBlock` in `src/kinds`: the profile's "Owner decisions" lines, the newest kept past 6,000 characters), and `core.owner_profile` reads the whole profile.
