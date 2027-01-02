# Product telemetry

Installs report allowlisted health, update and usage events to `https://telemetry.aidenhq.ai/v1/batch`. This page says what
they send, how to turn it off, and what the receiver keeps. What an install may send is the contract in `core/src/kinds/telemetry.ts`: strict objects of
enums, numbers, booleans and bounded patterns, so no free text, names, URLs or secrets can be sent. Each kind names its allowed
producers (the updater, the kernel, or both).

## The producers

- **The updater** (`core/src/updater/telemetry.ts`) owns the random install id (`/var/lib/aidenhq/updater/telemetry.json`, re-rolled
  when the machine id changes, so a cloned host is a new install and drops what it copied). It journals `update.outcome` at each
  run's settlement and at the installer's failures, plus one `host.daily` and one `host.health` an hour (`telemetry-host.ts`: disk
  free and its 24 h forecast from the disk job, its own kernel `/live` probe, an update in flight and whether it is overdue,
  AidenHQ's containers by role, host OOM kills), one `host.usage` an hour (below), and an `upgrade.problem` (check `box_network`) when its probe after an install or
  update finds the launcher's listeners unreachable from the box network or the kernel, and sends them itself outside the update lock. It lists
  the `telemetry` capability and `telemetry` (id, opt-out, host facts) on `GET /status`.
- **AidenHQ's own CPU and memory** (`host.usage`, `core/src/updater/telemetry-usage.ts`), read with `host.health`: numbers only,
  never the whole system's use. Per role: `postgres`, `kernel`, `caddy`, `launcher`, `gate`, `front`, `module` (every module
  service), `app`, `agent` (session and check boxes), `job` (module jobs and security scans), `runner` (CI runners), `claude`
  (the Claude plan's standing box), `updater` (its unit) and `docker` (dockerd and containerd: also image builds and pulls, and
  their work for any container AidenHQ did not start). A role with nothing running or finished is absent.
  - `cpu_cores`: the average over `window_s`, the time since the previous reading (about an hour), from cgroup v2's cumulative
    counters. A container that ended in between counts through the line systemd logs for it, attributed by the launcher's
    `launcher: ended` line or by the previous reading. Missed: a finished container that used under about a second of CPU (systemd
    logs none), one that started and ended while the launcher was not running, and short helpers that are not boxes (a
    package-cache trim, a vault read, a migration).
  - `mem_bytes`: held at the reading by what is running then, `memory.current` less inactive file cache (as `docker stats`
    counts). It includes shared memory (Postgres's buffers), kernel memory and recently used file cache; it is not an hour's
    average or peak.
  - `agent_boxes`: session and check boxes that ran at any time in the window; 0 marks an idle hour.
  - `vcpus` and `mem_total_bytes`: the machine's size (on a Mac, the Lima VM's).
  - A value that can't be read is null, never 0. CPU and `agent_boxes` are null on the first reading, after a reboot, a gap over
    two hours or telemetry turned back on, and when the journal can't be read. No event goes out when Docker doesn't answer.
  - Container readings assume Docker's systemd cgroup driver (the default on the supported hosts); under `cgroupfs` they are
    null.
  - A hosted (Kubernetes) install has no updater and sends none.
