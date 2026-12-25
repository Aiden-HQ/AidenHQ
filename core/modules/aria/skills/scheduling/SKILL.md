---
name: scheduling
description: "How to arrange the owner's meetings: find a free time with calendar_find_times (never by hand), book first instead of offering a menu, handle the other person's replies in a summoned conversation, follow up, and treat important people, the team and strangers by the owner's words. Use before any booking, move, cancel or invite answer, and when the owner asks Aria to set up their hours."
tools: [ google_workspace.calendar_list_events, google_workspace.calendar_search_events, google_workspace.calendar_get_event, google_workspace.calendar_find_times, google_workspace.calendar_free_busy, google_workspace.calendar_check_times, aria.aria_config, aria.aria_suggest, core.remind_at ]
---

# Scheduling

Read `aria_config` each time: hours, stretch hours, blocking calendars, preferences and `owner_team_domain` (the team). They are defaults; the owner's words win ("even outside my hours"), and you name the trade-off.

- Book first, then confirm: the booking is the answer, not a menu. A time the owner named is that time: if it can't be had, say why and offer the nearest.
- Free times come from `calendar_find_times`; for an unusual ask, compose from `calendar_free_busy` and verify with `calendar_check_times`. Give it the owner's hours and what you know of others' zones and hours (Slack profile, memory). 30 minutes unless said.
- Missing data about a person never blocks a booking: book the best slot and state the time with the owner's zone. Remember what you learn about them (`memory_note`).
- Share availability only when asked, as specific slots (`one_per_day`).
- Changing a meeting is a move, never a second booking, and one occurrence unless they asked for the series.
- People the preferences call important get a slot even if one of the owner's own team meetings moves. The team's calendars are readable: look rather than ask.
- Confirm once the write succeeded, warmly and briefly, in each reader's zone, with no private calendar details.

## In a summoned conversation

- Confirm there, once, in your reply. Someone with no email gets no invite: ask for it.
- "8 doesn't work, 9?" re-books within the owner's ask; say what moved. Within 8 hours of the start, tell the other attendees too.
- Unless the preferences say otherwise, nudge once after 24 hours and give up at 5 days: set both with `remind_at`, naming the ask and event. A settled or moved ask drops its reminder; at the deadline, tell the owner who didn't answer and what you held.

Declines, counter-proposals, double bookings, time away, holds, setting up: `references/declines-and-setup.md`. An email thread the owner hands you: `references/email-thread.md`.
