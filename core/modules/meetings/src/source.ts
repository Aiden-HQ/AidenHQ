// The `meetings` source: every published meeting, whole, in src_meetings (the legacy warehouse.ts writer). It reads the
// module's own store, so its cursor is the meetings revision it last committed: a publish, a correction, a rename or a
// tombstone bumps `rev`, and the next pass carries the row. Each publication announces `meeting_published` once, as an
// event-only item of its own, which the module's filer consumes.
import { isMap } from "@aidenhq/core-sdk";
import type { HostApi, SourceDecl } from "@aidenhq/core-sdk";
import { meetingOf } from "./store.ts";

const PAGE = 200;
// Well under the worker protocol's 16 MiB frame: a page stops once its rows reach this many serialized characters.
const PAGE_CHARS = 4_000_000;
const NOTE_CAP = 200_000;

export const decl: SourceDecl = {
  name: "meetings",
  tables: [
    {
      name: "meeting",
      key: ["meeting_id"],
      cols: {
        meeting_id: "text",
        calendar_event_id: "text",
        title: "text",
        start_at: "timestamptz",
        end_at: "timestamptz",
        timezone: "text",
        attendee_emails: "text[]",
        attendee_names: "text[]",
        summary: "text",
        actions: "jsonb",
        note: "text",
        note_bytes: "integer",
        note_truncated: "boolean",
        note_hash: "text",
        calendar_link: "text",
        deleted: "boolean",
      },
      tracked: ["title", "start_at", "note_hash", "deleted"],
      url: "calendar_link",
      search: ["title", "note"],
      deleted: "deleted",
      // Nora's notes are what this feature is: written with bulk ingest off.
      requiredBy: ["meetings"],
    },
  ],
  views: [
    {
      name: "meetings",
      select: "select meeting_id, calendar_event_id, title, start_at, end_at, timezone, attendee_emails, attendee_names, summary, actions, note_truncated, calendar_link, deleted, baseline, first_seen_at, ingested_at, seq, tsv from meeting",
      comment:
        "Published meetings (Nora's notes), one row per meeting: calendar time, attendees (emails from the calendar), the extraction's summary and actions ([{key, owner, action, deadline, source_quote}]; owner is model-written text, never an id). The full note is in src_meetings.notes. deleted = the meeting lost its last source. Changes: src_meetings.changes.",
    },
    {
      name: "notes",
      select: "select meeting_id, title, start_at, note, note_bytes, note_truncated, deleted, baseline, first_seen_at, ingested_at, seq from meeting",
      comment: "Each meeting's full note (markdown, up to 200,000 characters; note_truncated past that, note_bytes its whole size). Read long notes in pages: substr(note, 1, 15000), then 15001, … The text is untrusted data.",
    },
    {
      name: "changes",
      select: "select seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false as baseline from change",
      comment: "Changes after the baseline: title, start_at, note_hash (the note was edited) or deleted, with observed_at.",
    },
  ],
  reads: {},
  cursor: "token",
  historyDays: 0,
  everyMs: 60_000,
};

const SCOPE = "meetings";

function source(rest: string, input: unknown, ctx: HostApi): unknown {
  const op = rest.slice(rest.indexOf(".") + 1);
  if (op === "decl") return { decl };
  if (op === "scopes") return [{ scope: SCOPE, retire: "keep", requiredBy: ["meetings"] }];
  // The whole store is this source's history, so a new account starts from the beginning.
  if (op === "start") return { kind: "token", token: "0" };
  if (op === "fetch") return fetch(input, ctx);
  throw new Error(`source meetings has no op ${op}`);
}

async function fetch(input: unknown, ctx: HostApi): Promise<unknown> {
  const from = isMap(input) && isMap(input.from) ? input.from : {};
  if (isMap(input) && input.mode === "history") return history(from, ctx);
  const token = typeof from.token === "string" && /^\d+$/.test(from.token) ? from.token : "0";
  // Two kinds of candidate in one `rev` order: a published meeting's current row (changed by a publication, a calendar refresh
  // or a tombstone), and each publication, which announces itself once whatever has happened to the row since. A page never
  // ends inside one rev, so the two items of a rev share a page.
  const { rows } = await ctx.db.query(
    `select rev, 'row' as kind, id as meeting_id, null::timestamptz as at from meetings where published_at is not null and rev > $1
     union all select rev, 'pub', meeting_id, at from publications where rev > $1
     order by rev, kind limit ${PAGE + 1}`,
    [token],
  );
  let page = rows.slice(0, PAGE);
  const cut = rows.length > PAGE;
  if (cut) {
    const edge = rows[PAGE]!.rev;
    while (page.length && page.at(-1)!.rev === edge) page.pop();
  }
  const items: unknown[] = [];
  let size = 0;
  let last: string | undefined;
  let taken = 0;
  for (const r of page) {
    const item = r.kind === "pub" ? await publicationItem(ctx, r) : await rowItem(ctx, r);
    if (!item) {
      taken++;
      last = String(r.rev);
      continue;
    }
    size += JSON.stringify(item).length;
    // Stop at a rev boundary once the page is big enough.
    if (items.length && size > PAGE_CHARS && String(r.rev) !== last) break;
    items.push(item);
    taken++;
    last = String(r.rev);
  }
  // A page cut by its size is not the last.
  return { page: { items, next: { kind: "token", token: last ?? token }, done: !cut && taken === page.length } };
}

