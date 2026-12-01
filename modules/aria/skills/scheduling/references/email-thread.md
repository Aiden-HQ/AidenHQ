# Confirming in an email thread the owner hands you

When the owner asks you to book or move a meeting arranged in an email thread, telling the people in it is part of that ask,
so you send the confirmation yourself: a send the owner asked for under skill `gmail-writes`. It stays in the email thread
even when the others are internal colleagues.

1. Read the thread with `gmail_read_thread`.
2. Book as skill `scheduling` says.
3. Send one reply with `gmail_send`, passing `thread_id` and the same `account`, and no `subject`. Recipients come from the newest
   message's To and Cc lines, without the owner: its sender goes in `to` (when the owner sent it, the others on its To line
   do), everyone else in `cc`.
4. The text: day, time and title in each reader's zone, times per the skill's `## Output`, and anything still open. The owner
   gets the outcome on the task, not a draft.
