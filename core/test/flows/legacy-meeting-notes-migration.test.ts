import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { world } from "../fixture.ts";
import { sharedWorld } from "../shared-world.ts";

// The retired ops-mcp meetings writer keyed src_meetings.meeting by mtg_<20 hex>; the module keys it by the calendar event id.
// The migration drops a carried legacy row once a live row for that calendar event exists, so src_meetings.notes serves one
// note per replaced meeting while a legacy note with no replacement yet stays.
const MIGRATION = readFileSync(new URL("../../migrations/202612301702_delete_legacy_meeting_rows.sql", import.meta.url), "utf8");
const fresh = sharedWorld(() => world(), async (w) => {
  await w.db.owner.pool.query("drop schema if exists src_meetings cascade");
});
type W = Awaited<ReturnType<typeof fresh>>;

const meetingRows = async (w: W) =>
  (await w.db.owner.pool.query("select workspace_id, meeting_id, calendar_event_id from src_meetings.meeting order by workspace_id, meeting_id")).rows;

test("the legacy meeting-notes migration is a no-op when src_meetings.meeting is absent", async () => {
  const w = await fresh();
  expect((await w.q("select to_regclass('src_meetings.meeting') as present"))[0]).toEqual({ present: null });
  await w.db.owner.pool.query(MIGRATION);
});

test("the legacy meeting-notes migration is a no-op on an old-shape table without workspace_id", async () => {
  const w = await fresh();
  await w.db.owner.tx(async (tx) => {
    await tx.query("create schema src_meetings");
    await tx.query(
      "create table src_meetings.meeting (meeting_id text primary key, calendar_event_id text, deleted boolean not null default false)",
    );
    await tx.query(
      `insert into src_meetings.meeting (meeting_id, calendar_event_id, deleted) values
         ('mtg_3ba01321a96349b0819b', '2s8f0mldscpu5us05gddve73ak', false),
         ('2s8f0mldscpu5us05gddve73ak', '2s8f0mldscpu5us05gddve73ak', false)`,
    );
  });

  await w.db.owner.pool.query(MIGRATION);

  const rows = (await w.db.owner.pool.query("select meeting_id, calendar_event_id from src_meetings.meeting order by meeting_id")).rows;
  expect(rows).toEqual([
    { meeting_id: "2s8f0mldscpu5us05gddve73ak", calendar_event_id: "2s8f0mldscpu5us05gddve73ak" },
    { meeting_id: "mtg_3ba01321a96349b0819b", calendar_event_id: "2s8f0mldscpu5us05gddve73ak" },
  ]);
});

test("the legacy meeting-notes migration deletes a legacy mtg_ row only when a live row for its calendar event exists", async () => {
  const w = await fresh();
  const other = "00000000-0000-4000-8000-000000000001";
  await w.db.owner.tx(async (tx) => {
    await tx.query("create schema src_meetings");
    await tx.query(
      "create table src_meetings.meeting (workspace_id uuid not null, meeting_id text not null, calendar_event_id text, deleted boolean not null default false, primary key (workspace_id, meeting_id))",
    );
    await tx.query(
      `insert into src_meetings.meeting (workspace_id, meeting_id, calendar_event_id, deleted) values
         ($1, 'mtg_3ba01321a96349b0819b', '2s8f0mldscpu5us05gddve73ak', false),
         ($1, '2s8f0mldscpu5us05gddve73ak', '2s8f0mldscpu5us05gddve73ak', false),
         ($1, 'mtg_11111111111111111111', 'unpublishedcalendarevent00', false),
         ($1, 'mtg_22222222222222222222', null, false),
         ($1, 'mtg_33333333333333333333', 'tombstonedcalendarevent0', false),
         ($1, 'tombstonedcalendarevent0', 'tombstonedcalendarevent0', true),
         ($1, 'mtg_44444444444444444444', 'otherevent0000000000000000', false),
         ($2, 'otherevent0000000000000000', 'otherevent0000000000000000', false),
         ($1, 'mtg_00000000000000000000', 'mtg_00000000000000000000', false),
         ($1, 'unscheduled:abc123', null, false)`,
      [w.ws, other],
    );
  });

  await w.db.owner.pool.query(MIGRATION);

  const kept = [
    { workspace_id: other, meeting_id: "otherevent0000000000000000", calendar_event_id: "otherevent0000000000000000" },
    { workspace_id: w.ws, meeting_id: "2s8f0mldscpu5us05gddve73ak", calendar_event_id: "2s8f0mldscpu5us05gddve73ak" },
    { workspace_id: w.ws, meeting_id: "mtg_00000000000000000000", calendar_event_id: "mtg_00000000000000000000" },
    { workspace_id: w.ws, meeting_id: "mtg_11111111111111111111", calendar_event_id: "unpublishedcalendarevent00" },
    { workspace_id: w.ws, meeting_id: "mtg_22222222222222222222", calendar_event_id: null },
    { workspace_id: w.ws, meeting_id: "mtg_33333333333333333333", calendar_event_id: "tombstonedcalendarevent0" },
    { workspace_id: w.ws, meeting_id: "mtg_44444444444444444444", calendar_event_id: "otherevent0000000000000000" },
    { workspace_id: w.ws, meeting_id: "tombstonedcalendarevent0", calendar_event_id: "tombstonedcalendarevent0" },
    { workspace_id: w.ws, meeting_id: "unscheduled:abc123", calendar_event_id: null },
  ];
  expect(await meetingRows(w)).toEqual(kept);

  await w.db.owner.pool.query(MIGRATION);
  expect(await meetingRows(w)).toEqual(kept);
});
