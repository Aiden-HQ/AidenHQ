import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { gapPass, migrateLegacy, ready, rememberLegacy, slackTee, type Api, type Workspaces } from "../src/sources.js";
import { SourceStore, tableDdl, type Table } from "@aidenhq/sdk/source-store";

// src_slack across workspaces against real Postgres SQL (PGlite): a store made before team_id is migrated to the primary
// workspace, two workspaces' rows stay apart, one failing workspace doesn't fail the others, a removed one is deleted.

/** pg.Pool's surface the store uses, over one PGlite connection. */
function poolOf(db: PGlite) {
  const query = async (sql: string, params?: unknown[]) => {
    if (params?.length) {
      const r = await db.query(sql, params);
      return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
    }
    const last = (await db.exec(sql)).at(-1);
    return { rows: (last?.rows ?? []) as any[], rowCount: last?.affectedRows ?? last?.rows.length ?? 0 };
  };
  return { query, connect: async () => ({ query, release: () => undefined }) };
}

// Slack timestamps near the real clock (the store stamps sync state with the database's now()): an old message, the cursor, a new one.
const NOW = Date.now();
const S = Math.floor(NOW / 1000);
const OLD_TS = `${S - 1000}.0`, CURSOR = `${S - 500}.0`, NEW_TS = `${S - 400}.0`;
const p = (ts: string) => `p${ts.replace(".", "")}`;

// The tables and a view as they were before workspaces: keyed without team_id, permalinks on slack.com.
const OLD_MESSAGE: Table = { name: "message", key: ["channel_id", "ts"], cols: { channel_id: "text", ts: "text", channel_type: "text", user_id: "text", bot_id: "text", subtype: "text", text: "text", text_truncated: "boolean", thread_ts: "text", source_ts: "timestamptz", edited_at: "timestamptz", deleted: "boolean", permalink: "text" }, tracked: ["text", "deleted"], scope: "channel_id", url: "permalink", search: ["text"] };
const OLD = `${tableDdl("src_slack", OLD_MESSAGE)}
${tableDdl("src_slack", { name: "channel", key: ["channel_id"], cols: { channel_id: "text", name: "text", channel_type: "text" }, tracked: [] })}
${tableDdl("src_slack", { name: "users", key: ["user_id"], cols: { user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean" }, tracked: [] })}
CREATE VIEW src_slack.messages AS SELECT m.channel_id, c.name AS channel_name, m.ts, m.text, m.permalink FROM src_slack.message m LEFT JOIN src_slack.channel c USING (channel_id);
INSERT INTO src_slack.message (channel_id, ts, text, deleted, permalink) VALUES ('C1', '${OLD_TS}', 'from before', false, 'https://slack.com/archives/C1/${p(OLD_TS)}');
INSERT INTO src_slack.channel (channel_id, name) VALUES ('C1', 'general');
INSERT INTO src_slack.change (entity, entity_id, scope, field, old_value, new_value, url) VALUES ('message', 'C1/${OLD_TS}', 'C1', 'text', 'frm', 'from before', 'https://slack.com/archives/C1/${p(OLD_TS)}');
INSERT INTO src_slack.scope (scope, cursor, baselined_at, updated_at) VALUES ('channel:C1', '${CURSOR}', now(), now() - interval '1 hour'), ('users', '0', now(), now() - interval '1 hour');`;

const ws = (o: Partial<Workspaces>): Workspaces => ({ primary: "T1", bot: "T1", workspaces: [], removed: [], ...o });
const A = { team_id: "T1", domain: "acme" }, B = { team_id: "T2", domain: "globex" }, C = { team_id: "T3", domain: "initech" };

/** A workspace's Slack: channel C1 (the same id in every workspace) with one new message, and user U1. */
const slackOf = (text: string): Api => async (method, p) => {
  if (method === "users.list") return { ok: true, members: [{ id: "U1", name: "al" }] };
  if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }] };
  if (method === "conversations.history") return { ok: true, messages: [{ ts: NEW_TS, text, user: "U1" }].filter((m) => Number(m.ts) > Number(p.oldest)) };
  return { ok: true, messages: [] };
};

/** A fresh warehouse with the pre-workspace store in it. */
async function oldStore() {
  const db = new PGlite();
  await db.exec(`CREATE ROLE agents_open; CREATE SCHEMA src_meta; CREATE SEQUENCE src_meta.seq; CREATE SCHEMA src_slack;
    CREATE TABLE src_meta.ingest_run (source text, scope text, started_at timestamptz, rows int, error text, commit text, total int, fetched int, status text, finished boolean, finished_at timestamptz DEFAULT clock_timestamp());`);
  const pool = poolOf(db) as never;
  await new SourceStore("src_slack", pool).migrate(OLD);
  return { db, store: new SourceStore("src_slack", pool) };
}

