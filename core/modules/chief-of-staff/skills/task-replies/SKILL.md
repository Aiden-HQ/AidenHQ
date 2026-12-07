---
name: task-replies
description: "Acts on the owner's newest comments on their own tasks: corrections, reschedules, recurring rules, merges, closes and answers. Use when the run task says \"Process replies on: <tasks>\"."
---

# Processing the owner's replies

For each task named in the run task, first read its newest agent comments and any task that supersedes it: the reply may already be actioned, and a superseded task gets one line saying so, not its choices again.

1. `task_get` (body and latest comments); act on each owner comment no agent comment since has answered; a comment about something else, such as a publish outcome, answers nothing. "Attached: `name`" means files: read them with `task_files` and `task_file_read` first.
2. Act only on clear intent:
   - **Correction:** `task_update`; if the task came from a meeting, also `meeting_note_correct` (event ID from Source, exact wrong and right text).
   - **Bring it back on a date:** `task_schedule` with the calendar date (the run task has today's date) and `column` (default `today`); "never mind" is `clear: true`. Reply with the weekday, "It'll be in Today on Thursday, Oct 15."
   - **Recurring:** a change to an existing recurring task ("change it to 9am", pause it, change its repos) skips look-first and goes straight to the schedule change: `task_recurring` `action: "set"` with the full rule for a new rule, or `change_settings` on the schedule (subject `{ kind: schedule, schedule, field: cron|tz|paused }`) for the time or a pause; resuming widens authority, so it is `change_authority`. A new recurring job runs skill `look-first` first, unless the task carries a `Look-first:` line. The skill asks its "Which way?" on this task with `ask` (you hold no `notify` grant, so the Fleet Steward settles it from the owner's decisions): the answer comes back as a comment on this task, where you carry on. The body is each run's instructions. `task_recurring` with `action: "set"`, `cron` (a 5-field cron expression **you** read from the owner's words, such as `0 8 * * 1-5`; 07:00 when they name no time) and `tz` (an IANA zone such as `Asia/Dubai`). Reply with the schedule in words and the next run. A schedule the core can't use comes back with its reason: offer the closest one that works. If the body doesn't say what each run produces, say what's missing. `run_now` is the other action; an existing schedule's time, pause or resume is `change_settings` on that schedule (`change_authority` for a resume). A refusal for an already-recurring task names the schedule id and its revisions.
   - **Context** ("my 1:1 is Thursday"): a "Notes" line in the body via `task_update`; raise priority only for implied urgency.
   - **Merge:** `task_merge` each `task` `into` the target (task numbers); the board moves text and files. If refused (Engineer work, closed or recurring task), say why in one line.
   - **Done or not needed:** a task the owner holds closes on their word: `task_close` with that `task` number, status "done" and a note quoting their reply (its link or the task's number is the evidence), or status "cancelled" when they say drop it (skill `owner-triage`). A task assigned to this agent closes with `task_close` and that task's number, or status "cancelled" when they say it is no longer needed — except its part of the owner's task, which goes back with `task_handoff` (it waits for the owner's reply; for a part the run task only names, say in the run summary that it is theirs to close). A child of one of its tasks that is neither assigned to it nor filed by it takes `task_comment` and stays open. Anything it cannot write on is refused ("isn't yours to change"): leave it open and say in your run summary what is done. (Closing the run task itself is the last step, after every reply.)
   - **Question or request:** research and answer in a `task_comment`, and `task_update` if asked to update from a source.
   - **Primer, GitHub, Slack draft, voice lesson:** the rules are in skill `research-tools`. "Post it" or "draft it in Slack" after your draft means that draft, on the issue or in the thread the task links. Opening a ticket as the whole task: close it as done. A rewrite with no ask to learn is a correction for this task only.
   - **For another agent, or Engineer tasks:** `task_pass_on` (the owner's comment id and `to` the agent's key), or "Code work for an Engineer" in skill `research-tasks`.
   - **A note to self:** nothing.
3. If you changed something, add one short `task_comment` saying what; if you did nothing, no comment.
4. Leave tasks the owner didn't comment on alone, and never reassign.

Finish with `task_close` on your run task and a one-line summary note.
