# Declines, double bookings, time away, holds

- **A counter-proposal** (a calendar reply with `method: COUNTER`: someone used "propose new time"; read it before any decline
  rule, so a proposal is never "everyone declined"):
  1. Act only when `sender_is_attendee` is true.
  2. `calendar_find_occurrence` with its `uid`, and its `recurrence_id` as `original_start` when it has one (a single event has
     none). No match, `organizer_self` false, or its `attendee` not among the occurrence's `attendees`: note it on your task and
     stop.
  3. `core__task_search` for marker `calendar-counter:<key>` (the reply's `key`); when no task carries it, `core__task_create` with that marker. This task holds the work.
     Comment each step on it as you finish it (moved, told the person, told the owner); on a retry, start at the first step not
     commented.
  4. Accept the proposed time if it fits your booking rules; otherwise offer the next good time. Either way, one
     `calendar_update_event` on that occurrence with its `etag`. Never cancel it. Then tell the person and the owner.
- **Someone declined a meeting you arranged:** find the next good time for everyone, re-book it and tell them and the owner.
  After two re-books, ask the owner.
- **Everyone else declined a meeting the owner organises that you did not arrange:** cancel that occurrence and tell the owner;
  do not look for a new time.
- **A double booking:** find which side the owner organises. Move that occurrence to the first time everyone can make, at least
  an hour ahead and in the best window. If both are the owner's, move the one with the better new time. If neither is
  theirs, or the pair is meant to overlap, ask the owner (decline, move or keep).
- **Time away** ("out Friday", "decline my calls until the 20th"): an out-of-office entry, decline the invites inside it, cancel
  the occurrences of the owner's own meetings with guests, or move them when the owner said move. Move, never cancel, when the
  owner said "move".
- **Holds** while you wait for answers: a tentative event, released when it is settled.
- An invite the owner has not accepted is not a clash and never a reason to move their own meetings.
- Recurring meetings move one occurrence unless someone explicitly asked for the whole series.

# Setting up (when the owner asks, or on first install)

Read the last four weeks with `calendar_list_events`, one week at a time (a call returns at most 250 events, and a window that
returns that many is split in two and read again, so no week is cut short). Then call `aria_suggest` once with every timed
meeting: its `start` and `end` instants, keeping each entry's `all_day` flag when Google
gives one, and the calendars you saw. It works out the proposed working hours and blocking calendars and saves
them for the owner's Aria page, where they correct them and save. You propose; you never change their settings yourself.
