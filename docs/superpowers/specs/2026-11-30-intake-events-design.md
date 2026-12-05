# Intake events: every source, every module, at a million items a day

Status: approved by the owner (2026-11-30). Reviewed by Codex (three rounds) and a builder check. Builds on the event
router (`kernel/src/events.ts`), the GitHub change feed (`modules/github/README.md`, "The change feed"), module-filed tasks
(`kernel/src/modtasks.ts`, `POST /v1/tasks`) and the summon path (`2026-11-28-summon-agents-design.md`).

## Intent and why

On 2026-11-30 Rakesh used Google Calendar's "propose new time" on the owner's weekly 1:1 (a decline plus a counter, delivered
only as a Gmail message with an `invite.ics`). Aria, whose skill covers declines, never heard about it. Two gaps:

1. **Gmail is not an event source.** Slack, Telegram, WhatsApp and GitHub post events to the kernel's router, and any routine
   can subscribe; Gmail posts only mail sent to an agent's own address. Calendar posts nothing.
2. **Intake can only make owner tasks, on a cron.** Its inbox scan runs `*/30 8-19 * * 1-5` (work hours, 30-minute lag) and it
   never hands an item to another agent.

The owner wants the general fix, not a calendar special case: **anything Intake processes, from any source present or future,
can reach any module that wants it**, around the clock, for any user, and the system stays fast for a heavy individual: a
big-company Slack with thousands of messages an hour in their channels, a large GitHub org, busy mail. Design target:
**1,000,000 items a day** on one instance. Most of Intake's work is mechanical and runs in code; the agent sees only what needs
judgment.

## Owner decisions (2026-11-30, fixed)

1. **General, not per source.** A new source (any module that posts events) is usable by every subscriber and by Intake with
   no subscriber change.
2. **Fan-out.** Several modules may subscribe to the same items; each matching subscriber gets its own delivery.
3. **Intake is 24/7.** No work-hours cron.
4. **Scale case: one heavy individual**, 1M items a day across Slack, GitHub, mail and others. No per-user or per-tenant split.
5. **Mostly mechanical.** Intake's routine decisions run in code; agent runs are for judgment only.
6. **Simplest long-term design, flexible for future users and modules**, Codex consulted each round.
7. **Learned rules apply after AI review**, never an owner tap (see Rules).
8. **Live waking only for responsive agents.** Most agents wake on their own schedule and read everything since their last
   run; only agents that must answer fast (Aria) are woken as items arrive.

## Goals

- Rakesh's proposal reaches Aria within about a minute, any hour, and she handles it as a proposal (not a decline to cancel).
- Any module (official, local or third-party) subscribes to any source's items by declaration, within its grants, with no
  kernel or source change.
- Intake gives every item an outcome: nothing, a note on an existing task, a task for the owner, or a task for the agent whose
  description fits.
- At 1M items a day: bursts of 100–200 items a second are absorbed without stalling the kernel's other work; storage grows with
  items, not items × subscribers; agent work is bounded and its backlog visible.
- Nothing is lost or doubled silently: sources keep their place on push-back, readers acknowledge what they finished, and gaps
  are reported.

## Non-goals

- Multi-user or multi-tenant partitioning (the hosted team version). Keep identity fields extensible; build nothing for it.
- Regex filters (a bad pattern on untrusted text stalls the shared path; `contains` covers today). Add a safe-engine `regex`
  the first time a module needs one.
- Per-subscriber retention, a generic attachment store, a revision engine, a transform pipeline. Added the second time needed.
- Coordination between subscribers: each keeps its own actions idempotent.
- A Calendar API change feed (phase 3).
- Primer's daily digest routine (it digests; it does not triage a stream).

## Anti-goals

- A second delivery or matching path. Routines and code services read one log through one selector and one matcher.
- Per-item agent runs, or a Paperclip issue per incoming batch.
- Rules that send or write outside AidenHQ. Intake's rules only drop, note, route, open or close tasks.

## Approaches considered

1. **Typed kinds plus direct subscriptions only.** Cheap and fast, but a reschedule asked in plain words never reaches Aria,
   and every new need becomes a new kind in some source.
2. **Intake routes everything.** One dispatcher reads all items and assigns each by agent description. Every routed item
   costs a model call: impossible at 1M a day.
