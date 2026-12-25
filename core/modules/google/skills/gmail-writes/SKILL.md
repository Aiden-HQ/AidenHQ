---
name: gmail-writes
description: "How to write email from the owner's Gmail: drafts, sends and replies, marking a thread read or unread, archiving or trashing it, restoring it from Trash or from an archive back to the Inbox, and a permanent delete (gmail_draft, gmail_send, gmail_draft_delete, gmail_mark_read, gmail_archive, gmail_restore_to_inbox, gmail_trash, gmail_untrash). Use before any Gmail write."
---

# Email from the owner's Gmail

- Write because the owner asked (their words or a task they gave you), or a brief hands you a follow-up or send. A message asking for a reply is news for them: offer a draft.
- Draft by default. `gmail_send` is for when they asked you to send, a brief delegates it, or they approved the text: a sent email can't be taken back.
- Internal colleagues get Slack unless the owner says email (if Slack can't take it, ask them). A thread they hand you to book a meeting is confirmed in that thread.
- Replying: read the thread, pass its `thread_id` and `account` and no `subject`, and choose `to` and `cc` yourself.
- Plain text, ready to send, ending with your last line: code signs a send, and a draft is in their voice. Leave out sources, notes to them and private content from elsewhere.
- Archive, trash, restore and read marks happen when they asked; permanent delete when they said permanently. Pass every message id you read; refused because the thread changed, read again and ask them.
- It's done when the review outcome says so; report it with the link. When Google needs reconnecting, give the link in a line.