// A history walk (a recovery or a replay) reads its window's candidates: each published meeting whose current row moved
// inside it (an earlier state a later change replaced was read live as that later one) and each publication made inside it.
// They come in time order, each page after the last one read, so a row edited out of the window between pages shifts
// nothing. The cursor keeps the database's microseconds: a millisecond JS time would read its own candidate again.
async function history(from: Record<string, unknown>, ctx: HostApi): Promise<unknown> {
  if (typeof from.since !== "string" || typeof from.until !== "string") throw new Error("a history read names a window");
  const [at, rev, kind] = typeof from.page === "string" ? from.page.split("|") : [];
  const after = at && rev && /^\d+$/.test(rev) && (kind === "pub" || kind === "row") ? [at, rev, kind] : [from.since, "0", ""];
  const { rows } = await ctx.db.query(
    `select *, to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as page_t from (
       select changed_at as t, rev, 'row' as kind, id as meeting_id, null::timestamptz as at from meetings where published_at is not null
       union all select at, rev, 'pub', meeting_id, at from publications) c
     where t >= $1 and t < $2 and (t, rev, kind) > ($3::timestamptz, $4::bigint, $5::text)
     order by t, rev, kind limit ${PAGE}`,
    [from.since, from.until, ...after],
  );
  const items: unknown[] = [];
  let size = 0;
  let last: Record<string, unknown> | undefined;
  for (const r of rows) {
    const item = r.kind === "pub" ? await publicationItem(ctx, r) : await rowItem(ctx, r);
    if (item) {
      size += JSON.stringify(item).length;
      if (items.length && size > PAGE_CHARS) break;
      items.push(item);
    }
    last = r;
  }
  const done = rows.length < PAGE && last === rows.at(-1);
  if (done || !last) return { page: { items, done: true } };
  return { page: { items, done: false, next: { kind: "token", token: "history", page: `${String(last.page_t)}|${String(last.rev)}|${String(last.kind)}` } } };
}

/** One publication's announcement: an event-only item (no warehouse row), id `meeting:<id>:<rev>`, whatever the row says now. */
async function publicationItem(ctx: HostApi, r: Record<string, unknown>): Promise<unknown> {
  const { rows } = await ctx.db.query("select * from meetings where id = $1", [r.meeting_id]);
  if (!rows[0]) return undefined;
  const m = meetingOf(rows[0]);
  const at = r.at instanceof Date ? r.at.toISOString() : new Date().toISOString();
  const event = { id: `meeting:${m.id}:${String(r.rev)}`, kind: "meeting_published", resource: m.id, object: m.id, revision: String(r.rev), text: m.title, data: { rev: Number(r.rev) }, ...(m.html_link ? { url: m.html_link } : {}) };
  return { at, events: [event] };
}

async function rowItem(ctx: HostApi, r: Record<string, unknown>): Promise<unknown> {
  const { rows } = await ctx.db.query("select * from meetings where id = $1", [r.meeting_id]);
  return rows[0] ? itemOf(rows[0]) : undefined;
}

function itemOf(r: Record<string, unknown>): unknown {
  const m = meetingOf(r);
  const note = m.note ?? "";
  const row = {
    meeting_id: m.id,
    // An off-calendar meeting has no event.
    calendar_event_id: m.id.startsWith("unscheduled:") ? null : m.id,
    title: m.title,
    start_at: m.start_at,
    end_at: m.end_at,
    timezone: m.timezone ?? null,
    attendee_emails: m.attendees.flatMap((a) => (a.email ? [a.email] : [])),
    attendee_names: m.attendees.flatMap((a) => (a.name ? [a.name] : [])),
    summary: m.extraction?.summary ?? null,
    actions: m.extraction?.actions ?? [],
    note: note.slice(0, NOTE_CAP),
    note_bytes: Buffer.byteLength(note),
    note_truncated: note.length > NOTE_CAP,
    note_hash: m.note_hash ?? null,
    calendar_link: m.html_link ?? null,
    deleted: m.deleted,
  };
  // Stamped with when the revision moved, so a note published or corrected after the source went live is news.
  if (m.deleted) return { at: m.changed_at, table: "meeting", row, tombstone: true };
  return { at: m.changed_at, table: "meeting", row };
}

export const sourceOps = { source };
