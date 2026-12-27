import { expect, test } from "bun:test";
import { join } from "node:path";
import { type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { meetingsWorld } from "./world.ts";
import { EVENT, startedDaysAgo, EXTRACTION, run, connect, store, tick, published, dana, FOLLOW_UPS, GUESTS, filedFor } from "./meetings-kit.ts";

// One world for the journeys that only call tools, emptied before each; they use their own ids and read only theirs. A journey that runs
// the source's passes moves the world's clock and the source's jobs, which a restore does not rewind: each boots a world of its own (listed first).
const fresh = sharedWorld<HostWorld, [group?: string]>(
  () => meetingsWorld(),
  undefined,
  { key: (group = "") => group },
);

let h: HostWorld;

test("a history walk over the meetings source reads the meetings published inside its window, page by page", async () => {
  h = await fresh("history");
  const from = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z" };
  // Two published inside the window, one before it, one after it, and one inside it never published.
  await store(h, `insert into mod_meetings.meetings (id, title, start_at, end_at, note, published_at, changed_at) values
    ('in-1', 'One', '2026-11-01T09:00Z', '2026-11-01T10:00Z', 'n1', '2026-11-01T10:05Z', '2026-11-01T10:05Z'),
    ('in-2', 'Two', '2026-11-01T11:00Z', '2026-11-01T12:00Z', 'n2', '2026-11-01T12:05Z', '2026-11-01T12:05Z'),
    ('before', 'Before', '2026-10-31T09:00Z', '2026-10-31T10:00Z', 'n', '2026-10-31T10:05Z', '2026-10-31T10:05Z'),
    ('after', 'After', '2026-11-02T09:00Z', '2026-11-02T10:00Z', 'n', '2026-11-02T10:05Z', '2026-11-02T10:05Z'),
    ('draft', 'Draft', '2026-11-01T13:00Z', '2026-11-01T14:00Z', null, null, '2026-11-01T14:05Z')`);
  const read = async (f: Record<string, unknown>) => {
    const r = await h.host.workers.invoke("meetings", "source:meetings.fetch", { account: "default", scope: "meetings", from: f, mode: "history" }, 20_000, { bound: { connection: "meetings", account: "default" } });
    if (!("ok" in r)) throw new Error("the history read failed");
    return r.value as { page: { items: { at: string; row: { meeting_id: string } }[]; done: boolean; lost?: unknown } };
  };
  const { page } = await read(from);
  expect(page.items.map((i) => [i.row.meeting_id, i.at])).toEqual([["in-1", "2026-11-01T10:05:00.000Z"], ["in-2", "2026-11-01T12:05:00.000Z"]]);
  expect(page.done).toBe(true);
  expect(page.lost).toBeUndefined();
  // A later page starts past the last row read, so one edited out of the window between pages shifts nothing.
  const [first] = await store(h, `select to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at, rev from mod_meetings.meetings where id = 'in-1'`);
  await store(h, "update mod_meetings.meetings set changed_at = '2026-11-03T00:00Z' where id = 'in-1'");
  expect((await read({ ...from, page: `${String(first?.at)}|${String(first?.rev)}|row` })).page.items.map((i) => i.row.meeting_id)).toEqual(["in-2"]);
}, 60_000);

test("two publications between source polls are both announced once, each by its own revision", async () => {
  h = await fresh("two-pubs");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  const second = { ...EXTRACTION, summary: "The team reviewed the launch checklist and moved the beta to Tuesday." };
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
    { tool: "meeting_publish", args: { source_id: id, extraction: second } },
  ]);
  const pass = await connect(h);
  const events = await pass("both publications are announced", async () => {
    const r = await published(h!);
    return r.length === 2 && r;
  });
  const revs = (await store(h, "select rev from mod_meetings.publications order by rev")).map((r) => `meeting:evt-1:${String(r.rev)}`);
  expect((await h.q("select source_id from events.log where source = 'meetings' and kind = 'meeting_published' order by position")).map((e) => e.source_id).length).toBe(2);
  expect(events).toHaveLength(2);
  expect(revs).toHaveLength(2);
}, 90_000);