it("writes the bot's live events with no Slack sign-in: the bot's own workspace keys them and migrates the old rows", async () => {
  const { db, store } = await oldStore();
  const log = { warn: () => undefined } as never;
  const tee = slackTee(store, log, async () => ({ team: "T1", domain: "acme" }));
  tee({ team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", ts: NEW_TS, text: "live", user: "U1" } });
  tee({ team_id: "T9", event: { type: "message", channel: "C1", channel_type: "channel", ts: NEW_TS, text: "another workspace", user: "U1" } });
  // The tee writes in the background: wait for both rows (the view exists once the migration has run).
  const rows = async () => (await db.query(`SELECT team_id, ts, text, permalink FROM src_slack.messages ORDER BY ts`)).rows;
  for (let i = 0; i < 50 && (await rows().catch(() => [])).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  expect(await rows()).toEqual([
    { team_id: "T1", ts: OLD_TS, text: "from before", permalink: `https://acme.slack.com/archives/C1/${p(OLD_TS)}` },
    { team_id: "T1", ts: NEW_TS, text: "live", permalink: `https://acme.slack.com/archives/C1/${p(NEW_TS)}` },
  ]);
});

it("writes live rows without asking slack-mcp for the legacy home once the store is ready", async () => {
  const { store } = await oldStore();
  const log = { warn: () => undefined } as never;
  let legacyCalls = 0;
  const legacy = async () => { legacyCalls++; throw new Error("slack-mcp hangs"); };
  const tee = slackTee(store, log, async () => ({ team: "T1", domain: "acme" }), legacy);
  const ev = (ts: string) => ({ team_id: "T1", event: { type: "message", channel: "C1", channel_type: "channel", ts, text: "live", user: "U1" } });
  tee(ev(NEW_TS));
  await ready(store, { team: "T1", domain: "acme" });
  // The first (migrating) event may ask; with the schema ready, an event that arrives later must not.
  const first = legacyCalls;
  tee(ev(`${Number(NEW_TS) + 1}.0`));
  await new Promise((r) => setTimeout(r, 50));
  expect(legacyCalls).toBe(first);
});

it("keeps a legacy store's own workspace when it is migrated later, and never relabels a disconnected one's rows", async () => {
  const { db, store } = await oldStore();
  // Acme's rows were verified before but the store couldn't migrate (no primary named): the marker keeps Acme as the legacy home.
  await rememberLegacy(store, { team: "T1", domain: "acme" });
  // Then the bot started in Globex, which is the primary now: the migration labels the old rows Acme's, not Globex's.
  await ready(store, { team: "T2", domain: "globex" });
  const rows = (await db.query(`SELECT team_id, ts, permalink FROM src_slack.messages ORDER BY ts`)).rows;
  expect(rows).toEqual([{ team_id: "T1", ts: OLD_TS, permalink: `https://acme.slack.com/archives/C1/${p(OLD_TS)}` }]);
  expect((await db.query(`SELECT scope FROM src_slack.scope ORDER BY scope`)).rows.map((r: any) => r.scope)).toContain("T1:channel:C1");
});

it("migrates a pre-workspace store to the primary, keeps two workspaces apart, isolates a failing one, deletes a removed one", async () => {
  const db = new PGlite();
  await db.exec(`CREATE ROLE agents_open; CREATE SCHEMA src_meta; CREATE SEQUENCE src_meta.seq; CREATE SCHEMA src_slack;
    CREATE TABLE src_meta.ingest_run (source text, scope text, started_at timestamptz, rows int, error text, commit text, total int, fetched int, status text, finished boolean, finished_at timestamptz DEFAULT clock_timestamp());`);
  const pool = poolOf(db) as never;
  await new SourceStore("src_slack", pool).migrate(OLD);
  const store = new SourceStore("src_slack", pool);
  const q = async (sql: string) => (await db.query(sql)).rows as any[];

  // Never under a guessed workspace: with no primary named, the old store stays as it was.
  await expect(migrateLegacy(store, undefined)).rejects.toThrow(/workspace/);
  expect(await q(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'src_slack' AND column_name = 'team_id'`)).toEqual([]);

  const logs: string[] = [];
  const log = { info: () => undefined, warn: () => undefined, error: (_o: unknown, m?: string) => void logs.push(String(m)) } as never;
  const relay = (team: string): Api => (team === "T1" ? slackOf("acme news") : team === "T2" ? slackOf("globex news") : async () => { throw new Error("slack users.list: ratelimited"); });
  await gapPass(store, relay, ws({ workspaces: [B, A, C] }), log, {}, undefined, NOW);

  // The old rows are the primary's, on its domain; the scope and change keys carry the team.
  expect(await q(`SELECT team_id, channel_id, ts, text, permalink FROM src_slack.messages ORDER BY team_id, ts`)).toEqual([
    { team_id: "T1", channel_id: "C1", ts: OLD_TS, text: "from before", permalink: `https://acme.slack.com/archives/C1/${p(OLD_TS)}` },
    { team_id: "T1", channel_id: "C1", ts: NEW_TS, text: "acme news", permalink: `https://acme.slack.com/archives/C1/${p(NEW_TS)}` },
    { team_id: "T2", channel_id: "C1", ts: NEW_TS, text: "globex news", permalink: `https://globex.slack.com/archives/C1/${p(NEW_TS)}` },
  ]);
  expect(await q(`SELECT team_id, entity_id, url FROM src_slack.changes`)).toEqual([{ team_id: "T1", entity_id: `T1/C1/${OLD_TS}`, url: `https://acme.slack.com/archives/C1/${p(OLD_TS)}` }]);
  expect((await q(`SELECT scope FROM src_slack.scope ORDER BY scope`)).map((r) => r.scope)).toEqual(["T1:channel:C1", "T1:legacy-team", "T1:reconcile", "T1:reconcile-cycle", "T1:users", "T2:channel:C1", "T2:reconcile", "T2:reconcile-cycle", "T2:users"]);
  expect(await q(`SELECT team_id, channel_id FROM src_slack.channel ORDER BY team_id`)).toEqual([{ team_id: "T1", channel_id: "C1" }, { team_id: "T2", channel_id: "C1" }]);
  expect(await q(`SELECT team_id, user_id FROM src_slack.users ORDER BY team_id`)).toEqual([{ team_id: "T1", user_id: "U1" }, { team_id: "T2", user_id: "U1" }]);
  // Each workspace its own pass record: the failing one is recorded and logged, the others are not failed by it.
  expect(await q(`SELECT scope, error IS NOT NULL AS failed FROM src_meta.ingest_run ORDER BY scope`)).toEqual([
    { scope: "gap-sync", failed: false }, { scope: "gap-sync:T2", failed: false }, { scope: "gap-sync:T3", failed: true },
  ]);
  expect(logs).toEqual(["src_slack gap sync failed for this workspace"]);

  // Disconnected: only the listed workspace's rows go, and slack-mcp is told.
  const purged: string[] = [];
  await gapPass(store, relay, ws({ workspaces: [A], removed: ["T2"] }), log, {}, async (t) => void purged.push(t), NOW + 60_000);
  expect(purged).toEqual(["T2"]);
  expect(await q(`SELECT status FROM src_meta.ingest_run WHERE scope = 'gap-sync:T2' ORDER BY finished_at DESC LIMIT 1`)).toEqual([{ status: "retired" }]);
  for (const t of ["message", "channel", "users"]) expect(await q(`SELECT DISTINCT team_id FROM src_slack.${t}`)).toEqual([{ team_id: "T1" }]);
  expect((await q(`SELECT scope FROM src_slack.scope`)).every((r) => r.scope.startsWith("T1:"))).toBe(true);
  expect(await q(`SELECT count(*)::int AS n FROM src_slack.threads`)).toEqual([{ n: 0 }]);
  // A restart runs it all again: nothing left to migrate, the same views.
  await ready(new SourceStore("src_slack", pool), undefined);
  expect(await q(`SELECT count(*)::int AS n FROM src_slack.messages`)).toEqual([{ n: 2 }]);
});

it("events from every workspace: the extra one's DMs and mentions are posted under its team, the primary's keep their ids, overlap dedupes, a failing workspace stops no other", async () => {
  const db = new PGlite();
  await db.exec(`CREATE ROLE agents_open; CREATE SCHEMA src_meta; CREATE SEQUENCE src_meta.seq; CREATE SCHEMA src_slack;
    CREATE TABLE src_meta.ingest_run (source text, scope text, started_at timestamptz, rows int, error text, commit text, total int, fetched int, status text, finished boolean, finished_at timestamptz DEFAULT clock_timestamp());`);
  const store = new SourceStore("src_slack", poolOf(db) as never);
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
  // The same channel id C1 in both workspaces; Globex also has a DM and a message that mentions its owner (UB).
  const history: Record<string, Record<string, any[]>> = { T1: { C1: [] }, T2: { C1: [], D1: [] } };
  const relay = (team: string): Api => async (method, p) => {
    if (team === "T3") throw new Error("slack users.conversations: ratelimited");
    if (method === "users.conversations") return { ok: true, channels: [{ id: "C1", name: "general", is_channel: true }, ...(team === "T2" ? [{ id: "D1", is_im: true, user: "U9" }] : [])] };
    if (method === "conversations.history") return { ok: true, messages: (history[team]![p.channel!] ?? []).filter((m) => Number(m.ts) > Number(p.oldest)) };
    return { ok: true, members: [], messages: [] };
  };
  const sent: any[] = [];
  const replay = { forward: async (e: unknown) => void sent.push(e), ownerId: "UA" };
  const w = ws({ workspaces: [A, { ...B, name: "Globex", user_id: "UB" }, C] });
  await gapPass(store, relay, w, log, replay, undefined, NOW); // the baseline
  expect(sent).toEqual([]);
  history.T1!.C1!.push({ ts: `${S - 300}.0`, text: "acme chatter", user: "U1" });
  history.T2!.C1!.push({ ts: `${S - 300}.0`, text: "globex chatter", user: "U2" }, { ts: `${S - 290}.0`, text: "ping <@UB> please look", user: "U2" });
  history.T2!.D1!.push({ ts: `${S - 280}.0`, text: "dm to you", user: "U9" });
  // The owner's own reply in Globex: triage must still see it as theirs (data.from_owner), though the summon
  // path's top-level flag stays off (summoning is the bot workspace's).
  history.T2!.D1!.push({ ts: `${S - 270}.0`, text: "my answer", user: "UB", thread_ts: `${S - 280}.0` });
  await gapPass(store, relay, w, log, replay, undefined, NOW + 60_000);
  expect(sent.map((e) => [e.id, e.resource, e.url, e.from_owner, e.to_agent, e.data])).toEqual([
    [`C1:${S - 300}.0`, "C1", `https://slack.com/archives/C1/${p(`${S - 300}.0`)}`, false, undefined, undefined],
    [`T2:C1:${S - 290}.0`, "T2:C1", `https://globex.slack.com/archives/C1/${p(`${S - 290}.0`)}`, undefined, undefined, { catch_up: true, team: "T2", workspace: "Globex", resource_name: "#general" }],
    [`T2:D1:${S - 280}.0`, "T2:D1", `https://globex.slack.com/archives/D1/${p(`${S - 280}.0`)}`, undefined, undefined, { catch_up: true, team: "T2", workspace: "Globex" }],
    [`T2:D1:${S - 270}.0`, "T2:D1", `https://globex.slack.com/archives/D1/${p(`${S - 270}.0`)}`, undefined, undefined, { catch_up: true, team: "T2", workspace: "Globex", from_owner: true }],
  ]);
  // The next passes re-read the overlap: nothing is posted twice.
  sent.length = 0;
  await gapPass(store, relay, w, log, replay, undefined, NOW + 120_000);
  expect(sent).toEqual([]);
  // Reconcile namespaces the same way (the same ids, tagged with the run).
  const { reconcileSince } = await import("../src/sources.js");
  await reconcileSince(relay, w, (S - 400) * 1000, "run-1", async (e) => void sent.push(e), { ownerId: "UA", log: { warn() {} } });
  expect(sent.map((e) => e.id)).toEqual([`C1:${S - 300}.0`, `T2:C1:${S - 290}.0`, `T2:D1:${S - 280}.0`, `T2:D1:${S - 270}.0`]);
});

it("the primary's own events say when they are a DM or a mention of the owner, except in a bot's conversation", async () => {
  const { toSourceEvent } = await import("../src/map.js");
  const ev = (event: Record<string, string>, route?: object) => toSourceEvent({ event: { type: "message", ts: "1.1", user: "U2", ...event }, authorizations: [{ is_bot: false }] }, "UO", route as never)?.data;
  expect(ev({ channel: "D5", channel_type: "im", text: "hi" })).toEqual({ catch_up: true });
  expect(ev({ channel: "C5", channel_type: "channel", text: "cc <@UO|mudit>" })).toEqual({ catch_up: true });
  expect(ev({ channel: "C5", channel_type: "channel", text: "cc <@UO2>" })).toBeUndefined();
  expect(ev({ channel: "DCMD", channel_type: "im", text: "hi" }, { ownerChannel: "DCMD" })).toBeUndefined();
});