- **The kernel** (`core/src/lifecycle/telemetry.ts`) pages the event log (`connection.status` transitions and `upgrade.problem`)
  with one acknowledged cursor (`core.telemetry`) and adds `usage.daily` for each closed UTC day. Each UTC hour the kernel also logs one
  `telemetry.hour` row (`telemetry-health.ts`, and a partial one when it stops), sent from the same page as `error.fingerprint`
  (kernel errors from `log("error")` and the Board's browser errors via `POST /api/telemetry/board-error`: a known class name, a
  fixed-list code and frames of files this release shipped, never a message) and `kernel.liveness` (scheduler steps and event-loop lag
  as latency buckets, the longest due wake, dead events, feeds by source, database and largest table sizes, and the two counts
  below). An hour that began before a
  consent boundary is never sent. The updater's `host.health` never stands in for the kernel's own liveness. It sends only while the
  updater's `telemetry` says on and the `telemetry` setting is not `off`; an install with no updater sends nothing.
  - `slept_s` and `down_s`: seconds the host slept, and seconds no kernel ran, from the gaps the kernel's heartbeat records.
    Each gap counts whole in the hour it ended.
  - `feeds`: `poll_late_s` is how long past its planned time a source's latest poll is (none due: null). Finished histories and
    scopes waiting for a sign-in are left out, so a large value is a stuck feed. `poll_age_s` is its older form, now null.
  - `refreshes`: saved sign-ins renewed with the vendor, per connection: renewed, no usable answer, or refused with one of a fixed
    list of codes. The Claude plan renews its own, so it is not here.
  - `listen_ends`: push listeners that ended unasked in the hour, by source (official name or `custom`) and how:
    `worker_restarted`, `lease` (another runtime took it), `timeout`, `replaced` or `failed`. A kernel stop, a disconnect, a
    module switched off and a listen that returns cleanly are not counted. A partial hour (a restart) carries no liveness.
  - `update_blocked`: the release the automatic update is not starting and why (`manual_upgrade`, `review_refused`,
    `updater_refused`, `retry_requires_owner`), as last seen in that hour; `refused_as` is the review's own code
    for a refusal. Waiting for the night window is not a block.