test("a publication for a meeting older than 14 days files nothing and settles; one from a few days ago still files", async () => {
  h = await fresh("stale-meeting");
  const old = { ...EVENT, id: "evt-old" };
  const [regOld, regNew] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }, { tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  const [oldId, newId] = [String(regOld?.source_id), String(regNew?.source_id)];
  await run(h, [
    { tool: "meeting_match", args: { source_id: oldId, calendar_status: "ok", events: [old] } },
    { tool: "meeting_publish", args: { source_id: oldId, extraction: EXTRACTION } },
    { tool: "meeting_match", args: { source_id: newId, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: newId, extraction: EXTRACTION } },
  ]);
  await startedDaysAgo(h, "evt-1", 3);
  await startedDaysAgo(h, "evt-old", 300);
  const pass = await connect(h);
  await pass("both publications are announced", async () => (await published(h as HostWorld)).length === 2);
  const filed = (id: string) => h!.q("select m.marker from core.task_markers m where m.filer = 'meetings' and m.marker like $1", [`meeting:${id}:%`]);
  await until("the recent meeting's actions are filed", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await filed("evt-1")).length === 2;
  }, 60_000);
  await store(h, "update mod_meetings.publications set next_at = now()");
  await until("both publications settle", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await store(h!, "select filed_at from mod_meetings.publications")).every((p) => p.filed_at != null);
  }, 240_000);
  expect(await filed("evt-old")).toHaveLength(0);
}, 240_000);

test("a meeting the owner organised files each other attendee's commitment, but not one whose person is ambiguous", async () => {
  h = await fresh("owner-organised");
  const filed = await filedFor(h, "doc-1", { ...EVENT, attendees: GUESTS }, FOLLOW_UPS);
  expect(filed.map((t) => t.labels[0])).toEqual(["meeting-action", "waiting-on", "waiting-on", "meeting-action"]);
  expect(filed[3]?.title).toBe("Track the KPI");
  expect(filed.map((t) => t.title).join("|")).not.toContain("Alex");
}, 300_000);

test("a meeting someone else organised files only the commitments owed to the owner", async () => {
  h = await fresh("other-organised");
  const filed = await filedFor(h, "doc-1", { ...EVENT, organizer: { email: "dana@example.test" }, attendees: GUESTS }, FOLLOW_UPS);
  expect(filed.map((t) => t.labels[0])).toEqual(["meeting-action", "waiting-on"]);
  expect(filed[1]?.title).toContain("Send the deck");
  expect((await store(h, "select organized_by_owner from mod_meetings.meetings where id = 'evt-1'"))[0]?.organized_by_owner).toBe(false);
}, 300_000);

test("an off-calendar document with no date in its title has an unknown start and files nothing", async () => {
  h = await fresh("off-calendar-undated");
  const filed = await filedFor(h, "doc-undated", undefined, EXTRACTION, "Coffee with Dana");
  expect(filed).toEqual([]);
  expect((await store(h, "select dated from mod_meetings.meetings"))[0]?.dated).toBe(false);
}, 300_000);

test("a publication that predates `mine` files only the owner's own actions, never another person's commitment", async () => {
  h = await fresh("legacy-pub");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(reg?.source_id);
  await run(h, [
    { tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } },
    { tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } },
  ]);
  await store(h, "update mod_meetings.publications set legacy = true");
  await startedDaysAgo(h, "evt-1", 3);
  const pass = await connect(h);
  await pass("the publication is announced", async () => (await published(h as HostWorld)).length === 1);
  const filed = () => h!.q("select t.labels, m.marker from core.task_markers m join core.tasks t on t.id = m.task_id where m.filer = 'meetings' and m.marker like 'meeting:evt-1:%'");
  await until("the owner's own action is filed", async () => {
    await tick(h!);
    await h!.core.pass();
    return (await filed()).length >= 1;
  }, 60_000);
  expect((await filed()).map((t) => t.labels)).toEqual([["meeting-action"]]);
}, 240_000);

