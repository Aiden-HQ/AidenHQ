# chat-lane

## What it does

The fast chat lane: an agent with a `chat:` block answers its chat in seconds with a light model, one task per agent,
whether you write on the board or to that agent's own Telegram bot. It also lets agents wake themselves later.
An agent that owns an app also answers the people asking in that app (its asks and actions), one thread per person on the
app's task, their words fenced as theirs and never the owner's ([access](../../docs/design/access.md#in-app-requests-and-roles)).

## Connect

Nothing to connect. It follows the paired owner chat from `channel-telegram`.

## What agents get

The `chat_lane` connection:

- Read: `wake_list` (the wakes you set with `wake_at`, which count toward its cap; a `task_wait`'s resume time is in its own result, not here).
- Write: `wake_at` (wake yourself later, a reminder or follow-up) and `chat_send` (answer in your own lane chat from a
  background run; with `request`, the answer to one open ask of an app viewer). A turn that spends every step on tools
  files its ask as a task for the agent and says it started; on an app thread the viewer's request stays open and the job's
  `chat_send` with that `request` answers it.

## New installs

Always installed (core requires it). It does nothing until an agent has a `chat:` block and someone writes to it.
