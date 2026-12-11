// Meetings' cutover import (phase 8 Task 7): the legacy ops-mcp state.sqlite's Meet document revisions with their text and
// match decisions, the meetings with their extractions and published notes, and the actions already filed. A published
// note is stored again whole (rendered from its extraction, as a publish renders it), so it is never published twice; a
// source still waiting for a match or a publish is carried in its state and reported as owed. The vault (routing, targets,
// local transcripts) has no counterpart: the new module keeps notes on the meeting row.
import { createHash } from "node:crypto";
import { legacyImport, tally, z, type LegacyResult } from "@aidenhq/core-sdk";
import { actionKey } from "./extraction.ts";
import { renderNote } from "./note.ts";
import { lockRevs } from "./store.ts";

export const MEETINGS_DB = "data/modules/meetings/ops-mcp/state.sqlite";
/** The notes the owner edited by hand in the legacy vault, by vault path: the cutover's stage-copy writes them (core/src/cutover/copy.ts). */
export const EDITED_NOTES = "data/modules/meetings/notes/state.json";
const EditedNotes = z.record(z.string(), z.string());
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const Extraction = z.object({
  summary: z.string(),
  decisions: z.array(z.object({ text: z.string(), kind: z.enum(["explicit", "probable"]) })),
  actions: z.array(z.object({ owner: z.string().nullable(), action: z.string(), key: z.string().exactOptional(), deadline: z.string().nullable(), source_quote: z.string().exactOptional() })),
  open_questions: z.array(z.string()),
  context: z.array(z.string()),
  people: z.array(z.string()),
  topics: z.array(z.string()),
});
const Attendees = z.array(z.object({ name: z.string().optional(), email: z.string().optional(), self: z.boolean().optional() }));
// A revision's metadata; `pending_extraction` is the draft a vault retry kept when a revision was split from its meeting.
const SourceMeta = z.object({
  title_hint: z.string().optional(),
  filename: z.string().optional(),
  date_hint: z.string().optional(),
  start_hint: z.string().optional(),
  user_note: z.string().optional(),
  drive: z.object({ web_link: z.string().optional(), version: z.string().optional(), account: z.string().optional() }).optional(),
  // The draft is kept with the hash of the note it was made for, its extraction an object or a JSON string.
  pending_extraction: z.object({ extraction: z.union([Extraction, z.string().transform((t) => Extraction.parse(JSON.parse(t)))]) }).optional(),
});
const STATUS = new Set(["pending", "matched", "needs_review", "unmatched", "processed", "failed", "superseded", "ignored"]);
// A revision already published (or given up) has spent any draft it kept.
const SPENT = new Set(["processed", "superseded", "ignored"]);
// A source still owed work: every revision that is not published or set aside is (a failed or unmatched one retries with backoff).
const owed = (status: string) => ["pending", "matched", "needs_review", "unmatched", "failed"].includes(status);