test("a deadline correction reconciles the already-filed action in place", async () => {
  h = await fresh("deadline-correction");
  await filedFor(h, "doc-1", EVENT, EXTRACTION);
  const filed = async () =>
    (await h!.q(
      `select t.id, t.body, t.priority, m.evidence
         from core.task_markers m join core.tasks t on m.workspace_id = t.workspace_id and m.task_id = t.id
        where m.filer = 'meetings' and m.marker like 'meeting:evt-1:%' and t.title = 'Send the budget to finance'`,
    ))[0] as { id: string; body: string; priority: string; evidence: Record<string, unknown> } | undefined;
  const before = await filed();
  expect(before).toMatchObject({ body: expect.stringContaining("Deadline: Friday (2026-12-11)"), priority: "high", evidence: { deadline: "Friday", due: "2026-12-11" } });
  await run(h, [{ tool: "meeting_note_correct", args: { meeting_id: "evt-1", find: "(due: Friday)", replace: "(due: Monday)" } }]);
  const pass = await connect(h);
  await pass("the correction is announced", async () => (await published(h!)).length === 2);
  await until("the corrected publication settles", async () => {
    await store(h!, "update mod_meetings.publications set next_at = now() where filed_at is null");
    await tick(h!);
    await h!.core.pass();
    return (await store(h!, "select 1 from mod_meetings.publications where meeting_id = 'evt-1' and filed_at is null"))[0] === undefined;
  }, 240_000);
  const after = await filed();
  expect(after?.id).toBe(before?.id);
  expect(after).toMatchObject({ priority: "medium" });
  expect(String(after?.body)).toContain("Deadline: Monday");
  expect(String(after?.body)).not.toContain("Deadline: Friday");
  expect(after?.evidence).not.toHaveProperty("due");
}, 300_000);

test("a Drive document the log announced is an owed file until it is registered at that revision, and nothing is read from Drive meanwhile", async () => {
  h = await fresh("on-drive");
  let position = 0;
  const event = (id: string, at: string, revision?: string, modified = true) => ({ position: String(++position), source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id, object: id, text: "Launch review - Transcript", ...(revision ? { revision } : {}), data: { file_id: id, account: "owner@example.test", mime_type: "application/vnd.google-apps.document", ...(modified ? { modified_time: at } : {}) } } });
  // A Drive feed carries every file: only a Google Doc named as Meet names its transcript or Gemini notes is Meetings' to read.
  const other = (id: string, text: string, mime: string) => ({ ...event(id, "2026-12-07T06:50:00Z", "r1"), body: { id, object: id, text, revision: "r1", data: { file_id: id, mime_type: mime, modified_time: "2026-12-07T06:50:00Z" } } });
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [other("budget", "Budget", "application/vnd.google-apps.document"), other("sheet", "Launch review - Transcript", "application/vnd.google-apps.spreadsheet"), other("notes", "Launch review - Notes by Gemini", "application/vnd.google-apps.document")] }, 20_000);
  expect((await store(h, "select file_id from mod_meetings.files order by file_id")).map((r) => r.file_id)).toEqual(["notes"]);
  await store(h, "delete from mod_meetings.files");
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z", "r1")] }, 20_000);
  expect(await store(h, "select file_id, account, title, listed_revision, read_revision, read_at is null as unread, next_at < now() as due, next_at > now() - interval '1 minute' as recent from mod_meetings.files")).toEqual([{ file_id: "doc-1", account: "owner@example.test", title: "Launch review - Transcript", listed_revision: "r1", read_revision: null, unread: true, due: true, recent: true }]);
  // Registering reads the announced revision: nothing is owed until a newer revision is announced.
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(await store(h, "select next_at, listed_revision, read_revision from mod_meetings.files")).toEqual([{ next_at: null, listed_revision: "r1", read_revision: "r1" }]);
  // The same revision announced again changes nothing, even with no modified time and a later log time.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z", "r1")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T09:00:00Z", "r1", false)] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files")).toEqual([{ next_at: null }]);
  // A claim another run left behind cannot list a file that run has already read.
  await store(h, "update mod_meetings.files set claim = 'stale', claim_until = now() + interval '30 minutes'");
  const [scan] = await run(h, [{ tool: "meetings_scan", args: { claim: "stale" } }]);
  expect(scan?.files).toBeUndefined();
}, 90_000);