- **Connections** (`connection.transition`): what moved (`scope`: the connection, one of its `account`s, an agent's own `app`, or a
  `need` such as an organization's sign-on), from what to what, and why as a code. The end of an outage also says:
  - `by`: a `person` who signed in, or `itself` (a refresh, a retry, a check), as the action recorded it. Absent for
    a need, and for an app mended at the vendor: nothing here saw who did it.
  - `how`, with `itself`: a `check` the kernel made, the next real `call`, or its `module` loading again.
  - `signin`: `first` or `again`, on every sign-in a person finished. One from `connected` replaced a sign-in that still worked.
  - `cause`: why it was down. `release_changed`, `scopes_added`, `app_outdated`, `module_refused` and `module_down` are AidenHQ's doing, not the
    vendor's or the person's.
  - `down_s`: how long it was down.

  A connection that stops says `worked`: whether it ever had. One nobody signed in to is set-up, not a lost connection.
- **Runs, model calls, tool calls and setup** (`core/src/lifecycle/telemetry-runs.ts`, on the page with the daily counts): per
  closed UTC hour (sent two hours after it closes, so model calls are settled and priced; the last 48 hours at most),
  `run.hourly` by agent role, harness, provider, model, end code and failure `cause` (`runCause`: from the end code and the model gateway's last call for the attempt, never from text: `model_auth`, `model_credit`, `model_rate`, `model_error`, `model_output`, `spend_limit`, `box_start`, `tools_unreachable`, `stalled`, `timeout`, `harness_exit`, `other`; null for a run that finished); `model.hourly`, the spend ledger's one rollup (calls, tokens, cached tokens, cost) by agent role, provider, model,
  outcome and HTTP status; `tool.hourly` by connection and access with failures by class. Latencies, durations and steps are
  counts in fixed buckets (`MS_BUCKETS`, `S_BUCKETS`, `STEP_BUCKETS`), so the receiver merges any hours and installs. A run's end
  code and a tool call's failure class are literals recorded where they happened (`core.attempts.outcome.code`,
  `core.tool_calls.failure`). An `error.fingerprint` also carries the HTTP `status` the error or its cause had, when it had one (a number, never its text), and the `source` whose call failed (an official name or `custom`). The updater's `host_kind` is `server`, `mac-vm`, or `test` (a release-graduation install: the harness sets `AIDENHQ_HOST_KIND=test`; the receiver keeps those out of user counts). A model goes as the gateway used it (an id the vendor billed a generation for, or a catalog lists), an alias without its `~`; anything else, or an id of other than plain id characters, is `other`; an agent only by the key an
  official module ships (else `custom`). `tool.hourly` also names up to ten failing tools (`failed_tools`: the shipped
  tool name and its failures), for the kernel's and official modules' tools only. `setup.milestone` goes once per milestone (onboarded, first model call, first
  connection, first finished run) with the seconds from the install's first start; an install already past one when it updated
  never sends it. A consent boundary skips the whole hour it fell in, and a run that began before it. A model call records the
  provider that served it.
- **Daily rollups** (`core/src/lifecycle/telemetry-work.ts`), sent with `usage.daily` for each closed UTC day: `owner.daily`
  (asks and approval cards with wait-time buckets, how they were answered and the share unanswered after 15 minutes; notice
  delivery by kind; chat turns to first reply by channel, with the reply's delivery), `work.daily` (reopens by who, write
  outcomes, reviewer blocks and owner overrides, held and routed writes, routine slots filed late or skipped by a fixed code,
  and with the newest day a snapshot of stranded work and unpriced model calls) and `apps.daily` (with the apps platform: the
  deploy funnel to first healthy serve, failures by kind, outages and time to recovery). `usage.daily` also counts the modules
  turned on that day by tier, and the recipes among them; it no longer carries `spend_band` (spend is `model.hourly`), which the contract still accepts from older releases. Each episode counts in the day it settled; joins are made on the
  install, and only codes, counts and bucketed times leave. `owner.daily` also counts:
  - `summons`: `acknowledged` is the summonses the kernel put a reaction on, on every source that records one (a source with
    no reaction, such as mail, is not counted), counted in the day they were opened once a full day has passed (the day
    before the one reported). `unconfirmed_24h` is those with no delivered message by the agent to that conversation within a
    day, no delivered reply notice on the task, and no chosen silence (the agent's last run ended done having said nothing on
    the task and having tried to send nothing to the conversation). A message counts by when it was delivered. Two cases read as unconfirmed although nothing is missing: an answer sent some other way, and a silent run that
    closed its task with a note.
  - `pages`: alerts and decision notices delivered that day, by cause (`spend_limit`, `provider`, `task_failed`, `incident`,
    `connection`, `update`, `write`, `agent`, `other`).
  - `queued_over_24h`: alerts, decisions and reports still queued after a day; with the newest day only.
  `work.daily` also counts `stops`: work whose run failed and that ended that day, `itself` (a resume, an automatic retry, an agent)
  or by a `person` who pressed Retry (`retried`), wrote on the stopped task (`continued`) or closed it, with how long it took in
  buckets. `silent` is how many of `itself` an automatic retry finished before anyone was told, by which try; `told` is how many the
  owner was told of. `open` is the tasks stopped now; they are never counted as ended.
- **Off**: the setting (Settings › Privacy), or `DO_NOT_TRACK=1` / `AIDENHQ_TELEMETRY=off` on the server. An environment opt-out
  seen by any updater process (the `update` command records it before its unit starts) is recorded in `telemetry.json` and stays
  until `AIDENHQ_TELEMETRY=on`. The setting's value is the owner's latest saved word, whatever became of its host apply (a failed
  apply never rolls it back), pushed with when it was said: the updater takes only a newer word, so a restored database never
  turns it back on. Off drops what is waiting and moves both cursors past it, so nothing from an off period is sent later.
- Each answer's receipt (`{accepted, rejected}`) decides: refused events are counted lost and said in the next gap, never resent.
- Names: an official module's or connection's shipped name only (underscores sent as `-`); a local, third-party or owner-added
  one is `custom` or `local`. The owner email is sent only when the `owner_email` setting is exactly at polygon.technology.
- Settings › Privacy shows the kernel's next batch exactly as it would go ("What we send"); the updater's outcomes are not in it.
- **The Board** (`core/web/src/board-health.ts`) times a fixed catalogue of actions (`BOARD_ACTIONS` in the contract: Home and a
  task loading, search, creating, commenting on and closing a task, sending a chat message, deciding an approval, connecting a
  connection, saving a setting), each as outcome counts (`ok`, `refused`, `failed`, `no_answer`) and latency buckets
  (`LATENCY_MS`), plus the seconds it was visible, the seconds of those it ran on the polling fallback, and live-stream resets
  and drops. A tab posts its counts to its kernel at most once a minute; the kernel (`core/src/lifecycle/telemetry-board.ts`)
  maps any name outside the catalogue to `other`, adds them up per UTC hour in memory while telemetry is on (the setting, and the exporter's last pass found the server's
  opt-out clear; nothing is counted before that first pass), and logs each closed
  hour (and the part hour on stop) as one `board.health` event-log entry, which the kernel exporter sends with `at` = the hour's
  start. Entries for one hour add up. Each post says how long ago its counts began: one begun before the exporter's last consent
  boundary (`core.telemetry.cut_at`), or held over an hour, is dropped, and the exporter drops an entry begun before the
  boundary, so nothing counted while telemetry was off goes out. No page, URL, id or text is counted.
- **Report a problem** (Settings › Privacy, `#/settings/privacy?report`, also in Help and the command palette): the owner's
  optional note, then the exact bundle the kernel built (`core/src/lifecycle/telemetry-report.ts`, the contract's `Report`:
  release, host facts, each connection's status and last reason by official name, the update phase and failed step, a liveness
  snapshot, the install id and the Polygon owner email), then Send. The kernel holds the built bundle for 15 minutes and Send
  sends that one (never one rebuilt or returned by the browser) to `POST /v1/report`. A report is sent by hand, so it goes
  whether or not telemetry is on; an install with no updater can't send one. The note is the only free text and is never
  logged by the kernel.

## Reading reliability

The question is how often a person has to step in to keep an install running. Each problem that ended says how: by itself, or by a
person. One still open is its own state.

- **Connections**: `connection.transition` with `to: connected`. `by: person` is a reconnect, unless it came from `connected` with no
  cause (the person chose to) or is a `first` sign-in. `by: itself` is a drop that healed.
- **Updates**: `update.outcome`. `trigger: night` needed nobody; `update_now`, `cli` and `install` are a person's.
- **Stopped work**: `work.daily` `stops`, by who ended it.
- **Restarts**: `host.health`'s kernel `restarts`, Docker's own count. The updater sends it, so a kernel that restarts in a loop still
  shows.
- **Sleep**: `slept_s` tells a host that was asleep from one that failed.

## What the receiver keeps

The receiver stores each accepted event and one receipt per batch (the host facts it reported and how many events it refused)
for 90 days, per-install daily rollups for 13 months, and each install's id with the first day it was seen, with no expiry (for
growth counts). A Polygon owner email, when sent, is kept apart, is never readable by the dashboards or the query service, and
expires 90 days after the install was last seen. The sender's IP is used only in memory, for rate limits. An install's data is
deleted on request, and its later batches are dropped.

The data is unverified: anyone can post a well-formed batch, so it informs the team and never decides whether a release is
promoted.

## Compatibility

`core/src/kinds/telemetry.ts` is the one contract, envelope `v: 1`. Event kinds are appended; an incompatible change to a kind
ships as a new kind, and the receiver keeps decoding old kinds while old releases send them. A new kind must be deployed on the
receiver before a release that sends it is cut: until then the receiver refuses those events and keeps the rest of each batch.
Every kind has a valid example for each producer allowed to send it in `core/src/kinds/telemetry-examples.ts` (a test enforces
it), and the distro's release workflow posts those examples, built from the release's own contract, to the live receiver's
dry-run endpoint before each cut and stops it on any refusal.

The receiver itself (ingest, storage, dashboards, deploy) and its runbook are in the team's private repo
`Aiden-HQ/aidenhq-telemetry`, which validates with this contract file at a pinned product commit.
