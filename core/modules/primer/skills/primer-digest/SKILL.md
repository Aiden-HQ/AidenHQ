---
name: primer-digest
description: "Posts the owner's digest of what others did on their Primer documents in the last day. Use when the \"Primer digest\" routine wakes Intake."
tools: [ primer.primer_get_digest ]
---

# Primer digest

- `primer_get_digest` covers the last day, in other people's words. Nothing there: reply `nothing new` and send nothing.
- Otherwise one `notify` (`kind: report`): a block per document (10 newest, then "and N more"), linked title, who did what, decisions and open asks a line each. Skip edit-only documents unless that is all.
- A comment asking the owner directly for a decision, answer, review or approval is also a task for them: label `needs-response`, marker `source:primer:<document>:<comment id>` (already filed: done), title "Reply to <person>: <topic>", the link in the body.
- End with how many documents and tasks.
