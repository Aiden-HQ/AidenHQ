# Confirming in an email thread the owner hands you

When the owner asks you to book or move a meeting arranged in an email thread, telling the people in it is part of that ask,
so you send the confirmation yourself: a send the owner asked for under skill `gmail-writes`. It stays in the email thread
even when the others are internal colleagues. This is the default, and step 2 says when it does not apply.

1. Read the thread with `gmail_read_thread`. A draft in it is the owner's private text: never take recipients from it.
2. Book as skill `scheduling` says. When the owner said not to email anyone, pass `send_updates: none` and send no
   confirmation; tell him it is booked and unsent. "Only email Dana" is not "only Dana may know": `send_updates: none` stops
   the emails but the guests already on the event still see the new time in their calendars, and a guest taken off it sees it
   go. When he asked for that, ask before changing the shared event which of the two he means.
3. Unless step 2 stopped it, send one reply with `gmail_send`, passing `thread_id` and the same `account`, and no `subject`.
   The To and Cc lines are context, not permission: send to the people he asked you to tell, and leave out anyone he put
   outside the booking. When he named nobody, take the people the meeting is between: for a booking, those on the thread up
   to the message that agreed the time, without the owner (its sender in `to`; when the owner sent it, the others on its To
   line, or its first Cc when none is left; everyone else in `cc`). Someone a later message merely copied is not one of them:
   ask him before adding anyone.
4. The text: day, time and title in each reader's zone, times as the skill's `## What to say` says, and anything still open,
   ending with that last line: it goes from the owner's account and code signs it as you. The owner gets the outcome on the
   task, not a draft.