export default legacyImport("meetings", async (run) => {
  const src = run.store(MEETINGS_DB);
  const t = tally();
  if (!src) return { counts: t.counts };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  const owe = (legacyRef: string, key: string, state: string) => obligations.push({ legacyRef, key, state, file: MEETINGS_DB });

  // The document text of each revision, keyed as ops-mcp stored it at registration.
  const text = new Map(src.rows("select file_id, revision, content from drive_registrations").map((r) => [`${String(r.file_id)}\u0000${String(r.revision)}`, String(r.content)]));
  const skipped: string[] = [];
  const sources = new Map<string, { id: string; file_id: string; title: string; web_link?: string; status: string; draft?: z.infer<typeof Extraction> }>();
  const legacySources = src.rows(
    "select id, source_type, external_id, content_hash, modified_at, first_seen_at, status, status_detail, attempts, metadata_json from sources order by first_seen_at, revision",
  );
  const meetingRows = src.rows("select * from meetings where match_status = 'matched' order by updated_at");
  const edited = EditedNotes.parse(JSON.parse(run.file(EDITED_NOTES) ?? "{}"));
  const meetingOf = new Map(meetingRows.map((m) => [String(m.id), String(m.calendar_event_id)]));
  const attendees = (m: Record<string, unknown>) => Attendees.parse(JSON.parse(String(m.attendees_json))).filter((a) => !a.self).map((a) => ({ name: a.name, email: a.email }));
  const links = src.rows("select meeting_id, source_id from meeting_sources");

  const decisions = src.rows("select source_id, status, score, chosen_event_id, explanation, candidates_json, decided_by from match_decisions");
  const external = src.rows("select marker, kind, issue_id, issue_ref, status, created_at from external_tasks");
  t.read("sources", legacySources.length);
  t.read("match_decisions", decisions.length);
  const unmatched = Number(src.rows("select count(*) as n from meetings where match_status <> 'matched'")[0]?.n ?? 0);
  t.read("meetings", meetingRows.length + unmatched);
  t.skipped("meetings", "never matched to a calendar event", unmatched);
  t.read("meeting_sources", links.length);
  t.read("external_tasks", external.length);
  // The notes the owner edited by hand (the stage copy's), each kept on its meeting.
  t.read("edited_notes", Object.keys(edited).length);
  const keptNotes = new Set<string>();
  await run.db.tx(async (q) => {
    await lockRevs(q.query);
    for (const r of legacySources) {
      const md = SourceMeta.parse(JSON.parse(String(r.metadata_json)));
      const fileId = String(r.external_id);
      const doc = r.source_type === "google_drive" ? text.get(`${fileId}\u0000${md.drive?.version ?? String(r.modified_at)}`) : undefined;
      // Only a Drive revision whose kept text is exactly the revision's own can be read by the new module.
      if (doc === undefined || sha256(doc) !== r.content_hash) {
        skipped.push(String(r.id));
        t.skipped("sources", "a revision the new module cannot read (local transcript, manual, or Drive text no longer kept)");
        continue;
      }
      const id = `${fileId}@${String(r.content_hash).slice(0, 12)}`;
      const status = r.status === "obsidian_write_pending" ? "matched" : String(r.status);
      if (!STATUS.has(status)) throw new Error(`legacy source ${String(r.id)} has status ${status}, which Meetings does not know`);
      const title = md.filename ?? md.title_hint ?? fileId;
      const hints = { ...(md.title_hint ? { title_hint: md.title_hint } : {}), ...(md.date_hint ? { date_hint: md.date_hint } : {}), ...(md.start_hint ? { start_hint: md.start_hint } : {}) };
      await q.query(
        `insert into sources (id, file_id, version, account, title, modified_at, web_link, content, content_hash, hints, status, detail, user_note, first_seen_at, draft, next_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15::jsonb, case when $11 in ('pending', 'matched', 'unmatched', 'failed') then '-infinity'::timestamptz end) on conflict (file_id, content_hash) do nothing`,
        [id, fileId, md.drive?.version ?? String(r.modified_at), md.drive?.account ?? null, title, r.modified_at ?? r.first_seen_at, md.drive?.web_link ?? null, doc, r.content_hash, JSON.stringify(hints), status, r.status_detail ?? null, md.user_note ?? null, r.first_seen_at, md.pending_extraction && !SPENT.has(status) ? JSON.stringify(md.pending_extraction.extraction) : null],
      );
      t.carried("sources");
      sources.set(String(r.id), { id, file_id: fileId, title, ...(md.drive?.web_link ? { web_link: md.drive.web_link } : {}), status, ...(md.pending_extraction ? { draft: md.pending_extraction.extraction } : {}) });
      if (owed(status) && r.status_detail !== "no usable content") owe(String(r.id), `source:${id}`, `source.${String(r.status)}`);
    }

    for (const r of decisions) {
      const s = sources.get(String(r.source_id));
      if (!s) {
        t.skipped("match_decisions", "its source revision is not carried");
        continue;
      }
      await q.query(
        `insert into decisions (source_id, status, score, event_id, candidates, explanation, decided_by) values ($1, $2, $3, $4, $5::jsonb, $6, $7) on conflict (source_id) do nothing`,
        [s.id, r.status, r.score ?? null, r.chosen_event_id ?? null, String(r.candidates_json), r.explanation, r.decided_by === "user" ? "owner" : "matcher"],
      );
      t.carried("match_decisions");
    }

    // The sources behind each meeting that still hold its note up, in the order a publish lists them.
    const behind = (legacyMeeting: string) => links.filter((l) => String(l.meeting_id) === legacyMeeting).flatMap((l) => sources.get(String(l.source_id)) ?? []);
    for (const m of meetingRows) {
      const id = String(m.calendar_event_id);
      // The meeting's own extraction, else the draft a vault retry kept on one of its revisions (a revision not yet published
      // keeps it on its source row, where a publish of that revision reuses it).
      const x = m.extraction_json ? Extraction.parse(JSON.parse(String(m.extraction_json))) : behind(String(m.id)).find((b) => b.draft)?.draft;
      const keyed = x && { ...x, actions: x.actions.map((a) => ({ ...a, key: a.key ?? actionKey(a.owner, a.action) })) };
      // A note the owner changed in the vault since it was generated (or one legacy adopted from the vault, with no generated hash) is
      // theirs: the text they left, never a render over it.
      const kept = m.canonical_note_path ? edited[String(m.canonical_note_path)] : undefined;
      const handEdited = kept !== undefined && (m.canonical_note_hash === null || sha256(kept) !== m.canonical_note_hash);
      // (A hand-edited note stands without an extraction: the owner's text is kept, and a later publish stores the extraction.)
      const published = Boolean((m.canonical_note_hash && keyed) || handEdited);
      const tz = m.timezone ? String(m.timezone) : "UTC";
      const note = handEdited && published ? (kept ?? null) : keyed && published
        ? renderNote(
            { title: String(m.title), start_at: String(m.start_at), end_at: String(m.end_at), timezone: tz, attendees: attendees(m).map((p) => p.name ?? p.email ?? "").filter(Boolean), html_link: m.html_link ? String(m.html_link) : null },
            keyed,
            behind(String(m.id)).filter((s) => s.status !== "superseded" && s.status !== "ignored").map((s) => ({ label: s.title, link: s.web_link ?? null })),
          )
        : null;
      const done = String(m.extraction_at ?? m.updated_at);
      const ins = await q.query(
        `insert into meetings (id, series_id, title, start_at, end_at, timezone, attendees, html_link, extraction, note, note_hash, published_at, changed_at, note_edited)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10, $11, $12, $13, $14) on conflict (id) do nothing returning rev`,
        [id, m.calendar_series_id ?? null, m.title, m.start_at, m.end_at, m.timezone ?? null, JSON.stringify(attendees(m)), m.html_link ?? null, keyed ? JSON.stringify(keyed) : null, note, note !== null ? sha256(note) : null, note !== null ? done : null, String(m.updated_at), Boolean(handEdited && published)],
      );
      t.carried("meetings");
      if (kept !== undefined) {
        keptNotes.add(String(m.canonical_note_path));
        if (handEdited && published) t.carried("edited_notes");
        else t.skipped("edited_notes", "the same as the note it generated");
      }
      // The publication its `meeting_published` event announces, so the actions stay readable by revision.
      const rev = ins.rows[0]?.rev;
      if (keyed && note !== null && rev !== undefined) {
        await q.query("insert into publications (meeting_id, rev, actions, at) values ($1, $2, $3::jsonb, $4)", [id, rev, JSON.stringify(keyed.actions), done]);
        await q.query("update meetings set pub_rev = $2 where id = $1", [id, rev]);
      }
    }

    for (const l of links) {
      const meeting = meetingOf.get(String(l.meeting_id));
      const s = sources.get(String(l.source_id));
      if (!meeting || !s) {
        t.skipped("meeting_sources", "its meeting or source revision is not carried");
        continue;
      }
      await q.query("insert into meeting_sources (meeting_id, source_id) values ($1, $2) on conflict do nothing", [meeting, s.id]);
      t.carried("meeting_sources");
    }

    // An off-calendar meeting whose document title names no date has an unknown start (the same rule as migration 0009).
    await q.query("update meetings set dated = false where id like 'unscheduled:%' and not exists (select 1 from sources s where s.id = substr(meetings.id, 13) and (s.hints->>'start_hint' is not null or s.hints->>'date_hint' is not null))");

    // Actions already filed as tasks, by the action's key: a re-published meeting files none again. The rest of the
    // legacy review and conflict tasks live on as Paperclip tasks; an open one is owed to the owner.
    const ids = new Set(meetingRows.map((m) => String(m.calendar_event_id)));
    for (const r of external) {
      const marker = String(r.marker);
      const a = /^(?:source:)?meeting:(.+):action:([0-9a-f]+)$/.exec(marker);
      if (r.kind === "action" && a && r.issue_id) {
        const meeting = a[1];
        if (!meeting || !ids.has(meeting)) {
          t.skipped("external_tasks", "an action of a meeting not carried");
          continue;
        }
        // The core's filing keys carry it: the imported task's marker `meeting:<event>:<key>` is a filing key the core answers for.
        t.carried("external_tasks");
      } else if (r.status !== "resolved") {
        owe(marker, `task:${marker}`, `external_task.${String(r.kind)}.${String(r.status)}`);
        t.skipped("external_tasks", "a review or conflict task still open: reported as owed");
      } else t.skipped("external_tasks", "a review or conflict task already resolved");
    }
    // Legacy's meeting-actions skill filed through `task_create` and left only a marker on the task (`meeting:<event>:<key>`
    // once imported), however long ago the task was completed: every such marker is a filed action, so a republished
    // meeting never files it again.
    for (const marker of Object.keys(run.idmap.markers)) {
      const a = /^meeting:(.+):([0-9a-f]+)$/.exec(marker);
      const meeting = a?.[1];
      if (!a || !meeting) continue;
      t.read("action_markers", 1);
      if (!ids.has(meeting)) {
        t.skipped("action_markers", "a meeting not carried");
        continue;
      }
      // The imported task's marker is the filing key the core answers for: nothing to record here.
      t.carried("action_markers");
    }
  });

  for (const path of Object.keys(edited)) if (!keptNotes.has(path)) t.skipped("edited_notes", "no carried meeting holds this note");
  const dropped = [
    { table: "_health", why: "liveness probe of the legacy service" },
    { table: "schema_version", why: "legacy migration bookkeeping" },
    { table: "drive_registrations", why: "each revision's text is carried on its source" },
    { table: "meeting_targets", why: "vault note paths: the notes now live on the meeting (a note edited by hand in the vault is kept as written)" },
    { table: "processing_runs", why: "run history of the legacy tools" },
    { table: "routing_memory", why: "routing of notes into the vault, which has no counterpart" },
    { table: "sync_cursors", why: "tombstone and reopen bookkeeping of the legacy warehouse writer and task reopener; the new source derives both" },
    ...(skipped.length ? [{ table: "sources", why: `${skipped.length} revisions (local transcripts, manual, or Drive text no longer kept) cannot be read by the new module; a Drive document is registered again from Drive` }] : []),
  ];
  return { counts: t.counts, obligations, dropped };
});
