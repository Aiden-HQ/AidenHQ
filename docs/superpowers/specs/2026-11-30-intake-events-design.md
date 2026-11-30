# Intake events: every source, every module, at a million items a day

Status: draft for the owner's approval (2026-11-30). Reviewed by Codex (two rounds). Builds on the event router
(`kernel/src/events.ts`), the GitHub change feed (`modules/github/README.md`, "The change feed") and the summon path
(`2026-11-28-summon-agents-design.md`).

## Intent and why

On 2026-11-30 Rakesh used Google Calendar's "propose new time" on the owner's weekly 1:1 (a decline plus a counter, delivered
only as a Gmail message with an `invite.ics`). Aria, whose skill covers declines, never heard about it. Two gaps:

1. **Gmail is not an event source.** Slack, Telegram, WhatsApp and GitHub post events to the kernel's router, and any routine
   can subscribe; Gmail posts only mail sent to an agent's own address. Calendar posts nothing.
2. **Intake can only make owner tasks, on a cron.** Its inbox scan runs `*/30 8-19 * * 1-5` (work hours, 30-minute lag) and it
   never hands an item to another agent.

The owner wants the general fix, not a calendar special case: **anything Intake processes, from any source present or future,
can reach any module that wants it**, around the clock, and the system stays fast for a heavy individual: a big-company Slack
with thousands of messages an hour in their channels, a large GitHub org, busy mail. Design target: **1,000,000 items a day**
on one instance. Most of Intake's work is mechanical and runs in code; the agent sees only what needs judgment.

## Owner decisions (2026-11-30, fixed)

1. **General, not per source.** A new source (any module that posts events) is usable by every subscriber and by Intake with
   no subscriber change.
2. **Fan-out.** Several modules may subscribe to the same items; each matching subscriber gets its own delivery.
3. **Intake is 24/7.** No work-hours cron.
4. **Scale case: one heavy individual**, 1M items a day across Slack, GitHub, mail and others. No per-user or per-tenant split.
5. **Mostly mechanical.** Intake's routine decisions run in code; agent runs are for judgment only.
6. Codex consulted on the simplest long-term design (done: two rounds, folded in below).

## Goals

- Rakesh's proposal reaches Aria within about a minute, any hour, and she handles it as a proposal (not as a decline to cancel).
- Any module subscribes to any source's items by declaration (module.yaml), with no kernel or source change.
- Intake gives every item nobody subscribed to an outcome: nothing, merged into an existing task, a task for the owner, or a
  task for the agent whose description fits.
- At 1M items a day: ingest keeps up with bursts of 100+ items a second without stalling the kernel's other work, storage grows
  with items (not items × subscribers), and agent runs stay in the hundreds a day.
- Nothing is lost silently: a full or failing path pushes back on the source, which keeps its place and retries.

## Non-goals

- Multi-user or multi-tenant partitioning (the hosted team version). Keep identity fields extensible; build nothing for it.
- Regex filters. Cut on Codex's advice: a bad pattern on untrusted text can stall the shared ingest path, and `contains` covers
  today's needs. Add a safe-engine (RE2) `regex` the first time a module needs one.
- Delivery guarantees between subscribers (one subscriber acting does not stop another). Each subscriber keeps its own actions
  idempotent.
- A Calendar API change feed (phase 3, below).
- Replacing Primer's daily digest routine (it digests, it does not triage a stream).

## Anti-goals

- A second delivery path. Routines and code services read the same log the same way.
- Per-item agent runs, or one Paperclip issue per incoming batch at volume.
- Rules that send or write outside AidenHQ. Mechanical rules only drop, merge, route, open or close tasks.

## Approaches considered

1. **Typed kinds plus direct subscriptions only.** Sources tag what code can parse; modules subscribe. Cheap and fast, but a
   reschedule asked in plain words never reaches Aria, and every new need is a new kind in some source module.
2. **Intake routes everything.** One dispatcher reads all items and assigns each by agent description. Simple to reason about,
   but every routed item costs a model call: impossible at 1M a day.
3. **Both, on one log (chosen).** One append-only log every subscriber reads by cursor. Modules that know what they want
   subscribe to it directly (kind, author, label, data, `contains`, any source). Intake is one more subscriber: a rules engine
   in code that settles most items, plus an agent for the residue. Codex's second round cut the parts of an earlier draft
   that added machinery: regex, and a kernel "who else got it" note on each event (a routine that got an item can be paused or
   fail afterwards, so Intake would skip on a false promise).

## Design

### 1. One log, read by cursor (kernel)

Today the router writes each item twice: to `event_log` when a code service subscribes, and as a copy per matching routine in
`event_queue` (batches of 60 s / 20 items, one Paperclip run each, a fleet-wide cap of 2,000 pending with silent overflow).
That multiplies storage and writes by subscribers and stalls under bursts.

