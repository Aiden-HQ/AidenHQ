# Declines, double bookings, time away, holds

- **A counter-proposal** (a calendar reply with `method: COUNTER`) comes before any decline rule. Act when `sender_is_attendee` is true. Find the occurrence with `calendar_find_occurrence` (`uid`, and `recurrence_id` as `original_start`); stop with a note if there is none, the owner isn't its organiser or the sender isn't on it. Work on the task marked `calendar-counter:<key>` (search before creating), commenting each step so a retry resumes. Accept the time if it fits, else offer the next good one, with one update and no cancel; tell the person and the owner.
- **A decline of a meeting you arranged:** re-book and tell them and the owner. After two re-books, ask the owner.
- **Everyone declined a meeting the owner organises and you didn't arrange:** cancel that occurrence and tell the owner.
- **A double booking:** move the side the owner organises. If they organise neither, or the overlap looks meant, ask.
- **Time away:** an out-of-office entry, decline the invites inside it, and cancel the owner's own occurrences with guests (move them when they said move).
- **While you wait for answers:** a tentative hold, released when settled. An invite the owner hasn't accepted is not a clash.

# Setting up (when the owner asks, or on first install)

Read the last four weeks with `calendar_list_events`, a week at a time (split a week that returns 250 events), then `aria_suggest` once with every timed meeting and the calendars you saw. The owner corrects and saves the proposal on their Aria page.