test("a genuinely newer announced revision is due once, and the read of it settles the file", async () => {
  h = await fresh("newer-revision");
  let position = 0;
  const announced = (revision: string, at: string, modified = true) => ({ position: String(++position), source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id: "doc-rev", object: "doc-rev", text: "Launch review - Transcript", revision, data: { file_id: "doc-rev", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", ...(modified ? { modified_time: at } : {}) } } });
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r1", "2026-12-07T06:50:00Z")] }, 20_000);
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  expect(await store(h, "select next_at, listed_revision, read_revision from mod_meetings.files")).toEqual([{ next_at: null, listed_revision: "r1", read_revision: "r1" }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r2", "2026-12-07T08:00:00Z")] }, 20_000);
  expect(await store(h, "select next_at < now() as due, listed_revision, read_revision from mod_meetings.files")).toEqual([{ due: true, listed_revision: "r2", read_revision: "r1" }]);
  // Replaying r2 with no modified time and a later log time keeps the one owed revision, not another one.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r2", "2026-12-07T10:00:00Z", false)] }, 20_000);
  expect(await store(h, "select next_at < now() as due, listed_revision from mod_meetings.files")).toEqual([{ due: true, listed_revision: "r2" }]);
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-rev" } }]);
  expect(await store(h, "select next_at, listed_revision, read_revision from mod_meetings.files")).toEqual([{ next_at: null, listed_revision: "r2", read_revision: "r2" }]);
}, 90_000);

test("an announcement in another revision domain gets one confirming read before it settles", async () => {
  h = await fresh("mixed-revision");
  const announced = { position: "1", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at: "2026-12-07T06:50:00Z", body: { id: "doc-1", object: "doc-1", text: "Launch review - Transcript", revision: "9", data: { file_id: "doc-1", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: "2026-12-07T06:50:00Z" } } };
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced] }, 20_000);
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(await store(h, "select next_at < now() as due, listed_revision, read_revision from mod_meetings.files")).toEqual([{ due: true, listed_revision: "9", read_revision: "r1" }]);
  // The version and the read revision cannot be ordered, so this read does not count as confirming the announcement.
  await store(h, "update mod_meetings.files set claim = 'mixed', claim_until = now() + interval '30 minutes'");
  const [scan] = await run(h, [{ tool: "meetings_scan", args: { claim: "mixed" } }]);
  expect(scan?.files).toEqual([{ file_id: "doc-1", account: "owner@example.test", title: "Launch review (2026-12-07 10:00 GMT+04:00) - Transcript", listed_revision: "9", listed_at: "2026-12-07T06:50:00.000Z" }]);
  // The next read finds the same revision: the announcement is at or before it, and the file settles at what was read.
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(await store(h, "select next_at, listed_revision, read_revision from mod_meetings.files")).toEqual([{ next_at: null, listed_revision: "r1", read_revision: "r1" }]);
}, 90_000);

test("a mixed-domain announcement that landed after the read began is not confirmed by that read", async () => {
  h = await fresh("mixed-in-flight");
  // The read began before the version was announced, so it may have read content older than the announcement.
  await store(h, "insert into mod_meetings.files (file_id, title, listed_at, read_at, listed_revision, read_revision, announced_at, next_at) values ('doc-inflight','Launch review - Transcript','2026-12-07T06:50:00Z','2026-12-07T07:00:00Z','9','r1', now() + interval '1 hour', '-infinity')");
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-inflight" } }]);
  expect(await store(h, "select next_at < now() as due, listed_revision, read_revision from mod_meetings.files where file_id = 'doc-inflight'")).toEqual([{ due: true, listed_revision: "9", read_revision: "r1" }]);
  // A read that starts after the announcement confirms it and settles the file at what it read.
  await store(h, "update mod_meetings.files set announced_at = now() - interval '1 second' where file_id = 'doc-inflight'");
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-inflight" } }]);
  expect(await store(h, "select next_at, listed_revision, read_revision from mod_meetings.files where file_id = 'doc-inflight'")).toEqual([{ next_at: null, listed_revision: "r1", read_revision: "r1" }]);
}, 90_000);

test("an announced file no run registers is re-claimed after its backoff, not at the next lease", async () => {
  h = await fresh("file-backoff");
  const announced = { position: "1", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at: "2026-12-07T06:50:00Z", body: { id: "doc-1", object: "doc-1", text: "Launch review - Transcript", revision: "r1", data: { file_id: "doc-1", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: "2026-12-07T06:50:00Z" } } };
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced] }, 20_000);
  const work = (position: string) => h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [{ position, source: "meetings", connection: "meetings", kind: "meetings.due", at: "2026-12-07T07:00:00Z", body: {} }] }, 20_000);
  await work("1");
  expect(await store(h, "select claim, fails, next_at > now() as waits from mod_meetings.files")).toEqual([{ claim: "1", fails: 1, waits: true }]);
  // Its lease ends before the backoff does: the next pass does not claim it again.
  await store(h, "update mod_meetings.files set claim_until = now() - interval '1 second'");
  await work("2");
  expect(await store(h, "select claim, fails from mod_meetings.files")).toEqual([{ claim: "1", fails: 1 }]);
  // Once the backoff has passed, the still-unread file is claimed again, one failure further.
  await store(h, "update mod_meetings.files set next_at = now() - interval '1 second'");
  await work("3");
  expect(await store(h, "select claim, fails from mod_meetings.files")).toEqual([{ claim: "3", fails: 2 }]);
}, 90_000);

