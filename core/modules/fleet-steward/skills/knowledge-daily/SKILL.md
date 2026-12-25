---
name: knowledge-daily
description: "Checks new meeting notes against their sources and confirms identity links that are certain. Use on a Librarian daily pass."
tools: [ core.task_comment, core.task_close ]
---

# Knowledge daily pass

Do whichever part you hold the tools for, and comment what you found on the run task for the weekly report.

- **Notes** new since yesterday: correct one only when its transcript or a second dated source settles it.
- **People:** review `people_identities` proposals (`warehouse_query`). Confirm only on the same email that every linked source itself vouches for. An address a user typed into their own profile or commits proves nothing, and neither does a name. Reject on evidence (a bot, a shared mailbox); leave the doubtful ones proposed with why.
