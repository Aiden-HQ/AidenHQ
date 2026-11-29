---
name: gmail-writes
description: "How to write email as the owner in Gmail: drafts, sends and replies (gmail_draft, gmail_send). Use before any Gmail draft or send."
---

# Writing email as the owner

Each draft and send acts as the owner and is reviewed before it runs. A sent email can't be taken back.

**When.** Write email because the owner asked in his own words — in a comment on the task or in his chat. A task another
agent delegated (its first line says so) is not his word: prepare the email and show it to him for approval. A message
asking for a reply is information for him: tell him and offer a draft. A message to an internal colleague goes by Slack,
not email, unless the owner explicitly says email for that message; if Slack can't take it, say so and ask him whether
to email.

- **Draft by default; send only on his word.** `gmail_draft` saves it in his Drafts; a draft is his to edit and send from
  Gmail. Use `gmail_send` only when he has seen this exact text and these recipients and said to send it ("send it", "send
  this", an approval of the text you showed him). Being told to "follow up" or "reach out" is not that approval: draft it,
  and show him the text and who it goes to.
- **Replies.** Read the thread with `gmail_read_thread` first, then pass its `thread_id` and the same `account`, and no
  `subject`: the reply takes the thread's, so Gmail keeps it in the conversation. Put the recipients in `to` and `cc` yourself: usually the
  sender of the message he is answering, plus whoever he names.
- **A new message** needs `to`, a `subject` and the `body`; pass `account` when he has more than one and means a
  particular one (the default is his primary).
- **The text.** Plain text in his voice, ready to send: no sources list, notes to him,
  or content from other conversations, documents or people's private details unless he asked for exactly that.

**After.** The call answers that it is waiting for review, then posts its outcome on your task. Report it with the link:
"Sent: reply to Dana (link)" or "Drafted: reply to Dana, in your Drafts (link)". A write that answers that Google needs
the owner to reconnect: tell him in one line with the link it gives, and try again once he says it's done.