test("a due Drive file is set aside at its scanned revision and a newer announcement is due again", async () => {
  h = await fresh("file-set-aside");
  let position = 0;
  const announced = (revision: string, at: string) => ({ position: String(++position), source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id: "doc-1", object: "doc-1", text: "Launch review - Transcript", revision, data: { file_id: "doc-1", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: at } } });
  const work = (position: string) => h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [{ position, source: "meetings", connection: "meetings", kind: "meetings.due", at: "2026-12-07T07:00:00Z", body: {} }] }, 20_000);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r1", "2026-12-07T06:50:00Z")] }, 20_000);
  await work("1");
  const [listed] = await run(h, [{ tool: "meetings_scan", args: { claim: "1" } }]);
  expect(listed?.files).toEqual([{ file_id: "doc-1", account: "owner@example.test", title: "Launch review - Transcript", listed_revision: "r1", listed_at: "2026-12-07T06:50:00.000Z" }]);
  // A newer announcement landed after the scan: the stale listed_revision is refused and the file stays owed.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r2", "2026-12-07T07:30:00Z")] }, 20_000);
  const [stale] = await run(h, [{ tool: "source_set_aside_file", args: { file_id: "doc-1", listed_revision: "r1", listed_at: "2026-12-07T06:50:00.000Z", reason: "historical resync" } }]);
  expect(String(stale?.refused)).toMatch(/the file changed since it was scanned; scan again/);
  expect(await store(h, "select listed_revision, read_revision, next_at < now() as due, claim from mod_meetings.files where file_id = 'doc-1'")).toEqual([{ listed_revision: "r2", read_revision: null, due: true, claim: "1" }]);
  // Setting aside the revision that is now listed settles the file; it is no longer listed or claimed.
  const [dismissed, missing] = await run(h, [
    { tool: "source_set_aside_file", args: { file_id: "doc-1", listed_revision: "r2", listed_at: "2026-12-07T07:30:00.000Z", reason: "historical resync older than the last processed meeting" } },
    { tool: "source_set_aside_file", args: { file_id: "doc-nope", listed_revision: "r1", listed_at: "2026-12-07T06:50:00.000Z", reason: "missing file" } },
  ]);
  expect(dismissed).toEqual({ file_id: "doc-1", status: "set_aside" });
  expect(String(missing?.refused)).toMatch(/no announced file/);
  expect(await store(h, "select listed_revision, read_revision, read_at is not null as read, next_at, claim, claim_until, fails, why from mod_meetings.files where file_id = 'doc-1'")).toEqual([
    { listed_revision: "r2", read_revision: "r2", read: true, next_at: null, claim: null, claim_until: null, fails: 0, why: "historical resync older than the last processed meeting" },
  ]);
  const [afterAside] = await run(h, [{ tool: "meetings_scan", args: { claim: "1" } }]);
  expect(afterAside?.files).toBeUndefined();
  await work("2");
  expect(await store(h, "select claim, fails from mod_meetings.files where file_id = 'doc-1'")).toEqual([{ claim: null, fails: 0 }]);
  // The same revision announced again stays set aside; a newer one is due and claimed again.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r2", "2026-12-07T08:00:00Z")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files where file_id = 'doc-1'")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [announced("r3", "2026-12-07T08:30:00Z")] }, 20_000);
  expect(await store(h, "select listed_revision, read_revision, next_at < now() as due from mod_meetings.files where file_id = 'doc-1'")).toEqual([{ listed_revision: "r3", read_revision: "r2", due: true }]);
  await work("3");
  expect(await store(h, "select claim, fails from mod_meetings.files where file_id = 'doc-1'")).toEqual([{ claim: "3", fails: 1 }]);
}, 90_000);