- **One store.** Every accepted item is appended once to the event log, in its own SQLite file (`data/kernel/events.db`, WAL),
  so ingest bursts never block the kernel database the gateway, ledger and jobs use. Unique on `(connection, id)`. Indexed by
  `seq` and `(connection, kind, seq)`. Rows hold the existing `SourceEvent` envelope (text clipped as today), never full
  payloads: `url` and `data` point back to the source or warehouse (`src_*`) row. Retention stays 3 days.
- **Every subscriber is a reader with a cursor.** Code services already are (`subscribes:`, `GET /v1/events/log`,
  `event_readers`). Routines become readers too: the kernel holds a cursor per routine. `event_queue` and `event_batches`, and
  the per-routine copy, are deleted (one path).
- **Matching once, at ingest, in memory.** Subscriptions (routines' `event:`, modules' `subscribes:`) are compiled into an
  in-memory index by connection and kind. Ingest evaluates each item against the candidates and bumps a per-subscriber
  `pending` counter; no row per subscriber. The filter keys stay `kind`, `author`, `label`, `contains`, `bot`, plus `data`
  equality on a key.
- **`connection: "*"`.** A subscription may name any source. It matches only connections whose `events.reads` its agent holds
  (checked at match and again at read), so a new source needs the usual grant and nothing else. Resource scoping is unchanged.
- **Waking a routine.** A routine with pending matches fires one run; at most one run per routine is in flight. The run reads
  its items with `routine_events`, a cursor read filtered by its subscription (`limit` by bytes), and the cursor advances when
  the run ends, so items that arrive during a run join the next one. Bursts merge into fewer, larger runs instead of stacking.
  The first item in a quiet period waits at most the existing 60 s window, so a burst lands in one run.
- **Batch ingest and backpressure.** `POST /v1/events` takes an array (up to a few hundred items) committed in one
  transaction. When the log writer is behind (a queue-depth or latency bound, builder's choice of numbers), the kernel answers
  `429` with `Retry-After` and commits nothing; sources keep their checkpoint and retry. A subscriber whose cursor falls past
  retention shows as `behind` in `GET /v1/events/readers` and in the fleet status, never silently.
- **Dedupe key.** `(connection, id)` everywhere (today the routine queue dedupes on `id` alone and drops `connection`, which
  would collide across sources under `*`).
- **Summons keep their path.** An item with `to_agent` (summon.ts) still goes to that agent's summons and to no routine.

### 2. Sources publish everything, 24/7 (each source module)

- **Gmail (google module).** One poller per connected mailbox reads Gmail's History API (`history.list` from a saved
  `historyId`; resync from a fresh baseline on `404`), every ~15–60 s like GitHub's feed, with an outbox so a refused or failed
  send keeps its place. It emits one item per new message:
  - `calendar_reply` when the message carries an iTIP `REPLY` or `COUNTER` (`text/calendar` part), parsed in code: `data`
    holds the event `UID`, `RECURRENCE-ID`, the attendee, their response and, for `COUNTER`, the proposed start and end.
    Checked before the automated-mail rules, so calendar replies are never dropped as automated.
  - `message` for everything else, with `labels` (Gmail labels, category), `data` flags for automated mail (list, bulk,
    auto-reply, no-reply), `thread`, sender, subject and snippet as `text`.
  - Label changes (`Aiden` added or removed) and the owner's own sent replies as `label_change` and `message` with
    `from_owner`, so Intake keeps its label and "answered" behaviour.

  The agent-address poller merges into this one reader (it is the same mailbox): mail to an agent's address still becomes a
  summons (`to_agent`). `gmail_inbox_new` and `gmail_inbox_ack` are deleted.
- **Slack, Telegram, WhatsApp, GitHub.** Already post events. They switch to batch posts and honour `429`. GitHub's feed
  already has the outbox; the others gain one where they lack it.
- **Future sources** post `SourceEvent`s and are done.

### 3. Intake: a rules engine in code, an agent for judgment (intake module)

Intake gains a code service (like the github feed or code-review services) that reads the log by cursor over every intake
source (`connection: "*"`), and keeps the agent for what code cannot settle.

**The service decides each item, in code, in this order:**

1. **Taken by a subscriber's kind.** An item whose kind an agent subscribes to (from the compiled subscriptions, a fixed fact
   of config, not a runtime promise) is that agent's: Intake does nothing. `calendar_reply` reaches Aria this way.
2. **Noise.** Automated mail, bot messages and other source-flagged noise is dropped and counted.
3. **An existing task's conversation.** An item in a thread or conversation that already has an open task (by source marker)
   is attached to that task as a note; the owner's own reply that answers it closes it (today's "answered" rule, now in code);
   a removed `Aiden` label closes its task.
4. **Rules.** Declared and learned rules (below) can drop an item, or route it to a named agent or to the owner, by source,
   author, channel, label, kind or `contains`.
5. **Needs judgment.** Everything left joins the judgment queue.

