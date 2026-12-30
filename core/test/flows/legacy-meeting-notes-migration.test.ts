import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// The retired ops-mcp meetings writer keyed src_meetings.meeting by mtg_<20 hex>; the module keys it by the calendar event id.
// The migration drops the carried legacy rows so src_meetings.notes serves one note per meeting.
const MIGRATION = readFileSync(new URL("../../migrations/202612301702_delete_legacy_meeting_rows.sql", import.meta.url), "utf8");
const fresh = sharedWorld(() => world(), async (w) => {
  await w.db.owner.pool.query("drop schema if exists src_meetings cascade");
});
type W = Awaited<ReturnType<typeof fresh>>;

const meetingRows = async (w: W) =>
  (await w.db.owner.pool.query("select meeting_id, calendar_event_id from src_meetings.meeting order by meeting_id")).rows;

test("the legacy meeting-notes migration is a no-op when src_meetings.meeting is absent", async () => {
  const w = await fresh();
  expect((await w.q("select to_regclass('src_meetings.meeting') as present"))[0]).toEqual({ present: null });
  await w.db.owner.pool.query(MIGRATION);
});

test("the legacy meeting-notes migration deletes legacy mtg_ rows and keeps current, unscheduled and calendar-keyed rows", async () => {
  const w = await fresh();
  await w.db.owner.tx(async (tx) => {
    await tx.query("create schema src_meetings");
    await tx.query("create table src_meetings.meeting (workspace_id uuid not null, meeting_id text not null, calendar_event_id text, primary key (workspace_id, meeting_id))");
    await tx.query(
      `insert into src_meetings.meeting (workspace_id, meeting_id, calendar_event_id) values
         ($1, 'mtg_3ba01321a96349b0819b', null),
         ($1, '2s8f0mldscpu5us05gddve73ak', '2s8f0mldscpu5us05gddve73ak'),
         ($1, 'unscheduled:abc123', null),
         ($1, 'mtg_00000000000000000000', 'mtg_00000000000000000000')`,
      [w.ws],
    );
  });

  await w.db.owner.pool.query(MIGRATION);

  const kept = [
    { meeting_id: "2s8f0mldscpu5us05gddve73ak", calendar_event_id: "2s8f0mldscpu5us05gddve73ak" },
    { meeting_id: "mtg_00000000000000000000", calendar_event_id: "mtg_00000000000000000000" },
    { meeting_id: "unscheduled:abc123", calendar_event_id: null },
  ];
  expect(await meetingRows(w)).toEqual(kept);

  await w.db.owner.pool.query(MIGRATION);
  expect(await meetingRows(w)).toEqual(kept);
});