test("a file announced with no revision is set aside with a null listed_revision and keeps its earlier read time", async () => {
  h = await fresh("file-set-aside-null");
  await store(h, "insert into mod_meetings.files (file_id, title, listed_at, read_at, next_at, claim, claim_until) values ('doc-null', 'Launch review - Transcript', '2026-12-09T06:50:00Z', '2026-12-09T07:00:00Z', '-infinity', 'c1', now() + interval '30 minutes')");
  const [scan] = await run(h, [{ tool: "meetings_scan", args: { claim: "c1" } }]);
  expect(scan?.files).toEqual([{ file_id: "doc-null", account: null, title: "Launch review - Transcript", listed_revision: null, listed_at: "2026-12-09T06:50:00.000Z" }]);
  const [stale, moved] = await run(h, [
    { tool: "source_set_aside_file", args: { file_id: "doc-null", listed_revision: "r1", listed_at: "2026-12-09T06:50:00.000Z", reason: "no note needed" } },
    { tool: "source_set_aside_file", args: { file_id: "doc-null", listed_revision: null, listed_at: "2026-12-09T08:00:00.000Z", reason: "no note needed" } },
  ]);
  expect(String(stale?.refused)).toMatch(/the file changed since it was scanned; scan again/);
  expect(String(moved?.refused)).toMatch(/the file changed since it was scanned; scan again/);
  const [aside] = await run(h, [{ tool: "source_set_aside_file", args: { file_id: "doc-null", listed_revision: null, listed_at: "2026-12-09T06:50:00.000Z", reason: "historical resync" } }]);
  expect(aside).toEqual({ file_id: "doc-null", status: "set_aside" });
  expect(await store(h, `select listed_revision, read_revision, to_char(read_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as read_at, next_at, claim, why from mod_meetings.files where file_id = 'doc-null'`)).toEqual([
    { listed_revision: null, read_revision: null, read_at: "2026-12-09T07:00:00.000Z", next_at: null, claim: null, why: "historical resync" },
  ]);
  // A revisionless replay at the settled time does not re-arm the file; a newer modified time does.
  const revisionless = (position: string, at: string) => ({ position, source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id: "doc-null", object: "doc-null", text: "Launch review - Transcript", data: { file_id: "doc-null", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: at } } });
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [revisionless("1", "2026-12-09T07:00:00Z")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files where file_id = 'doc-null'")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [revisionless("2", "2026-12-09T08:00:00Z")] }, 20_000);
  expect(await store(h, "select listed_revision, read_revision, next_at < now() as due from mod_meetings.files where file_id = 'doc-null'")).toEqual([{ listed_revision: null, read_revision: null, due: true }]);
  // A later announcement with a revision re-arms the file.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [{ position: "3", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at: "2026-12-09T08:00:00Z", body: { id: "doc-null", object: "doc-null", text: "Launch review - Transcript", revision: "r1", data: { file_id: "doc-null", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: "2026-12-09T08:00:00Z" } } }] }, 20_000);
  expect(await store(h, "select listed_revision, read_revision, next_at < now() as due from mod_meetings.files where file_id = 'doc-null'")).toEqual([{ listed_revision: "r1", read_revision: null, due: true }]);
}, 60_000);

