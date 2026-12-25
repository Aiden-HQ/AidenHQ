import { expect, test } from "bun:test";
import { type HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { meetingsWorld } from "./world.ts";
import { store } from "./meetings-kit.ts";

const fresh = sharedWorld<HostWorld>(() => meetingsWorld());

type Effect = Record<string, unknown>;
const due = (position: string) => ({
  position,
  source: "meetings",
  connection: "meetings",
  kind: "meetings.due",
  actor: { kind: "system" },
  at: "2026-12-16T10:00:00Z",
  body: {},
});

async function invoke(h: HostWorld, position: string, deadlineMs = 30_000): Promise<Effect[]> {
  const r = await h.host.workers.invoke("meetings", "subscriber:meetings.own", { events: [due(position)] }, deadlineMs, {});
  if (!("ok" in r)) throw new Error(`own failed: ${r.why}`);
  return r.value as Effect[]; // as: effects the test asserts on next
}

async function lockOf(h: HostWorld, statement: string): Promise<() => Promise<void>> {
  const c = await h.db.owner.pool.connect();
  await c.query("begin");
  await c.query(statement);
  return async () => {
    await c.query("rollback").catch(() => undefined);
    c.release();
  };
}

// A cut transaction's worker rollback finishes after the lock is released; wait for its statement to end before the next pass.
async function settled(h: HostWorld): Promise<void> {
  await until(
    "the cut statement to roll back",
    async () => {
      const r = await h.db.owner.pool.query("select 1 from pg_stat_activity where datname = current_database() and usename like '%meetings%' and state <> 'idle' limit 1");
      return r.rowCount === 0 || undefined;
    },
    10_000,
  );
}

test("an own pass skips a locked publication, is cut in hand() with a continuation, and replays its receipt", async () => {
  const h = await fresh();
  await h.db.owner.pool.query(
    `insert into mod_meetings.meetings (id, title, start_at, end_at, attendees)
     select 'm-' || n, 'Meeting ' || n, now() - interval '1 day', now() - interval '1 day' + interval '30 minutes', '[]'::jsonb
     from generate_series(1, 4) as n`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.publications (meeting_id, rev, actions, next_at, position)
     select 'm-' || n, 1, jsonb_build_array(jsonb_build_object('key', 'a1', 'owner', 'Sam Owner', 'action', 'Send the budget ' || n, 'deadline', null, 'mine', true)),
       now() - make_interval(mins => 5 - n), '90' || n
     from generate_series(1, 4) as n`,
  );

  // A publication locked by another transaction is skipped, so the rest of the page still files.
  const unlockPublication = await lockOf(h, "select 1 from mod_meetings.publications where meeting_id = 'm-2' and rev = 1 for update");
  let publicationUnlocked = false;
  const unlock = async () => {
    if (publicationUnlocked) return;
    publicationUnlocked = true;
    await unlockPublication();
  };
  try {
    const first = await invoke(h, "7001");
    expect(first.filter((e) => e.kind === "create_task")).toEqual([
      expect.objectContaining({ position: "7001", title: "Send the budget 1" }),
      expect.objectContaining({ position: "7001", title: "Send the budget 3" }),
      expect.objectContaining({ position: "7001", title: "Send the budget 4" }),
    ]);
    expect(first.filter((e) => e.kind === "emit")).toEqual([]);
    expect(await store(h, "select meeting_id, claim, filed_at, fails, next_at > now() as waits from mod_meetings.publications order by meeting_id")).toEqual([
      { meeting_id: "m-1", claim: null, filed_at: null, fails: 1, waits: true },
      { meeting_id: "m-2", claim: null, filed_at: null, fails: 0, waits: false },
      { meeting_id: "m-3", claim: null, filed_at: null, fails: 1, waits: true },
      { meeting_id: "m-4", claim: null, filed_at: null, fails: 1, waits: true },
    ]);
    expect(await store(h, "select position, effects from mod_meetings.deliveries")).toEqual([{ position: "own|7001", effects: first }]);
    expect(await invoke(h, "7001")).toEqual(first);
    expect(await store(h, "select meeting_id, claim, fails from mod_meetings.publications order by meeting_id")).toEqual([
      { meeting_id: "m-1", claim: null, fails: 1 },
      { meeting_id: "m-2", claim: null, fails: 0 },
      { meeting_id: "m-3", claim: null, fails: 1 },
      { meeting_id: "m-4", claim: null, fails: 1 },
    ]);
  } finally {
    await unlock();
  }

  await h.db.owner.pool.query(
    `insert into mod_meetings.files (file_id, title, listed_at, next_at)
     select 'doc-' || n, 'Meeting ' || n || ' - Transcript', now() - interval '1 day', now() - make_interval(mins => 6 - n)
     from generate_series(1, 3) as n`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, next_at)
     select 'src-' || n, 'src-doc-' || n, 'r1', 'Source ' || n, now() - interval '1 day', 'text ' || n, 'hash-' || n, 'pending', now() - make_interval(mins => 6 - n)
     from generate_series(1, 3) as n`,
  );

  // A slow sources claim cuts hand(): the file and source claims roll back together, the completed publication commits, and the
  // pass returns its effects plus a continuation.
  const unlockSources = await lockOf(h, "lock table mod_meetings.sources in access exclusive mode");
  let sourcesUnlocked = false;
  const unlockHand = async () => {
    if (sourcesUnlocked) return;
    sourcesUnlocked = true;
    await unlockSources();
    await settled(h);
  };
  try {
    const started = Date.now();
    const next = await invoke(h, "7002", 8_000);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(next.filter((e) => e.kind === "create_task")).toEqual([expect.objectContaining({ position: "7002", title: "Send the budget 2" })]);
    expect(next.filter((e) => e.kind === "enqueue")).toEqual([]);
    expect(next.filter((e) => e.kind === "emit")).toEqual([{ position: "7002", kind: "emit", event: "meetings.due", body: {} }]);
    expect(await store(h, "select meeting_id, claim, fails, next_at > now() as waits from mod_meetings.publications order by meeting_id")).toEqual([
      { meeting_id: "m-1", claim: null, fails: 1, waits: true },
      { meeting_id: "m-2", claim: null, fails: 1, waits: true },
      { meeting_id: "m-3", claim: null, fails: 1, waits: true },
      { meeting_id: "m-4", claim: null, fails: 1, waits: true },
    ]);
    expect(await store(h, "select file_id, claim, fails from mod_meetings.files order by file_id")).toEqual([
      { file_id: "doc-1", claim: null, fails: 0 },
      { file_id: "doc-2", claim: null, fails: 0 },
      { file_id: "doc-3", claim: null, fails: 0 },
    ]);
    expect(await store(h, "select position, effects from mod_meetings.deliveries order by position")).toEqual([
      { position: "own|7001", effects: expect.any(Array) },
      { position: "own|7002", effects: next },
    ]);
    expect(await invoke(h, "7002")).toEqual(next);
  } finally {
    await unlockHand();
  }
  expect(await store(h, "select file_id, claim from mod_meetings.files order by file_id")).toEqual([
    { file_id: "doc-1", claim: null },
    { file_id: "doc-2", claim: null },
    { file_id: "doc-3", claim: null },
  ]);
  expect(await store(h, "select id, claim from mod_meetings.sources order by id")).toEqual([
    { id: "src-1", claim: null },
    { id: "src-2", claim: null },
    { id: "src-3", claim: null },
  ]);

  // A pass with room claims the files and sources and hands them to Nora.
  const done = await invoke(h, "7003");
  expect(done).toEqual([expect.objectContaining({ position: "7003", kind: "enqueue", routine: "meetings.meeting-work", body: expect.objectContaining({ files: 3, sources: 3 }) })]);
  expect(await store(h, "select file_id, claim from mod_meetings.files order by file_id")).toEqual([
    { file_id: "doc-1", claim: "7003" },
    { file_id: "doc-2", claim: "7003" },
    { file_id: "doc-3", claim: "7003" },
  ]);
  expect(await store(h, "select id, claim from mod_meetings.sources order by id")).toEqual([
    { id: "src-1", claim: "7003" },
    { id: "src-2", claim: "7003" },
    { id: "src-3", claim: "7003" },
  ]);
}, 60_000);

test("a pass resumes the effects an interrupted attempt staged before writing the complete receipt", async () => {
  const h = await fresh();
  await h.db.owner.pool.query(
    `insert into mod_meetings.meetings (id, title, start_at, end_at, attendees)
     select 'r-' || n, 'Resumed ' || n, now() - interval '1 day', now() - interval '1 day' + interval '30 minutes', '[]'::jsonb
     from generate_series(1, 2) as n`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.publications (meeting_id, rev, actions, next_at, position, fails)
     select 'r-' || n, 1, jsonb_build_array(jsonb_build_object('key', 'a1', 'owner', 'Sam Owner', 'action', 'Follow up ' || n, 'deadline', null, 'mine', true)),
       case when n = 1 then now() + interval '5 minutes' else now() - interval '1 minute' end, '95' || n,
       case when n = 1 then 1 else 0 end
     from generate_series(1, 2) as n`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.files (file_id, title, listed_at, next_at) values ('doc-resume', 'Resume - Transcript', now() - interval '1 day', now() - interval '1 minute')`,
  );
  const staged = [{ position: "7004", kind: "create_task", owner: true, title: "Follow up 1", body: "", key: "meeting:r-1:a1", dedupe_closed: true, labels: ["meeting-action"], priority: "medium", evidence: {} }];
  await h.db.owner.pool.query("insert into mod_meetings.deliveries (position, effects) values ($1, $2)", ["own|7004|staged", JSON.stringify(staged)]);

  const effects = await invoke(h, "7004");
  expect(effects.filter((e) => e.kind === "create_task")).toEqual([
    expect.objectContaining({ position: "7004", title: "Follow up 1" }),
    expect.objectContaining({ position: "7004", title: "Follow up 2" }),
  ]);
  expect(effects.filter((e) => e.kind === "enqueue")).toHaveLength(1);
  expect(await store(h, "select position, effects from mod_meetings.deliveries order by position")).toEqual([{ position: "own|7004", effects }]);
  expect(await store(h, "select meeting_id, claim, next_at > now() as waits from mod_meetings.publications order by meeting_id")).toEqual([
    { meeting_id: "r-1", claim: null, waits: true },
    { meeting_id: "r-2", claim: null, waits: true },
  ]);
  expect(await store(h, "select file_id, claim, fails from mod_meetings.files")).toEqual([{ file_id: "doc-resume", claim: "7004", fails: 1 }]);

  expect(await invoke(h, "7004")).toEqual(effects);
  expect(await store(h, "select file_id, claim, fails from mod_meetings.files")).toEqual([{ file_id: "doc-resume", claim: "7004", fails: 1 }]);
}, 60_000);

test("a pass resuming a staged enqueue does not claim files and sources a second time", async () => {
  const h = await fresh();
  await h.db.owner.pool.query(
    `insert into mod_meetings.files (file_id, title, listed_at, next_at) values ('doc-hand', 'Hand - Transcript', now() - interval '1 day', now() - interval '1 minute')`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.sources (id, file_id, version, title, modified_at, content, content_hash, status, next_at)
     values ('src-hand', 'src-doc-hand', 'r1', 'Hand source', now() - interval '1 day', 'text', 'hash-hand', 'pending', now() - interval '1 minute')`,
  );
  const enqueue = { position: "7005", kind: "enqueue", agent: "meetings", routine: "meetings.meeting-work", body: { kind: "meetings.work", claim: "7005", files: 1, sources: 1, text: "wait" } };
  await h.db.owner.pool.query("insert into mod_meetings.deliveries (position, effects) values ($1, $2)", ["own|7005|staged", JSON.stringify([enqueue])]);

  const effects = await invoke(h, "7005");
  expect(effects).toEqual([enqueue]);
  expect(await store(h, "select file_id, claim from mod_meetings.files")).toEqual([{ file_id: "doc-hand", claim: null }]);
  expect(await store(h, "select id, claim from mod_meetings.sources")).toEqual([{ id: "src-hand", claim: null }]);
  expect(await store(h, "select position, effects from mod_meetings.deliveries")).toEqual([{ position: "own|7005", effects }]);
  expect(await invoke(h, "7005")).toEqual(effects);
}, 60_000);

test("a pass recovers the publications an interrupted attempt claimed", async () => {
  const h = await fresh();
  await h.db.owner.pool.query(
    `insert into mod_meetings.meetings (id, title, start_at, end_at, attendees)
     values ('r-claim', 'Recovered', now() - interval '1 day', now() - interval '1 day' + interval '30 minutes', '[]'::jsonb)`,
  );
  await h.db.owner.pool.query(
    `insert into mod_meetings.publications (meeting_id, rev, actions, next_at, position, claim, claim_until)
     values ('r-claim', 1, jsonb_build_array(jsonb_build_object('key', 'a1', 'owner', 'Sam Owner', 'action', 'Recovered action', 'deadline', null, 'mine', true)),
       now() - interval '1 minute', '960', 'own|7006|dead-attempt', now() + interval '30 minutes')`,
  );

  const effects = await invoke(h, "7006");
  expect(effects).toEqual([expect.objectContaining({ position: "7006", kind: "create_task", title: "Recovered action" })]);
  expect(await store(h, "select meeting_id, claim, fails, next_at > now() as waits from mod_meetings.publications")).toEqual([{ meeting_id: "r-claim", claim: null, fails: 1, waits: true }]);
  expect(await store(h, "select position, effects from mod_meetings.deliveries")).toEqual([{ position: "own|7006", effects }]);
}, 60_000);
