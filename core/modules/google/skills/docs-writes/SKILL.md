---
name: docs-writes
description: "How to write Google Docs, Sheets and Slides as the owner (docs_write, sheets_write, sheets_share, slides_write). Use before creating, changing or sharing any of them."
tools: [ google_workspace.docs_read, google_workspace.docs_write, google_workspace.sheets_read, google_workspace.sheets_write, google_workspace.sheets_share, google_workspace.slides_write ]
---

# Writing Docs, Sheets and Slides as the owner

Each write acts as the owner on one account and is reviewed before it runs. It reaches any file that account can edit.

**When.** Write because the owner asked in his own words, in a comment on the task or in his chat, or approved a draft you
showed him. A task another agent delegated (its first line says so) is not his word: prepare the content and show it to him.

- **Create a new document.** Creating is the safe default: `docs_write` `create` (Markdown body: headings, lists and bold become formatting, links and tables stay as typed; for Google's full import upload the Markdown with `drive_create_file`, `mime_type` text/markdown and `convert`), `sheets_write` `create`
  (rows), `slides_write` `create` (one entry per slide). Give it a title that says what the document is ("Year-end bonus remarks,
  2026", not "Draft"). It lands in My Drive in his account. Give him the link (the answer carries Google's id: `https://docs.google.com/document/d/<id>/edit`, `/spreadsheets/d/<id>/edit` or `/presentation/d/<id>/edit`), or share it with `sheets_share` (an email list, a
  domain or anyone with the link; no notification email is sent, so send the link yourself): `drive.file` limits sharing to files the
  app created, so a file he already had cannot be shared, and a refused share says so. `sheets_write` `create` takes `tabs` for the
  named tabs, the first of which takes the values.
- **Change an existing one in small, exact steps.** Read it first (`docs_read`, `sheets_read`), then use `append` to add at the
  end, `replace_text` for one literal phrase, `insert_section` for headings and bullets at a paragraph start (`index` from docs_read's `paragraphs`, which pairs each offset with its text and pages with `paragraph_cursor`, with the `revision_id` that read answered, so an edit made since is refused rather than landing in the wrong place; the block list is one paragraph per entry), or `update` for the exact cell rectangle you read. A Doc with several tabs
  needs `tab_id`. Make a fresh document when a whole page needs rewriting.
- **Raw `batch_update`.** `docs_write` `batch_update` passes `requests` through as Google's `documents.batchUpdate` body
  untouched, so build valid shapes: `deleteContentRange` must end before the segment's terminal newline; paragraph
  `namedStyleType` (Google's error names it `named_style_type`) is `NORMAL_TEXT`, not `NORMAL`; `replaceAllText` is
  `{containsText: {text, matchCase}, replaceText}`, not `{find, matchCase, replace}`. When the Doc has several tabs, name
  the tab on every request: `tabId` in its `range`/`location` or on the request itself where it takes one, and
  `tabsCriteria: {tabIds: [tabId]}` for `replaceAllText`.
  Pass `revision_id` from the latest `docs_read` with every raw batch, and re-read before each batch when the document
  may be changing; Google answers `The required revision ID … does not match the latest revision` when the document
  moved, so re-read, rebuild any indexes from that read, and refile with the current revision. Prefer the high-level
  `append`, `replace_text`, `insert_section` and `update` ops, and make a fresh Doc for a whole-page rewrite.
- **Sheets values are plain values.** Numbers, text, true/false; write a formula's result, since typed values are stored as given.
- **Slides** take a title and an optional body each, on the Title and body layout.
- **Account.** Pass `account` when he has more than one and means a particular one (default: his primary).

**After.** The call answers that it is waiting for review, then posts its outcome on your task. Report it with the link:
"Created: Year-end bonus remarks (link)". A write that answers that Google needs the owner to reconnect: tell him in one line
with the link it gives (one reconnect adds Docs, Sheets and Slides; the Sheets and Slides APIs must also be on in his
Google Cloud project), and try again once he says it's done.