test("an unversioned file read once is due again when a revisionless announcement names a newer modified time", async () => {
  h = await fresh("file-unversioned-rearm");
  const revisionless = (position: string, at: string) => ({ position, source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id: "doc-undated-rev", object: "doc-undated-rev", text: "Coffee chat - Notes by Gemini", data: { file_id: "doc-undated-rev", account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: at } } });
  const work = (position: string) => h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [{ position, source: "meetings", connection: "meetings", kind: "meetings.due", at: "2026-12-07T07:00:00Z", body: {} }] }, 20_000);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [revisionless("1", "2026-12-07T06:50:00Z")] }, 20_000);
  await work("1");
  const [first] = await run(h, [{ tool: "meetings_scan", args: { claim: "1" } }]);
  expect(first?.files).toEqual([{ file_id: "doc-undated-rev", account: "owner@example.test", title: "Coffee chat - Notes by Gemini", listed_revision: null, listed_at: "2026-12-07T06:50:00.000Z" }]);
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated-rev" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending" });
  expect(await store(h, "select listed_revision, read_revision, next_at from mod_meetings.files where file_id = 'doc-undated-rev'")).toEqual([{ listed_revision: null, read_revision: "r1", next_at: null }]);
  // A replay of the same announcement stays settled; a newer modified time is due and handed again.
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [revisionless("2", "2026-12-07T06:50:00Z")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files where file_id = 'doc-undated-rev'")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [revisionless("3", "2026-12-07T09:30:00Z")] }, 20_000);
  expect(await store(h, "select listed_revision, read_revision, next_at < now() as due from mod_meetings.files where file_id = 'doc-undated-rev'")).toEqual([{ listed_revision: null, read_revision: "r1", due: true }]);
  await work("2");
  const [again] = await run(h, [{ tool: "meetings_scan", args: { claim: "2" } }]);
  expect(again?.files).toEqual([{ file_id: "doc-undated-rev", account: "owner@example.test", title: "Coffee chat - Notes by Gemini", listed_revision: null, listed_at: "2026-12-07T09:30:00.000Z" }]);
  const [reg2] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-undated-rev" } }]);
  expect(reg2).toMatchObject({ created: true, status: "pending" });
  expect(await store(h, "select listed_revision, read_revision, next_at from mod_meetings.files where file_id = 'doc-undated-rev'")).toEqual([{ listed_revision: null, read_revision: "r2", next_at: null }]);
}, 60_000);

