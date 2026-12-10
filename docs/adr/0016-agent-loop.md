# ADR 0016: One owned loop for agents and owner chat

Status: superseded by ADR 0024 (2026-12-08): the owned loop is deleted; every agent runs in its computer

## Context

Non-coding agents ran through a Codex harness behind the gateway. Owner chat ran on a separate lane with its own turn
deadlines, wake ticker, owed-work table and markup scrubbing. Both kept state that a crash could lose. The new core
already has a durable attempt (phase 1), a persisted context per work item (ADR 0015) and one write record.

## Decision

- One loop, `createLoop`, is phase 1's `AttemptBody` for every non-coding agent and for owner chat. Chat is the same
  body on an owner chat (a task that names its agent, `chat_agent`; an agent has many, and `chat_task` is the one channels land
  in), with the chat prompt and the agent's `chat` model pick.
- Every model call and tool call is an engine step with a positional name (`[R:core.loop-steps]`). A rerun replays the
  stored outputs, so nothing is bought or sent twice. The reply and the own-task close commit in `finish` (the close delivers `child.done`).
  Superseded (2026-12-09): a reply wakes the requester only when its child closes, fails or asks; a reply from a child
  that stays open wakes no one and reaches the requester with the close (`[R:core.loop-steps]`). A parent woken on
  every progress reply ran ~530 times in one day, mostly to say nothing changed.
- Model output is parsed strictly and never repaired (`[R:core.strict-output]`). This replaces the lane's ~600 lines of
  markup scrubbing.
- Core tools (tasks, reports, reminders, memory, skills, the advisor, fan-out) are local actions keyed by step name.
  Reminders and stalled-work checks are self-tasks with `due` (`work.remind`).
- A chat task never waits (`[R:core.no-chat-suspension]`). Destructive tools are not offered there, and every chat send
  detaches an unknown or escalated delivery to a self-task. A self-task holding an approved write sends it through
  `ToolStep { resume }`.
- What the lane kept, now in code: the 8 s acknowledgement as a notice that wakes no one, the promise check (at most two
  continuations), the failure reply after the last retry, and the 30-minute check on work filed from chat.
- No turn deadline and no compaction. A stuck call is cut by the stream's idle timeout, and heartbeats keep the lease.
  Three malformed turns in a row fail the attempt loudly. (A 100-model-call cap was dropped on 2026-12-07 as red tape: 5% of
  legacy runs used more; the no-progress guard and the spend limits stop a run that goes nowhere.)

## Consequences

- Phase 3a renders the chat task on channels and fills tools, handbooks and skills. Phase 5 subscribes the Board to
  the stream bus. Phase 8 imports legacy reminders, stalled-work checks and uncertain sends through `work.remind` and
  `writes.detachDelivery`.
- The reviewer of destructive writes ships beside the loop (`createReviewer`) and is wired in as the core's
  `ReviewHook`.

## Supersedes

none