3. **One log, readers with cursors, Intake as a code-first reader (chosen).** Modules that know what they want read the log
   directly; Intake is one more reader that settles most items in code and gives the residue to its agent. Cut along the way,
   on Codex's advice: regex; a kernel "who else got it" note; matching at ingest plus at read (one matcher, at read);
   "Intake skips any kind some agent subscribes to" (a subscription is interest, not ownership). Codex also argued against
   learning rules from the agent's own repeated decisions (weak evidence); the owner kept learning, with each learned rule
   AI-reviewed before it applies.

## Design

### 1. One log, one reader contract (kernel)

Today the router writes each item to `event_log` (for code services) and once more per matching routine to `event_queue`
(60 s / 20-item batches, one Paperclip run each, a fleet-wide cap of 2,000 pending, silent overflow drop). That multiplies
writes by subscribers, runs two delivery paths, and drops under bursts.

- **One store.** Every accepted item is appended once to the event log, in its own SQLite file (`data/kernel/events.db`, WAL),
  written by an off-event-loop writer (a worker) in byte- and count-bounded transactions, so bursts never block the gateway,
  proxy or jobs. Rows hold the `SourceEvent` envelope (text clipped as today), never full payloads: `url` and `data` point back
  to the source or warehouse (`src_*`) row. Retention stays 3 days, pruned incrementally.
- **Event identity.** An event has its own `id` (unique per connection) and an `object` id (the message, thread, PR) with an
  optional `revision` or `deleted: true`, so edits, deletes and label changes are distinct events about one object.
- **One reader contract for code services and routines.** A reader is a code service (`subscribes:`) or a routine (`event:`).
  Each declares one **selector**: `connection` (a name or `*`), `resource`, `kind`, and the filter keys `author`, `label`,
  `contains`, `bot`, plus equality on flat `data` keys. A reader sees only connections and resources it is granted, checked
  at delivery against current grants; `*` means "every source within my grants". Local and third-party modules get resource
  grants from the owner like any other (today `resource: "*"` is official-only; this generalises it to "within grants").
  `event_queue`, `event_batches` and the separate service-read path are deleted.
- **One matcher, at read.** A reader pages the log from its cursor with its selector; indexes cover the selectors in use
  (`(connection, kind, seq)`, `(kind, seq)`), each page bounded by rows scanned and bytes returned, and the reader's scanned
  watermark moves past non-matches so a sparse reader never rescans. An append notifies waiting readers; there are no
  per-reader counters, so a restart recovers from cursors alone.
- **Acknowledged cursors.** A page has a scanned watermark and an acknowledged cursor. A routine run gets a fixed sequence range
  and a stable run id; a retry of that run gets the same range; the cursor advances only when the run ends successfully or has
  durably handed the items off (filed tasks). After 3 failed tries the range is skipped, recorded and reported (a poison item
  never blocks a reader). At most one run per routine is in flight; items arriving meanwhile join the next range. A range
  larger than one run can take is worked in pages by that run (it reads on until its range is done).
- **When a routine wakes (owner, 2026-11-30).** Reading and waking are separate. A routine with an `event:` selector and a
  schedule wakes **on its schedule** and reads everything its selector matched since its cursor, in pages; nothing wakes it in
  between. Only a routine that declares `wake: live` (responsive agents such as Aria) is woken when matching items arrive, at
  most one run in flight, with a short window so a burst lands in one run. A routine with a selector and no schedule is live.
  A schedule longer than the log's retention is refused at compile (its reader would gap). Code services always read live.
  Most subscribers are scheduled, which keeps runs flat however busy the sources are.
- **Where a new reader starts.** At the live tail by default (quiet start). A reader may ask for retained history (up to 3
  days). A reader that has acknowledged a page and then falls past retention shows as a gap in `GET /v1/events/readers` and
  fleet status; so does a selector or grants change, but only when the jump to the tail skipped events the new reader would
  have read, and its gap carries the count (at least the count when the scan window cut it short). Recovery beyond 3 days is
  the source's reconciliation (below), not a longer log. A reader row that only ever existed (created at the tail, never acknowledged a page) loses nothing when retention
  passes it: no gap, and `read: false` in `GET /v1/events/readers`. A row an upgrade found but could not classify (the old
  schema could not tell "never read" from "read, then fell behind") keeps its existing gap report — `unknown: true`, not
  `read: false` — until its first read or the 24-hour gap tidy, so a real legacy loss is not silenced.
- **Batch ingest and push-back.** `POST /v1/events` takes an array, committed together. When the writer is behind it answers
  `429` with `Retry-After` and commits nothing; a source keeps its checkpoint. One small source helper (shared code) does
  outbox, batching, retry, `429` and quarantine-and-report for permanently refused events; GitHub's feed already does this and
  is the model.