test("a retried due batch replays the enqueue for rows it already claimed", async () => {
  h = await fresh("delivery-retry");
  await store(h, `insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, next_at)
    values ('retry-source', 'doc-retry', 'r1', 'Launch review', '2026-12-07T06:50:00Z', 'Meeting text', 'hash-retry', 'pending', '-infinity')`);
  const due = { position: "991", source: "meetings", connection: "meetings", kind: "meetings.due", actor: { kind: "system" }, at: "2026-12-07T07:00:00Z", body: {} };
  const deliver = async () => {
    const r = await h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [due] }, 20_000);
    if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
    return r.value;
  };
  const first = await deliver();
  expect(first).toEqual([expect.objectContaining({ position: "991", kind: "enqueue", routine: "meetings.meeting-work" })]);
  expect(await deliver()).toEqual(first);
  expect(await store(h, "select position, effects from mod_meetings.deliveries")).toEqual([{ position: "own|991", effects: first }]);
  expect(await store(h, "select claim from mod_meetings.sources where id = 'retry-source'")).toEqual([{ claim: "991" }]);
}, 60_000);

test("a retried due batch replays a publication's task filings after backing it off", async () => {
  h = await fresh("publication-delivery-retry");
  const [registered] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  const id = String(registered?.source_id);
  await run(h, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [EVENT] } }]);
  await startedDaysAgo(h, "evt-1", 3);
  await run(h, [{ tool: "meeting_publish", args: { source_id: id, extraction: EXTRACTION } }]);
  const due = { position: "992", source: "meetings", connection: "meetings", kind: "meetings.due", actor: { kind: "system" }, at: "2026-12-07T07:00:00Z", body: {} };
  const deliver = async () => {
    const r = await h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [due] }, 20_000);
    if (!("ok" in r)) throw new Error(`subscriber failed: ${r.why}`);
    return r.value;
  };
  const first = await deliver();
  expect(first).toEqual([
    expect.objectContaining({ position: "992", kind: "create_task", title: "Send the budget to finance" }),
    expect.objectContaining({ position: "992", kind: "create_task", title: "Dana Example: Book the venue for the offsite" }),
  ]);
  expect(await deliver()).toEqual(first);
  expect(await store(h, "select fails, next_at > now() as waits from mod_meetings.publications")).toEqual([{ fails: 1, waits: true }]);
  expect(await store(h, "select effects from mod_meetings.deliveries where position = 'own|992'")).toEqual([{ effects: first }]);
}, 90_000);

test("a refusal after a read keeps the file owed for its scheduled retry", async () => {
  h = await fresh("refusal-retry");
  await store(h, "insert into mod_meetings.files (file_id, title, listed_at, read_at, listed_revision, read_revision, next_at) values ('doc-gone','Launch review - Transcript','2026-12-07T06:50:00Z','2026-12-07T07:00:00Z','r1','r1',null)");
  const [refused] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-gone" } }]);
  expect(String(refused?.refused)).toMatch(/404/);
  expect(await store(h, "select read_revision, next_at > now() + interval '23 hours' as retry from mod_meetings.files where file_id = 'doc-gone'")).toEqual([{ read_revision: null, retry: true }]);
  const work = (position: string) => h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [{ position, source: "meetings", connection: "meetings", kind: "meetings.due", at: "2026-12-07T08:00:00Z", body: {} }] }, 20_000);
  await work("1");
  expect(await store(h, "select claim from mod_meetings.files where file_id = 'doc-gone'")).toEqual([{ claim: null }]);
  await store(h, "update mod_meetings.files set next_at = now() - interval '1 second' where file_id = 'doc-gone'");
  await work("2");
  expect(await store(h, "select claim from mod_meetings.files where file_id = 'doc-gone'")).toEqual([{ claim: "2" }]);
}, 90_000);

test("when the account that announced a document has lost access, another connected account reads it", async () => {
  h = await fresh("lost-access");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1", account: "lost@example.test" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending", drive_file_id: "doc-1" });
}, 60_000);