**The Intake agent works the judgment queue** in batches sized by bytes (a few hundred compact items), one run in flight. For
each item it picks: nothing, a task for the owner (today's criteria in `triage-email` / `triage-slack`), a task for another
agent whose one-line description fits (`task_team` / fleet catalog, within its delegation grants, with the source link the
assignee can read), or an alert. It reads a full thread only when an item may need someone.

**Rules, and learning them.** Rules are data in the Intake service's own store, never handbook text. Each records where it
came from: a module's declaration, the owner's setting, or learned. A rule is learned when the agent makes the same decision
for the same key (sender, channel, …) repeatedly, or when the owner corrects a decision (a closed-as-noise task, a reassign).
Learned rules apply at once (the owner wants few approvals), are listed on Intake's page with their origin and counts, and a
later correction removes or reverses one. Rules never send or write outside AidenHQ. *Builder: the exact repetition threshold
and the page layout are yours; keep the rule shape one small JSON object.*

**Visible counts.** Each Intake pass records how many items each outcome took (dropped, merged, closed, routed, judged) so a
dashboard or the owner can see the engine is working, and "nothing" is never a silent claim.

### 4. Aria (aria module)

- A routine subscribed to `calendar_reply` on `google_workspace`, waking her with the items.
- Her scheduling skill handles a `COUNTER` before the decline rules: resolve `UID` plus `RECURRENCE-ID` to the Google
  occurrence, check the owner organises it, accept or counter the proposed time per her booking rules (reviewed write with
  the event's current revision), and tell the person and the owner. Today "everyone else declined a meeting the owner
  organises: cancel that occurrence" would have cancelled the 1:1.
- Act once per occurrence and proposal (an idempotency key on both), so a later Calendar feed or a repeat email does not
  double-act.

### 5. Performance budget (1M items a day, one instance)

| Path | Load | Budget |
|---|---|---|
| Ingest | ~12 items/s average, bursts 100–200/s | batch of 100 committed in well under 100 ms; kernel event loop never blocked by ingest for more than a few ms per batch |
| Storage | 1M rows/day × compact envelope, 3-day retention | a few GB at most, in its own file; grows with items, not subscribers |
| Matching | 1M × candidate subscriptions | in-memory index; microseconds per item |
| Gmail | one History call per mailbox per poll | within per-user Gmail quota with headroom |
| Intake service | all items, in code | keeps up with ingest; behind shows as reader lag |
| Agent runs | judgment residue | hundreds a day, falling as rules are learned; at most one run in flight per routine |
| Paperclip | runs only for judgment batches, tasks and subscribed routines | never one issue per incoming batch at volume |

A throwaway load test (synthetic 1M/day with bursts and five subscribers) is part of the build, run before merge, and its
numbers go in the PR. Not a CI test.

## Behaviour that changes or goes

Each is a deliberate drop; the owner approves the list with this spec.

- Intake's `inbox-scan` cron (`*/30 8-19 * * 1-5`) goes; email triage runs on events, 24/7.
- `gmail_inbox_new` / `gmail_inbox_ack` and Intake's inbox cursor go; the log cursor replaces them.
- The per-routine event queue (60 s / 20-item batches, fleet-wide 2,000 cap, silent overflow drop) goes; runs read by cursor
  and backpressure is `429`.
- Intake's per-source triage routines (`slack-triage`, `telegram-triage`, `whatsapp-triage`) collapse into the service plus one
  judgment routine. Their skills' rules move to code where mechanical and stay as the judgment skill where not.
- Noise filtering, thread merge, "answered" and label-removed closes move from Intake's model run into code.

## Phases

1. **Kernel log and cursors** (one store, cursor delivery for routines, `*`, batch ingest, `429`, own DB file) with the load
   test. Slack, Telegram, WhatsApp and GitHub sources move to batch posts.
2. **Gmail source, Intake service, Aria.** Closes the incident. Learned rules can land in a follow-up PR within this phase.
3. **Calendar API change feed** (`events.list` with a saved `syncToken` per calendar, full resync on `410`), for owners who turn
   calendar email off. Publishes `calendar_change`; Aria's idempotency key stops double action with `calendar_reply`.

Changes that must deploy together land in one PR (the kernel contract and its sources), or in dependency order with each PR
safe on `main` alone.

## Left to the builder

- Numbers: poll intervals, batch byte sizes, the `429` threshold, rule-learning threshold.
- Table layouts, the in-memory index's shape, the Intake page's layout (within the design-system guidelines).
- How the existing triage skills split into code rules and the judgment skill, as long as today's owner-task criteria hold.

## Risks

1. **Kernel refactor of a live path.** Every subscriber moves to cursor reads at once (one way, no dual path). Mitigation: the
   load test, and deploying phase 1 with all sources in one PR.
2. **Wrong occurrence or double action on calendar replies.** Mitigation: resolve by `UID` + `RECURRENCE-ID`, check organiser
   and revision, idempotency on occurrence and proposal, reviewed writes.
3. **A learned rule hides something the owner needed.** Mitigation: counts and origin per rule on Intake's page; any
   correction reverses it; rules never act outside AidenHQ.
