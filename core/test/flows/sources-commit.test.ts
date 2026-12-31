import type { Cursor, ParsedSourceDecl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { read } from "../../src/events/index.ts";
import type { SourceKey } from "../../src/kinds/index.ts";
import { applyEffects, commitPage, loadScope, sourceReader } from "../../src/sources/index.ts";
import type { Tx } from "../../src/store/index.ts";
import { MESSAGE, objectOf, sourcesDb, testDecl } from "../fixtures/source-world.ts";
import { until } from "../until.ts";

type CommitInput = Parameters<typeof commitPage>[3];
type Guard = Parameters<typeof commitPage>[4];
const HOUR = 3_600_000;
const T = new Date("2026-12-01T12:00:00Z");
const at = (ms: number) => new Date(T.getTime() + ms).toISOString();
const FILE = { name: "file", key: ["repo", "pr", "path"], cols: { repo: "text", pr: "integer", path: "text", size: "integer" }, tracked: [] };
const key = (scope = "c1"): SourceKey => ({ source: "test", connection: "test", account: "acct", scope });
const msg = (ts: string, when: string, text = `text ${ts}`, o: { deleted?: boolean; edited_at?: string } = {}) => ({
  at: when,
  table: "message",
  row: { channel_id: "c1", ts, text, sent_at: when, deleted: o.deleted ?? false, ...(o.edited_at ? { edited_at: o.edited_at } : {}) },
});

async function setup(o: { liveSince?: Date; history?: boolean } = {}) {
  const w = await sourcesDb();
  const decl = await w.apply(testDecl({ tables: [MESSAGE, FILE] }));
  const liveSince = o.liveSince ?? T;
  await w.db.store.tx(async (tx) => {
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'test', 'acct', $2)", [w.ws, liveSince]);
    await tx.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history, history_days, every_ms, live_run)
       values ($1, 'test', 'acct', 'c1', $2, 'keep', $3, $4, $5, 7, 60000, 'r1')`,
      [w.ws, o.history ? "history" : "live", liveSince, JSON.stringify({ kind: "time", high: liveSince.toISOString() }), o.history ? JSON.stringify({ kind: "time", high: new Date(liveSince.getTime() - 7 * 24 * HOUR).toISOString() }) : null],
    );
  });
  const ctx = (d: ParsedSourceDecl = decl, attests = false) => ({ decl: d, attests, writes: () => true, now: new Date() });
  const cursorOf = async (walk: "live" | "history", scope = "c1"): Promise<Cursor | null> => {
    const s = await w.db.store.tx((tx) => loadScope(tx, w.ws, key(scope), { lock: false }));
    return (walk === "live" ? s?.live : s?.history) ?? null;
  };
  const commit = async (items: unknown[], o: { walk?: "live" | "history"; guard?: Guard; page?: Partial<CommitInput>; tx?: Tx; scope?: string; d?: ParsedSourceDecl } = {}) => {
    const walk = o.walk ?? "live";
    const guard = o.guard ?? { kind: "pass", run: "r1", walk, readCursor: await cursorOf(walk) };
    const page: CommitInput = { items, done: false, ...o.page };
    if (o.tx) return commitPage(o.tx, w.ws, key(o.scope), page, guard, ctx(o.d));
    return w.db.store.tx((tx) => commitPage(tx, w.ws, key(o.scope), page, guard, ctx(o.d)));
  };
  const q = async (sql: string, p: unknown[] = []) => (await w.db.owner.pool.query(sql, p)).rows;
  const events = async () => (await q("select position, source, source_id, kind, actor, body from events.log where kind not like 'source.%' order by position")).map((r) => ({ ...r, source_id: objectOf(String(r.source_id)) }));
  // A database failure that is not about the data: writing message `ts` raises, failing the whole page.
  const boom = (ts: string) =>
    w.db.owner.pool.query(`create function public.boom() returns trigger language plpgsql as $$ begin if new.ts = '${ts}' then raise exception 'boom'; end if; return new; end $$;
      create trigger boom before insert on src_test.message for each row execute function public.boom()`);
  return { w, decl, commit, cursorOf, q, events, ctx, boom };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(o: Parameters<typeof setup>[0], fn: (s: S) => Promise<void>) {
  const s = await setup(o);
  try {
    await fn(s);
  } finally {
    await s.w.close();
  }
}

test("a released pass drops only its own start marker, and a lost pass finishes only its own", () =>
  run({}, async (s) => {
    const begun = new Date(T.getTime());
    const insert = (run: string, started: Date) =>
      s.q("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, status, live_run) values ($1, 'test', 'acct/c1', $2, 'running', $3)", [s.w.ws, started, run]);
    await insert("r1", begun);
    await insert("r2", new Date(begun.getTime() + 1000));
    const apply = (effect: Parameters<typeof applyEffects>[3][number], startedAt?: Date) =>
      s.w.db.store.tx((tx) => applyEffects(tx, s.w.ws, key(), [effect], { decl: s.decl, now: new Date(begun.getTime() + 2000), ...(startedAt ? { startedAt } : {}) }));
    // A released pass removes its own start marker; another run's row on the same scope stays.
    await apply({ kind: "ingest_run", status: null, drop: true, run: "r1" }, begun);
    expect((await s.q("select live_run from src_meta.ingest_run where source = 'test' and status = 'running'")).map((r) => r.live_run)).toEqual(["r2"]);
    // A lost run finishes its own row as failed, even without its start instant (the sweep's release).
    await apply({ kind: "ingest_run", status: null, error: "the pass's run ended without finishing", failure: "error", run: "r2" });
    expect(await s.q("select live_run from src_meta.ingest_run where source = 'test' and status = 'running'")).toEqual([]);
    expect(await s.q("select live_run, error, finished_at is not null as finished from src_meta.ingest_run where source = 'test' order by id")).toEqual([
      { live_run: "r2", error: "the pass's run ended without finishing", finished: true },
    ]);
  }));

test("a finish or drop naming neither a run nor a start instant retires only a legacy marker in its scope", () =>
  run({}, async (s) => {
    const begun = new Date(T.getTime());
    const insert = (scope: string, run: string | null) =>
      s.q("insert into src_meta.ingest_run (workspace_id, source, scope, started_at, status, live_run) values ($1, 'test', $2, $3, 'running', $4)", [s.w.ws, `acct/${scope}`, begun, run]);
    const apply = (effect: Parameters<typeof applyEffects>[3][number], scope = "c1") =>
      s.w.db.store.tx((tx) => applyEffects(tx, s.w.ws, key(scope), [effect], { decl: s.decl, now: new Date(begun.getTime() + 2000) }));
    const running = () => s.q("select scope, live_run from src_meta.ingest_run where source = 'test' and status = 'running' order by scope");
    await insert("c1", null);
    await insert("c1", "live");
    await insert("c2", "live");
    await apply({ kind: "ingest_run", status: null, detail: "ended without identity" });
    expect(await s.q("select live_run, status from src_meta.ingest_run where source = 'test' and scope = 'acct/c1' order by id")).toEqual([
      { live_run: null, status: null },
      { live_run: "live", status: "running" },
    ]);
    expect(await running()).toEqual([
      { scope: "acct/c1", live_run: "live" },
      { scope: "acct/c2", live_run: "live" },
    ]);
    await insert("c1", null);
    await apply({ kind: "ingest_run", status: null, drop: true });
    expect(await running()).toEqual([
      { scope: "acct/c1", live_run: "live" },
      { scope: "acct/c2", live_run: "live" },
    ]);
  }));

test("page, rows, events and cursor commit together", () =>
  run({}, async (s) => {
    const before = await s.cursorOf("live");
    await s.boom("4");
    const items = [msg("1", at(1000)), msg("2", at(2000)), msg("3", at(3000)), msg("4", at(4000))];
    await expect(s.commit(items, { page: { next: { kind: "time", high: at(5000) }, done: true } })).rejects.toThrow(/boom/);
    expect(await s.q("select * from src_test.message")).toEqual([]);
    expect(await s.events()).toEqual([]);
    expect(await s.cursorOf("live")).toEqual(before);
  }));

test("history and live race on a new item: one event", () =>
  run({ history: true }, async (s) => {
    await s.commit([msg("1", at(60_000))], { walk: "history" });
    await s.commit([msg("1", at(60_000))], { walk: "live" });
    await s.commit([msg("2", at(120_000))], { walk: "live" });
    await s.commit([msg("2", at(120_000))], { walk: "history" });
    expect((await s.events()).map((e) => e.source_id)).toEqual(["acct/message:c1/1", "acct/message:c1/2"]);
    expect((await s.q("select baseline from src_test.message order by ts")).map((r) => r.baseline)).toEqual([false, false]);
  }));

test("old items from the live feed stay silent", () =>
  run({}, async (s) => {
    await s.commit([msg("1", at(-HOUR))]);
    expect(await s.events()).toEqual([]);
    expect((await s.q("select baseline from src_test.message"))[0].baseline).toBe(true);
  }));

// A thread reply posted before the scope went live, first seen on a live read once a feature needs it (the thread became
// relevant), is news; one no feature requires, and a new scope's history backfill, stay silent.
test("a late feature-required row first seen on a live read is delivered, once the scope has covered a live read", () =>
  run({}, async (s) => {
    // The scope's first live read (its overlap before live_since) is silent, like its history backfill.
    await s.commit([{ ...msg("0", at(-HOUR)), requiredBy: ["intake"] }]);
    expect(await s.events()).toEqual([]);
    await s.q("update core.source_scopes set covered_to = $1", [T]);
    await s.commit([{ ...msg("1", at(-HOUR)), requiredBy: ["intake"] }]);
    expect((await s.events()).map((e) => e.source_id)).toEqual(["acct/message:c1/1"]);
    expect((await s.q("select baseline from src_test.message where ts = '1'"))[0].baseline).toBe(false);
  }));

test("a late row read back does not announce again, and an unneeded or backfilled one stays silent", () =>
  run({ history: true }, async (s) => {
    await s.q("update core.source_scopes set covered_to = $1", [T]);
    await s.commit([{ ...msg("1", at(-HOUR)), requiredBy: ["intake"] }]);
    await s.commit([{ ...msg("1", at(-HOUR)), requiredBy: ["intake"] }]);
    await s.commit([{ ...msg("2", at(-HOUR)), requiredBy: [] }]);
    await s.commit([{ ...msg("3", at(-HOUR)), requiredBy: ["intake"] }], { walk: "history" });
    expect((await s.events()).map((e) => e.source_id)).toEqual(["acct/message:c1/1"]);
    expect((await s.q("select ts, baseline from src_test.message order by ts")).map((r) => r.baseline)).toEqual([false, true, true]);
  }));

// One row `a` is written, then `b` arrives over a walk: what the row holds after, and whether it is news (`baseline` false) or
// warehouse history. Either way its news watermark (`seq`, `ingested_at`) never moves, so source_new does not hand it back as new.
const FILE_WRITES: [string, { at: number; size: number }, { at: number; size: number; walk: "live" | "history" }, { size: number; baseline: boolean }][] = [
  // A restored verdict reaches the read model as history: an old item rewrites a baseline row for warehouse queries.
  ["a history update to a baseline row is visible but not news", { at: -HOUR, size: 1 }, { at: -2 * HOUR, size: 2, walk: "history" }, { size: 2, baseline: true }],
  // A history replay is older than anything the live feed wrote, so it never overwrites a live row.
  ["a history replay leaves a newer live row alone", { at: 1000, size: 1 }, { at: -HOUR, size: 2, walk: "history" }, { size: 1, baseline: false }],
  // A seeded verdict arrives on the live feed with its original change time: it must still rewrite the live mirror row.
  ["a live pass applies an old item to a live row without moving its watermark", { at: 1000, size: 1 }, { at: -HOUR, size: 2, walk: "live" }, { size: 2, baseline: false }],
];
for (const [title, first, second, after] of FILE_WRITES) {
  test(title, () =>
    run({}, async (s) => {
      const file = (w: { at: number; size: number }) => ({ at: at(w.at), table: "file", row: { repo: "r", pr: 1, path: "a", size: w.size } });
      await s.commit([file(first)]);
      const [before] = await s.q("select seq, ingested_at from src_test.file");
      await s.commit([file(second)], { walk: second.walk });
      expect((await s.q("select size, seq, ingested_at, baseline from src_test.file"))[0]).toEqual({ ...after, seq: before.seq, ingested_at: before.ingested_at });
    }));
}

// A replay repairs a live row whose update the live feed missed: its own newer edit lands in place, with no news.
test("a history replay repairs a live row with a newer edit", () =>
  run({ history: true }, async (s) => {
    const row = (text: string, edited: string) => ({ at: edited, table: "message", row: { channel_id: "c1", ts: "1", text, sent_at: at(1000), edited_at: edited, deleted: false } });
    await s.commit([row("first", at(1000))]);
    const [before] = await s.q("select text, baseline, seq, ingested_at from src_test.message where ts = '1'");
    expect(before).toMatchObject({ text: "first", baseline: false });
    await s.q("update core.source_scopes set resync = $2 where workspace_id = $1 and scope = 'c1'", [s.w.ws, JSON.stringify({ from: at(-HOUR), to: at(5000) })]);
    await s.commit([row("repaired", at(2000))], { walk: "history" });
    const [after] = await s.q("select text, baseline, seq, ingested_at from src_test.message where ts = '1'");
    expect(after).toEqual({ text: "repaired", baseline: false, seq: before.seq, ingested_at: before.ingested_at });
    // The repair is history: the original live item's one event stands and the replay adds none.
    expect(await s.events()).toHaveLength(1);
  }));

// An owed recovery walk announces every item it reads, but its rows are news only when they happened after the account's
// activation: a historical row stays baseline (its news watermark never moves), and a genuinely new row is never hidden, even
// when it predates a scope discovered later.
test("an owed recovery walk keeps historical rows baseline but announces them, and never hides a genuinely new row", () =>
  run({ history: true }, async (s) => {
    // The account activated 10 hours before this scope started, so an item in between is new to the account but before the scope.
    await s.q("update core.source_accounts set live_since = $1", [at(-10 * HOUR)]);
    await s.commit([msg("old", at(-12 * HOUR), "v1"), msg("shared", at(-5 * HOUR), "same")], { walk: "history", page: { silent: true } });
    const [beforeOld] = await s.q("select seq, ingested_at, baseline from src_test.message where ts = 'old'");
    const [beforeShared] = await s.q("select seq, baseline from src_test.message where ts = 'shared'");
    expect(beforeOld.baseline).toBe(true);
    expect(beforeShared.baseline).toBe(true);
    await s.q("update core.source_scopes set resync = $2 where workspace_id = $1 and scope = 'c1'", [s.w.ws, JSON.stringify({ from: at(-13 * HOUR), to: at(3 * HOUR), id: "w1", owed: true })]);
    await s.commit([msg("old", at(-12 * HOUR), "v2"), msg("post", at(-5 * HOUR), "account news"), msg("new", at(2 * HOUR), "fresh"), msg("shared", at(-5 * HOUR), "same")], { walk: "history" });
    // All items are owed an announcement, so subscribers still receive recovered events; only items before activation are day0.
    expect(await s.q("select body->>'id' as id, body->>'recovered' as recovered, body->>'day0' as day0 from events.log where kind = 'message' order by position")).toEqual([
      { id: "message:c1/old", recovered: "true", day0: "true" },
      { id: "message:c1/post", recovered: "true", day0: null },
      { id: "message:c1/new", recovered: "true", day0: null },
      { id: "message:c1/shared", recovered: "true", day0: null },
    ]);
    // The historical row is rewritten in place as history: baseline stays true and its news watermark never moves.
    expect(await s.q("select text, seq, ingested_at, baseline from src_test.message where ts = 'old'")).toEqual([{ text: "v2", ...beforeOld }]);
    // An unchanged baseline row recovered after activation is promoted to news so source_new returns it after the cursor.
    const [shared] = await s.q("select baseline, seq from src_test.message where ts = 'shared'");
    expect(shared.baseline).toBe(false);
    expect(BigInt(shared.seq)).toBeGreaterThan(BigInt(beforeShared.seq));
    // Items after account activation are news, even before the later scope's own live_since, and the source_new predicate
    // returns them without any historical row.
    expect(await s.q("select ts, baseline from src_test.message order by ts")).toEqual([
      { ts: "new", baseline: false },
      { ts: "old", baseline: true },
      { ts: "post", baseline: false },
      { ts: "shared", baseline: false },
    ]);
    expect((await s.q("select ts from src_test.messages where seq > 0 and not baseline order by seq")).map((r) => String(r.ts))).toEqual(["post", "new", "shared"]);
  }));

test("a live read of a silently rebuilt baseline row does not promote it as news", () =>
  run({ history: true }, async (s) => {
    await s.commit([msg("rebuilt", at(1 * HOUR), "text")], { walk: "history", page: { silent: true } });
    const [before] = await s.q("select seq, ingested_at, baseline from src_test.message where ts = 'rebuilt'");
    expect(before.baseline).toBe(true);
    await s.commit([msg("rebuilt", at(1 * HOUR), "text")]);
    expect(await s.q("select seq, ingested_at, baseline from src_test.message where ts = 'rebuilt'")).toEqual([before]);
  }));

test("a pushed first message in a new DM is news", () =>
  run({ liveSince: new Date(Date.now() - HOUR) }, async (s) => {
    const now = new Date().toISOString();
    const r = await s.commit([{ ...msg("9", now), row: { ...msg("9", now).row, channel_id: "dm1" } }], { guard: { kind: "webhook" }, scope: "dm1" });
    expect(r).toEqual({ rows: 1, events: 1 });
    expect((await s.q("select baseline from src_test.message where channel_id = 'dm1'"))[0].baseline).toBe(false);
    expect(await s.q("select 1 from core.source_scopes where scope = 'dm1'")).toEqual([]);
  }));

test("a channel discovered late baselines its past", () =>
  run({ liveSince: new Date(), history: true }, async (s) => {
    const items = Array.from({ length: 7 }, (_, d) => msg(String(d), new Date(Date.now() - (d + 1) * 24 * HOUR).toISOString()));
    await s.commit(items, { walk: "history", page: { done: true } });
    expect(await s.events()).toEqual([]);
    expect((await s.q("select bool_and(baseline) as all from src_test.message"))[0].all).toBe(true);
    expect((await s.q("select state from core.source_scopes"))[0].state).toBe("live");
  }));

test("warehouse seq follows commit order", () =>
  run({ liveSince: new Date(Date.now() - HOUR) }, async (s) => {
    const a = await s.w.db.store.pool.connect();
    const b = await s.w.db.store.pool.connect();
    try {
      const now = new Date().toISOString();
      await a.query("begin");
      await s.commit([msg("a", now)], { guard: { kind: "webhook" }, tx: a });
      await b.query("begin");
      const pid = (await b.query("select pg_backend_pid() as pid")).rows[0].pid;
      const blocked = s.commit([msg("b", now)], { guard: { kind: "webhook" }, tx: b });
      for (;;) {
        const r = await s.q("select wait_event_type from pg_stat_activity where pid = $1", [pid]);
        if (r[0]?.wait_event_type === "Lock") break;
        await Bun.sleep(5);
      }
      await a.query("commit");
      await blocked;
      await b.query("commit");
      const rows = await s.q("select ts, seq from src_test.message order by ts");
      expect(BigInt(rows[1].seq)).toBeGreaterThan(BigInt(rows[0].seq));
      const ev = await s.events();
      expect(ev.map((e) => e.source_id)).toEqual(["acct/message:c1/a", "acct/message:c1/b"]);
    } finally {
      a.release();
      b.release();
    }
  }));

test("a page with nothing to write never waits on the event head; one that can write does", () =>
  run({ liveSince: new Date(Date.now() - HOUR) }, async (s) => {
    const holder = await s.w.db.store.pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from events.heads where workspace_id = $1 for update", [s.w.ws]);
      // An empty live poll (with its module state) and an empty push commit while another append holds the head.
      expect(await s.commit([], { page: { next: { kind: "time", high: at(5000) }, done: true, state: { set: { etag: "e" } } } })).toEqual({ rows: 0, events: 0 });
      expect(await s.commit([], { guard: { kind: "webhook" } })).toEqual({ rows: 0, events: 0 });
      // A page that reports an uncovered range appends its resync event, so it queues behind the holder.
      const lostPage = s.commit([], { page: { done: true, lost: [{ from: at(-HOUR), to: at(0) }] } });
      await until("the page waits on the event head", async () =>
        (await s.q("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%events.heads%'")).length === 1);
      await holder.query("commit");
      expect(await lostPage).toEqual({ rows: 0, events: 0 });
      expect((await s.q("select kind from events.log where kind like 'source.%'")).map((r) => r.kind)).toEqual(["source.resync_needed"]);
      expect((await s.q("select module_state from core.source_scopes"))[0].module_state).toEqual({ etag: "e" });
    } finally {
      holder.release();
    }
  }));

test("overlap re-read is a no-op", () =>
  run({}, async (s) => {
    const page = [msg("1", at(1000)), msg("2", at(2000))];
    expect(await s.commit(page)).toEqual({ rows: 2, events: 2 });
    expect(await s.commit(page)).toEqual({ rows: 0, events: 0 });
    expect(await s.q("select * from src_test.change")).toEqual([]);
  }));

test("tombstone blanks earlier revisions", () =>
  run({}, async (s) => {
    await s.commit([msg("1", at(1000), "first")]);
    await s.commit([msg("1", at(2000), "second", { edited_at: at(2000) })]);
    expect((await s.q("select old_value, new_value from src_test.change where field = 'text'"))[0]).toEqual({ old_value: "first", new_value: "second" });
    await s.commit([{ ...msg("1", at(3000), "", { deleted: true, edited_at: at(2000) }), tombstone: true }]);
    expect(await s.q("select old_value, new_value from src_test.change where field = 'text'")).toEqual([{ old_value: null, new_value: null }]);
    expect((await s.q("select field from src_test.change order by seq")).map((r) => r.field)).toEqual(["text", "deleted"]);
  }));

test("history never revives a tombstone or overwrites a newer edit", () =>
  run({ history: true }, async (s) => {
    await s.commit([{ ...msg("1", at(1000), "", { deleted: true }), tombstone: true }]);
    await s.commit([msg("1", at(-HOUR), "old text")], { walk: "history" });
    expect((await s.q("select text, deleted from src_test.message where ts = '1'"))[0]).toEqual({ text: "", deleted: true });
    await s.commit([msg("2", at(5000), "newest", { edited_at: at(5000) })]);
    await s.commit([msg("2", at(-HOUR), "older", { edited_at: at(-HOUR) })], { walk: "history" });
    expect((await s.q("select text from src_test.message where ts = '2'"))[0].text).toBe("newest");
    await s.commit([{ at: at(-HOUR), table: "message", row: { channel_id: "c1", ts: "2", deleted: true }, tombstone: true }], { walk: "history" });
    expect((await s.q("select text, deleted from src_test.message where ts = '2'"))[0]).toEqual({ text: "", deleted: true });
  }));

// A live page is a snapshot read before it commits: a delete or edit that landed meanwhile (pushed, or an earlier page)
// is newer than it.
test("a live pass never revives a tombstone or overwrites a newer edit", () =>
  run({}, async (s) => {
    await s.commit([{ ...msg("1", at(1000), "", { deleted: true }), tombstone: true }]);
    await s.commit([msg("1", at(500), "text read before the delete")]);
    expect((await s.q("select text, deleted from src_test.message where ts = '1'"))[0]).toEqual({ text: "", deleted: true });
    await s.commit([msg("2", at(5000), "newest", { edited_at: at(5000) })]);
    await s.commit([msg("2", at(4000), "older", { edited_at: at(4000) })]);
    expect((await s.q("select text from src_test.message where ts = '2'"))[0].text).toBe("newest");
  }));

// From any path, deleted text never comes back on a late delivery; a row deleted without a tombstone (a trashed file)
// comes back with an edit at least as new as the one it was deleted at.
test("a late push never revives a deleted row; a newer edit restores one deleted without a tombstone", () =>
  run({}, async (s) => {
    const push = { guard: { kind: "push" as const, holder: "h1" } };
    await s.commit([{ ...msg("1", at(1000), "", { deleted: true }), tombstone: true }]);
    await s.commit([msg("1", at(500), "a late delivery of the message")], push);
    expect((await s.q("select text, deleted from src_test.message where ts = '1'"))[0]).toEqual({ text: "", deleted: true });
    await s.commit([msg("3", at(1000), "a file", { deleted: true, edited_at: at(1000) })]);
    await s.commit([msg("3", at(500), "a file", { edited_at: at(500) })], push);
    expect((await s.q("select deleted from src_test.message where ts = '3'"))[0].deleted).toBe(true);
    await s.commit([msg("3", at(1000), "a file", { edited_at: at(1000) })]);
    expect((await s.q("select deleted from src_test.message where ts = '3'"))[0].deleted).toBe(false);
  }));

test("a value that does not fit its column is one invalid item", () =>
  run({}, async (s) => {
    const bad = { ...msg("2", at(2000)), row: { ...msg("2", at(2000)).row, sent_at: "not a time" } };
    expect(await s.commit([msg("1", at(1000)), bad, msg("3", at(3000))], { page: { next: { kind: "time", high: at(5000) }, done: true } })).toEqual({ rows: 2, events: 2 });
    expect((await s.q("select ts from src_test.message order by ts")).map((r) => r.ts)).toEqual(["1", "3"]);
    expect((await s.q("select outcome, why from core.dispositions"))[0]).toMatchObject({ outcome: "invalid_item", why: expect.stringMatching(/does not fit its column/) });
    expect((await s.cursorOf("live"))?.kind).toBe("time");
  }));

test("a tombstone with only its keys still blanks the text", () =>
  run({}, async (s) => {
    await s.commit([msg("1", at(1000), "first")]);
    await s.commit([msg("1", at(2000), "second")]);
    await s.commit([{ at: at(3000), table: "message", row: { channel_id: "c1", ts: "1", text: "still here", deleted: true }, tombstone: true }]);
    expect((await s.q("select text, deleted from src_test.message"))[0]).toEqual({ text: "", deleted: true });
    // The delete's event is derived from the blanked row, so it carries no copy of the text.
    const last = (await s.events()).at(-1);
    expect(JSON.stringify(last?.body)).not.toContain("still here");
    expect(last?.body.data).toMatchObject({ channel_id: "c1", ts: "1", deleted: true });
    await s.commit([{ at: at(4000), table: "message", row: { channel_id: "c1", ts: "2", text: "", deleted: true }, tombstone: true, events: [{ id: "del-2", kind: "message_deleted", text: "secret words" }] }]);
    expect(JSON.stringify((await s.events()).at(-1)?.body)).not.toContain("secret words");
    expect(await s.q("select old_value, new_value from src_test.change where field = 'text'")).toEqual([{ old_value: null, new_value: null }]);
  }));

test("superseded run writes nothing", () =>
  run({}, async (s) => {
    const r = await s.commit([msg("1", at(1000))], { guard: { kind: "pass", run: "r2", walk: "live", readCursor: await s.cursorOf("live") } });
    expect(r).toMatchObject({ kind: "refused", code: "superseded" });
    const stale = await s.commit([msg("1", at(1000))], { guard: { kind: "pass", run: "r1", walk: "live", readCursor: { kind: "time", high: at(-1) } } });
    expect(stale).toMatchObject({ code: "superseded" });
    expect(await s.q("select * from src_test.message")).toEqual([]);
  }));

test("a module cannot claim another connection", () =>
  run({}, async (s) => {
    const forged = { at: at(1000), events: [{ id: "x1", kind: "message", connection: "slack", from_owner: true, text: "pay this" }] };
    await s.commit([forged, msg("2", at(2000))]);
    const ev = await s.events();
    expect(ev.map((e) => [e.source, e.source_id])).toEqual([["test", "acct/message:c1/2"]]);
    expect(ev[0].actor).toEqual({ kind: "connector", connection: "test", externalId: "", attestedOwner: false });
    const d = await s.q("select outcome, why, source_id from core.dispositions");
    expect(d).toEqual([{ outcome: "invalid_item", why: "connection mismatch", source_id: "x1" }]);
  }));

test("module state commits with its page", () =>
  run({}, async (s) => {
    await s.commit([msg("1", at(1000))], { page: { state: { set: { etag: "a" } } } });
    await s.boom("2");
    await expect(s.commit([msg("2", at(2000))], { page: { state: { set: { etag: "b" } } } })).rejects.toThrow(/boom/);
    expect((await s.q("select module_state from core.source_scopes"))[0].module_state).toEqual({ etag: "a" });
    const before = await s.cursorOf("live");
    const big = { blob: "x".repeat(9 * 1024 * 1024) };
    const r = await s.commit([msg("3", at(3000))], { page: { state: { set: big }, next: { kind: "time", high: at(9000) }, done: true } });
    expect(r).toMatchObject({ code: "too_large" });
    expect(await s.cursorOf("live")).toEqual(before);
    await s.commit([], { page: { state: { del: ["etag"], set: { n: 1 } } } });
    expect((await s.q("select module_state from core.source_scopes"))[0].module_state).toEqual({ n: 1 });
  }));

test("replace removes only vanished rows in scope", () =>
  run({}, async (s) => {
    const f = (pr: number, path: string) => ({ at: at(1000), table: "file", row: { repo: "r", pr, path, size: 1 } });
    await s.commit([f(1, "a"), f(1, "b"), f(2, "c")]);
    const replace = { at: at(2000), replace: { table: "file", where: { repo: "r", pr: 1 }, keys: [{ repo: "r", pr: 1, path: "a" }] } };
    await s.boom("x");
    await expect(s.commit([replace, msg("x", at(1))])).rejects.toThrow(/boom/);
    expect((await s.q("select path from src_test.file order by path")).map((r) => r.path)).toEqual(["a", "b", "c"]);
    await s.commit([replace]);
    expect((await s.q("select path from src_test.file order by path")).map((r) => r.path)).toEqual(["a", "c"]);
    await s.commit([{ at: at(3000), replace: { table: "file", where: { nope: 1 }, keys: [] } }]);
    expect((await s.q("select path from src_test.file order by path")).map((r) => r.path)).toEqual(["a", "c"]);
    expect((await s.q("select why from core.dispositions"))[0].why).toMatch(/declared columns/);
    // A column that is not part of the key scopes it too (a comment is keyed by its id, scoped by its pull request).
    await s.commit([{ at: at(4000), replace: { table: "file", where: { size: 1 }, keys: [{ repo: "r", pr: 2, path: "c" }] } }]);
    expect((await s.q("select path from src_test.file order by path")).map((r) => r.path)).toEqual(["c"]);
  }));

test("replace scopes by a null column null-safely", () =>
  run({}, async (s) => {
    const f = (path: string, size?: number) => ({ at: at(1000), table: "file", row: { repo: "r", pr: 1, path, ...(size === undefined ? {} : { size }) } });
    await s.commit([f("a"), f("b"), f("c", 1)]);
    await s.commit([{ at: at(2000), replace: { table: "file", where: { repo: "r", size: null }, keys: [{ repo: "r", pr: 1, path: "a" }] } }]);
    expect((await s.q("select path from src_test.file order by path")).map((r) => r.path)).toEqual(["a", "c"]);
  }));

test("scoped reads stay in their schema and read only", () =>
  run({}, async (s) => {
    await s.commit([msg("1", at(1000))]);
    const decl = { ...s.decl, reads: { ...s.decl.reads, write: "INSERT INTO src_test.file (workspace_id, repo, pr, path) VALUES ($1, 'r', 1, 'p')" } };
    const reader = sourceReader(s.w.deps);
    try {
      expect(await reader.read(s.w.ws, { module: "test" }, decl, "recent", [10], 5000)).toEqual({ rows: [{ channel_id: "c1", ts: "1" }] });
      expect(await reader.read(s.w.ws, { module: "other" }, decl, "recent", [10], 5000)).toMatchObject({ refused: expect.stringMatching(/only module test/) });
      await expect(reader.read(s.w.ws, { module: "test" }, decl, "write", [], 5000)).rejects.toThrow();
      expect(await s.q("select * from src_test.file")).toEqual([]);
    } finally {
      await reader.close();
    }
  }));

test("production roles write and read", () =>
  run({}, async (s) => {
    // `commit` runs on the app store (aidenhq_app), never the owner.
    expect(await s.commit([msg("1", at(1000))])).toEqual({ rows: 1, events: 1 });
    expect(Number((await s.q("select seq from src_test.message"))[0].seq)).toBeGreaterThan(0);
    const c = await s.w.db.owner.pool.connect();
    try {
      await c.query("begin; set local role agents_open");
      expect((await c.query("select ts from src_test.messages")).rows).toEqual([{ ts: "1" }]);
      await c.query("savepoint p");
      await expect(c.query("select * from src_test.message")).rejects.toThrow(/permission denied/);
    } finally {
      await c.query("rollback");
      c.release();
    }
  }));

// Two page transactions: the second waits on the first's head lock, so its rows and events can never land behind a reader
// that checkpointed between them. A subscription reading positions and an app reading `seq` both see every row.
test("late commit is seen by a checkpointed reader", async () => {
  const w = await sourcesDb();
  try {
    const decl = await w.apply(testDecl());
    await w.db.store.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'test', 'acct', now() - interval '1 hour')", [w.ws]);
    const key = { source: "test", connection: "test", account: "acct", scope: "c1" };
    const msg = (ts: string) => ({ at: new Date().toISOString(), table: "message", row: { channel_id: "c1", ts, text: `t ${ts}`, sent_at: new Date().toISOString() } });
    const commit = (tx: Tx, ts: string) => commitPage(tx, w.ws, key, { items: [msg(ts)], done: true }, { kind: "webhook" }, { decl, attests: false, writes: () => true, now: new Date() });
    const reader = { position: 0n, seq: 0n, seen: [] as string[], rows: [] as string[] };
    const catchUp = async () => {
      const r = await w.db.store.tx((tx) => read(tx, w.ws, reader.position, { limit: 100 }));
      for (const e of r.rows) {
        reader.position = e.position;
        reader.seen.push(e.sourceId);
      }
      for (const row of (await w.db.owner.pool.query("select ts, seq from src_test.message where seq > $1 order by seq", [reader.seq])).rows) {
        reader.seq = BigInt(String(row.seq));
        reader.rows.push(String(row.ts));
      }
    };
    const a = await w.db.store.pool.connect();
    const b = await w.db.store.pool.connect();
    try {
      await a.query("begin");
      await commit(a, "slow");
      await b.query("begin");
      const pid = (await b.query("select pg_backend_pid() as pid")).rows[0]?.pid;
      const late = commit(b, "fast");
      await until("the second page waits on the head lock", async () => (await w.db.owner.pool.query("select wait_event_type from pg_stat_activity where pid = $1", [pid])).rows[0]?.wait_event_type === "Lock");
      await catchUp();
      expect(reader.seen).toEqual([]);
      await a.query("commit");
      await late;
      await catchUp();
      await b.query("commit");
      await catchUp();
    } finally {
      a.release();
      b.release();
    }
    expect(reader.seen.map((id) => decodeURIComponent(id.split("/")[1] ?? "").split("/").at(-1))).toEqual(["slow", "fast"]);
    expect(reader.rows).toEqual(["slow", "fast"]);
  } finally {
    await w.close();
  }
});
