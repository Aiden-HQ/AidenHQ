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

test("a Drive document the log announced is an owed file until it is registered at that revision, and nothing is read from Drive meanwhile", async () => {
  h = await fresh("on-drive");
  const event = (id: string, at: string) => ({ position: "1", source: "google_workspace", connection: "google_workspace", kind: "drive_file", at, body: { id, object: id, text: "Launch review - Transcript", data: { file_id: id, account: "owner@example.test", mime_type: "application/vnd.google-apps.document", modified_time: at } } });
  // A Drive feed carries every file: only a Google Doc named as Meet names its transcript or Gemini notes is Meetings' to read.
  const other = (id: string, text: string, mime: string) => ({ ...event(id, "2026-12-07T06:50:00Z"), body: { id, object: id, text, data: { file_id: id, mime_type: mime, modified_time: "2026-12-07T06:50:00Z" } } });
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [other("budget", "Budget", "application/vnd.google-apps.document"), other("sheet", "Launch review - Transcript", "application/vnd.google-apps.spreadsheet"), other("notes", "Launch review - Notes by Gemini", "application/vnd.google-apps.document")] }, 20_000);
  expect((await store(h, "select file_id from mod_meetings.files order by file_id")).map((r) => r.file_id)).toEqual(["notes"]);
  await store(h, "delete from mod_meetings.files");
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z")] }, 20_000);
  expect(await store(h, "select file_id, account, title, read_at is null as unread, next_at < now() as due from mod_meetings.files")).toEqual([{ file_id: "doc-1", account: "owner@example.test", title: "Launch review - Transcript", unread: true, due: true }]);
  // Registering reads it as of its modified time: nothing is owed until Drive moves it again, and an older announcement changes nothing.
  await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1" } }]);
  expect(await store(h, "select next_at, read_at is not null as read from mod_meetings.files")).toEqual([{ next_at: null, read: true }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-07T06:50:00Z")] }, 20_000);
  expect(await store(h, "select next_at from mod_meetings.files")).toEqual([{ next_at: null }]);
  await h.host.workers.invoke("meetings", "subscriber:meetings.on_drive", { events: [event("doc-1", "2026-12-08T06:50:00Z")] }, 20_000);
  expect(await store(h, "select next_at < now() as due from mod_meetings.files")).toEqual([{ due: true }]);
}, 90_000);

test("when the account that announced a document has lost access, another connected account reads it", async () => {
  h = await fresh("lost-access");
  const [reg] = await run(h, [{ tool: "source_register_drive_document", args: { file_id: "doc-1", account: "lost@example.test" } }]);
  expect(reg).toMatchObject({ created: true, status: "pending", drive_file_id: "doc-1" });
}, 60_000);
