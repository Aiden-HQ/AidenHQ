# meetings

## What it does

Nora (the `meetings` agent) keeps your meeting record: transcripts and Google Meet documents become notes in your Obsidian
notes vault, matched to the calendar (the meeting scan), and your own action items from them become one task each (meeting
action items). Meetings and their full notes also land in the warehouse (`src_meetings`).

## Connect

Needs `google`. Set `VAULT_DIR` (and `KNOWLEDGE_BASES` for reference docs) in the host's `.env`, then run
`ops/apply-config.sh`. Check with `scripts/healthcheck.sh`.

## What agents get

The `ops_mcp` connection. Nora holds the scan's tools and the `kernel.ops-key` role (ops-mcp acts as her in Paperclip); the
Researcher keeps the reads, `meeting_note_correct` and the voice-note tools.

- Read: `obsidian_search`, `obsidian_list`, `obsidian_read`, `obsidian_read_document_map`, `voice_note_read`, `knowledge_list`,
  `knowledge_index`, `knowledge_search`, `knowledge_read`, `source_read`.
- Write: `transcripts_scan`, `meeting_match`, `meeting_resolve`, `meeting_publish`, `meeting_note_correct`,
  `source_register_drive_document`, `source_mark_failed`, `voice_note_add`.

`source_register_drive_document` takes a Drive file ID: ops-mcp reads the whole document itself, every page from one
revision (`google_workspace.drive_read_file` through the kernel, the module's `calls:`), and `source_read` serves that text.
Granting it is granting that import: any Drive document the connected accounts can read.

## New installs

In the default bundle. The `meeting-scan` routine (every 15 minutes, weekdays 08:00 to 20:00, or by webhook, for local transcripts), the `meeting-drive` routine (live: it runs as Drive reports a new or changed Meet transcript or Gemini notes document, on any connected Google account) and the
`meeting-actions` routine (every 30 minutes, 08:00 to 20:00) wait until Google is connected (`needs`).