- **Summons keep their path.** An item with `to_agent` (summon.ts) still goes to that agent's summons; the claim and re-offer
  behaviour moves onto the log unchanged.

### 2. Sources publish what they ingest, 24/7 (each source module)

The rule for every source: **every item a source ingests (into its `src_*` warehouse schema, or that it reads live) is also
posted to the log.** A source's scope stays what the owner selected for it (channels the Slack listener sees, the repos and
orgs GitHub watches, connected mail accounts); this spec widens no source's scope.

- **Gmail (google module).** One reader per connected mailbox on Gmail's History API (`history.list` from a saved
  `historyId`; on expired history, reconcile from a fresh listing before adopting the new checkpoint, and report any gap), every
  ~15–30 s, through the source helper. `connection: google_workspace`, `resource` = the account address. It emits:
  - `calendar_reply` when a message carries an iTIP `REPLY` or `COUNTER` (`text/calendar` part), parsed in code before the
    automated-mail checks: `data` holds the event `UID`, `RECURRENCE-ID`, the attendee, their response and, for `COUNTER`,
    the proposed start and end.
  - `message` for everything else, with Gmail `labels` and category, `data` flags for automated mail (list, bulk, auto-reply,
    no-reply), `thread`, sender, and subject plus snippet as `text`; the owner's own sent mail with `from_owner`.
  - `label_change` when a label is added or removed (the `Aiden` label drives Intake today).

  The agent-address poller merges into this reader, keeping its address assignment, `to_agent` summons and send provenance.
  `gmail_inbox_new` and `gmail_inbox_ack` are deleted. Scopes are unchanged (`gmail.modify` already covers History).
- **Slack, Telegram, WhatsApp, GitHub** already post events; they move to the source helper (batches, `429`). Telegram and
  WhatsApp emit edits and deletes as the warehouse paths already see them.
- **Future sources** post `SourceEvent`s through the helper and are done. A module that derives its own kinds reads the log and
  publishes them on its own connection with a stable id and the origin event's reference.

### 3. Intake: code first, agent for judgment (intake module)

Intake gains a code service that reads the log (`connection: "*"`, within Intake's grants; a new source is read once granted).
It uses the kernel's module task API (`POST /v1/tasks`, role `kernel.tasks`, extended to note on and close the tasks the module
filed) for its writes, never the owner's key. One ordered list of **rules** settles each item:

1. **Owner rules** (the owner's own, below) first.
2. **Explicit signals:** the `Aiden` label (open, or close when removed), the owner's pin or reaction; an item in a conversation
   that has an open Intake task (by source marker, indexed in Intake's store) is attached to that task, not judged again.
   Whether a reply *answers* the task stays a judgment, made by the agent when it next sees the task's notes.
3. **Module rules:** a module may declare rules for its own items in module.yaml, e.g. Aria: `kind: calendar_reply → leave`
   (she reads them herself). A rule is Intake's explicit policy, so fan-out stays independent.
4. **Mechanical noise:** source-flagged automated mail, bot messages and the like are dropped and counted.
5. **Judgment:** everything else is coalesced by conversation into Intake's durable judgment queue.

**The Intake agent works the judgment queue** in batches sized by bytes, one run in flight, woken by the service. Per item:
nothing, a task for the owner (today's criteria in `triage-email` / `triage-slack`), a task for the agent whose one-line
description fits (`task_team` / fleet catalog, within delegation grants, with a source link the assignee can read), or an alert.
It opens a full thread only when an item may need someone. The queue's depth and age are shown on Intake's page and in fleet
status; when it exceeds what the agent can work, the oldest low-value items are summarised in one owner digest rather than
dropped silently.

**Rules.** One list of small records `{ match, action, scope, origin, counts }`, stored in Intake's own store, never in
handbook text. `match` uses the reader selector's keys; `action` is `drop | note | route:<agent|owner> | leave`. Origins:
`owner` (a correction, below), `module` (declared), `builtin` (noise flags), `learned` (below). An owner correction (a task closed as noise, a
reassign, "never show me X") becomes a narrow owner rule at once and can be undone on Intake's page. **Learned rules (owner,
2026-11-30: "auto, but AI-reviewed"):** when the agent makes the same decision for the same narrow key (one sender, channel or
kind) many times in a row, Intake proposes a `learned` rule; the AI reviewer (the existing write review) checks it, with the
recent items it would have matched, before it applies. No owner tap. Learned rules are only ever narrow; any owner correction
that contradicts one removes it. Every rule shows its counts; nothing is filtered invisibly.

**The same code runs the look-back.** The setup look-back (7 days) reads the source's reconciliation through the same rules.
Existing Intake task markers keep their format, so open tasks carry over.

### 4. Aria (aria module)

- A `wake: live` routine reading `calendar_reply` on `google_workspace` (resource: the owner's accounts), plus the module rule
  above.
- Her scheduling skill handles a `COUNTER` before the decline rules: find the occurrence by `iCalUID` plus `RECURRENCE-ID`
  across the owner's calendars; if it is not there or the owner does not organise it, note it on her task and stop; else accept
  the proposed time if it fits her booking rules or offer the next good time (a reviewed write against the event's current
  revision), then tell the person and the owner. Today "everyone else declined a meeting the owner organises: cancel that
  occurrence" would have cancelled the 1:1.
- One action per occurrence and proposal (an idempotency key on both), so a retry or the later Calendar feed never double-acts.

### 5. Performance budget (1M items a day, one instance)

| Path | Load | Budget |
|---|---|---|
| Ingest | ~12/s average, bursts 100–200/s | off-loop writer; a 100-item batch commits well under 100 ms; event-loop stalls of a few ms at most |
| Storage | 1M rows/day, 3-day retention | ~3 GB of envelopes plus indexes, in its own file; grows with items, not readers |
| Reads | sparse and broad readers | bounded pages, indexed selectors, watermarks past non-matches |
| Gmail | one History call per mailbox per poll, plus message and attachment reads | inside per-user Gmail quota; poll + read + wake within the one-minute target |
| Intake service | every item, in code | keeps up with ingest; task-marker lookups local and indexed; writes batched |
| Agent | judgment residue | bounded and visible; sized from measured residue on real traffic, not promised up front |
| Paperclip | judgment batches, tasks, subscribed routines | never one issue per incoming batch |

A throwaway load-and-recovery run gates the rollout: synthetic 1M/day with bursts, sparse and broad readers, retention expiry,
a kernel restart mid-run, and real task and agent throughput. Its numbers go in the PR. Not a CI test.

## Behaviour that changes or goes

Each is a deliberate drop; the owner approves the list with this spec.

- Intake's `inbox-scan` cron (`*/30 8-19 * * 1-5`) goes; email is handled on events, 24/7.
- `gmail_inbox_new` / `gmail_inbox_ack` and Intake's inbox cursor go; the log cursor replaces them.
- The per-routine event queue (60 s / 20-item batches, fleet-wide 2,000 cap, silent overflow drop) goes; runs take
  acknowledged ranges and sources get `429`.
- Intake's per-source routines (`slack-triage`, `telegram-triage`, `whatsapp-triage`) become the service plus one judgment
  routine. Mechanical parts of their skills move to code; the judgment criteria stay as skill text.
- Noise filtering, thread attachment and label-driven open/close move from Intake's model runs into code.
- A new routine or module starts at the live tail (not at whatever was queued).

## Phases

1. **Kernel log and reader contract** (one store, off-loop writer, one selector and matcher, acknowledged cursors, `*` within
   grants, batch ingest and `429`, the source helper) with every existing source moved over, in one PR so main stays
   deployable; gated by the load-and-recovery run. Existing routines cut over after their pending batches and in-flight runs
   finish.
2. **Gmail source, Intake service and judgment queue, Aria.** Closes the incident.
3. **Calendar API change feed** (`events.list` with a saved `syncToken` per calendar, full resync on `410`), for owners who
   turn calendar email off. Publishes `calendar_change`; Aria's idempotency key prevents double action.

## Left to the builder

- Numbers: poll intervals, page and batch sizes, the `429` threshold, retry counts other than the stated 3.
- Table layouts, index choices beyond those named, the worker's shape, Intake's page layout (design-system guidelines).
- How the triage skills split into code and judgment text, as long as today's owner-task criteria hold.

## Risks

1. **Lost or doubled work at cutover or crash** (partial runs, pruned cursors, summon re-offers). Mitigation: acknowledged
   ranges, the recovery run, cutover after pending work drains.
2. **Judgment or Paperclip saturation** while the log is healthy. Mitigation: code-first rules, coalescing, visible backlog,
   digest instead of silent drop.
3. **Wrong or repeated calendar action** on an ambiguous or stale occurrence. Mitigation: UID + recurrence lookup, organiser and
   revision checks, idempotency, reviewed writes.
