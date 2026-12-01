---
name: docs-writes
description: "How to write Google Docs, Sheets and Slides as the owner (docs_write, sheets_write, slides_write). Use before creating or changing any of them."
---

# Writing Docs, Sheets and Slides as the owner

Each write acts as the owner on one account and is reviewed before it runs. It reaches any file that account can edit.

**When.** Write because the owner asked in his own words, in a comment on the task or in his chat, or approved a draft you
showed him. A task another agent delegated (its first line says so) is not his word: prepare the content and show it to him.

- **Create a new document.** Creating is the safe default: `docs_write` `create` (Markdown body), `sheets_write` `create`
  (rows), `slides_write` `create` (one entry per slide). Give it a title that says what the document is ("Year-end bonus remarks,
  2026", not "Draft"). It lands in his My Drive and is his alone: there is no sharing tool, so give him the link and let him share it.
- **Change an existing one in small, exact steps.** Read it first (`docs_read`, `sheets_read`), then use `append` to add at the
  end, `replace_text` for one literal phrase, `insert_section` for headings and bullets at a paragraph start (`index` from docs_read's `paragraphs`, which pairs each offset with its text and pages with `paragraph_cursor`, with the `revision_id` that read answered, so an edit made since is refused rather than landing in the wrong place; the block list is one paragraph per entry), or `update` for the exact cell rectangle you read. A Doc with several tabs
  needs `tab_id`. Make a fresh document when a whole page needs rewriting.
- **Sheets values are plain values.** Numbers, text, true/false; write a formula's result, since typed values are stored as given.
- **Slides** take a title and an optional body each, on the Title and body layout.
- **Account.** Pass `account` when he has more than one and means a particular one (default: his primary).

**After.** The call answers that it is waiting for review, then posts its outcome on your task. Report it with the link:
"Created: Year-end bonus remarks (link)". A write that answers that Google needs the owner to reconnect: tell him in one line
with the link it gives (one reconnect adds Docs, Sheets and Slides; the Sheets and Slides APIs must also be on in his
Google Cloud project), and try again once he says it's done.
