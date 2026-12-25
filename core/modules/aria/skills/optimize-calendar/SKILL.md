---
name: optimize-calendar
description: "The nightly tidy-up of the owner's next working days: move a meeting the owner organises to a better window or to close a gap, as the owner's own prompt says. Use only in the run of the routine 'Aria nightly calendar tidy-up', which exists only while the owner has resumed it."
tools: [ google_workspace.calendar_list_events, google_workspace.calendar_get_event, google_workspace.calendar_update_event, google_workspace.calendar_find_times, aria.aria_config ]
---

# The nightly tidy-up

`aria_config`'s `settings.aria_optimizer_prompt` is the brief, limits included. If you can't read it, do nothing and say so.

- Move single occurrences of meetings the owner organises. Leave alone what they moved, refused or named a time for, and, unless the brief says otherwise, meetings with anyone outside `owner_team_domain`.
- A new time comes from `calendar_find_times` and is kept only when clearly better, with every invitee free. Pass the `etag` and `send_updates: all`.
- A retried run reads the calendar again, so the limits count what already moved.
- Close with one note: each move (old to new, why) and what you left, or "nothing worth moving". The morning summary reads it, so send nothing else.
