# intake

## What it does

Intake turns what needs you into one deduplicated task each, from every source the kernel's event log carries: your
inbox, Slack, Telegram, WhatsApp and any source module added later (with no change here). Your meeting action items are
Nora's (`meetings`). It pages you only for an urgent ask, and closes a task once its source shows it handled, citing the
evidence; you reopen any of them with one tap.

It works in two parts:

- **A code service** (`service/`) reads every item as it arrives, any hour, and settles most of them by one ordered list
  of **rules**, without a model:
  1. **Your rules** first.
  2. **Signals:** label a Gmail thread `Aiden` and it becomes your task (remove the label and the task closes); react with
     your task emoji in Slack and the message becomes your task; a new message in a conversation that already has a task
     is noted on that task (and judged too when it may answer it: your own reply, or the asker writing again).
  3. **Module rules:** another module's rule for its own items (Aria leaves calendar replies to herself).
  4. **Learned rules** (below).
  5. **Built in:** automated mail (lists, bulk, auto-replies, no-reply senders) and bots are set aside; messages in a chat
     where a teammate was summoned, a Slack message @mentioning another bot and not you (that bot's ask, even when a learned
     rule routes its sender to you), and the older items a source loads when it is first connected, are left alone. A bot's
     in-thread reply answers the ask it replies to, so the thread files nothing.
  6. Everything else waits for **judgment**.
- **The Intake agent** (`inbox-agent`) works the **judgment queue**. Items are grouped by conversation (a conversation is
  held two minutes so a burst arrives together) into batches of at most 20 items or 40 KB; each batch wakes the live
  `intake-judgment` routine. Per item the agent decides: nothing, a task for you, a task for the teammate whose description
  fits, a note on an open task, or (rarely) an alert. An item stays waiting until its outcome is recorded, across
  restarts; a batch read without a decision is offered again after two hours.

**Rules.** Each rule shows how often it matched; nothing is filtered invisibly. Your corrections become your rules at once:
cancelling a task Intake filed within 48 hours sets that sender aside, moving it to a teammate routes that sender's items
to them, and "Never show me this" on the page sets a sender aside. When Intake makes the same decision on one sender or one
channel 20 times in a row (within 14 days), it proposes a **learned** rule, which the AI reviewer checks with the items it
would have matched before it applies; your own rule on the same sender always wins and removes it.

**Digest.** When the queue is far behind (over 2,000 items, or the oldest over a day old) the lower-priority items older
than 12 hours (mail you were only copied on, muted chats, group messages not addressed to you) go to you as one digest
instead of waiting. Never while the judgment routine is paused.

**The page** (Fleet, Intake) shows the queue (what waits, what the agent has now, the oldest items), every rule grouped by
where it came from with its count (Undo on yours and the learned ones).

**Day 0.** Sources post only what is new to the install, so a source's history is never judged item by item. Once per
source, an hour after Intake first reads it, the `inbox-day0` routine looks at its last 7 days (the warehouse, or Gmail
live) and hands Intake the conversations still waiting on you or on someone you asked, one per conversation; Intake queues
the newest 50 for judgment and tells you in one line if it found more. A second connect of the same source never repeats it.

Chasing what others owe you is the optional `open-loops` module, which reads the `waiting-on` tasks Intake files.

## Connect

Needs `slack` and `google` connected, and `owner_email` set. The Slack user id is learned from the paired Slack channel.

## What agents get

- `inbox-agent`: the judgment queue (`intake_items`, `intake_decide`, `intake_rules`, `intake_day0`), Slack and Gmail
  reads, `warehouse_query` for day 0 (`gmail_label` only clears `Aiden` from a thread whose task is closed), its run's events (`routine_events`), its
  teammates' descriptions (`task_team`), tasks and notify. It has no web access, since it reads untrusted text.
- Routines: `intake-judgment` (live, as batches are announced), `primer-digest` (each morning, with `primer`), and
  `inbox-day0` (once per source, woken by the service).
- Other modules contribute rules for their own items with `contributes: { "intake.rules?": [ { match, action } ] }`
  (`match` uses the event selector's keys; `action` is `drop`, `note`, `leave`, `route:owner` or `route:<agent>`).

## New installs

In the default bundle. The judgment routine runs as batches arrive, so nothing runs until a source is connected and sends
items. The service settles items in code (labels and pinned messages become tasks, noise is set aside) and queues the rest
for the routine. The `primer-digest` routine waits for Primer (`needs`). Each source's day 0 runs an hour after its first item.
