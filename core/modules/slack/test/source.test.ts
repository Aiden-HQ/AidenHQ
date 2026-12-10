import type { Cursor, FetchResult, Item, Json, SourceEvent } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceKey } from "../../../src/kinds/index.ts";
import { applyEffects, commitPage, loadScope } from "../../../src/sources/index.ts";
import { sourcesDb } from "../../../test/sources-fixture.ts";
import { isObj, toSourceEvent, tsAt, type Obj } from "../src/map.ts";
import { APP_EVENTS, decl, fetchScope, RateLimited, scopes, SlackError, summonCheck, webhook, type Env, type From, type Paired, type Push } from "../src/source.ts";

const tapes = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dir, "tapes", name), "utf8"));
const GAP = z0(tapes("gap.json"));
const LEGACY = z0(tapes("gap.legacy.json"));
const ENVELOPES = z0(tapes("envelopes.json"));
const RELATIONS = z0(tapes("legacy-relations.json"));

// The synthetic tapes are checked-in JSON; this narrows them without assertions.
function z0(v: unknown): Obj {
  if (Array.isArray(v)) return Object.assign({}, { list: v });
  if (!isObj(v)) throw new Error("a tape is an object");
  return v;
}
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

const NOW = num(GAP.now);
const LIVE_SINCE = new Date(num(GAP.liveSince));
const ISO = (ms: number) => new Date(ms).toISOString();

type Tape = { calls: string[]; failOnce?: Set<string> };
// Slack's Web API from the tape: a response matches by method and the params it names; a cursor is only given where the
// recorded response names one.
function tapeEnv(o: { stored?: (name: string, params: unknown[]) => Obj[]; fail?: { cursor: string; times: number } } = {}): Env & Tape {
  let left = o.fail?.times ?? 0;
  const calls: string[] = [];
  return {
    calls,
    async entryApi() {
      throw new Error("the tape has no agent apps");
    },
    async api(method, params = {}) {
      if (o.fail && params.cursor === o.fail.cursor && left > 0) {
        left--;
        throw new SlackError(method, "invalid_cursor");
      }
      calls.push(`${method} ${JSON.stringify(params)}`);
      const hit = arr(GAP.responses).find((r) => {
        const want = isObj(r.params) ? r.params : {};
        return r.method === method && Object.entries(want).every(([k, v]) => params[k] === v) && (want.cursor !== undefined || params.cursor === undefined);
      });
      if (!hit || !isObj(hit.response)) throw new Error(`the tape lacks ${method} ${JSON.stringify(params)}`);
      return hit.response;
    },
    async botApi(method, params = {}) {
      calls.push(`bot ${method}`);
      return { ok: true, channel: { id: params.channel } };
    },
    async read(name, params) {
      return o.stored?.(name, params) ?? [];
    },
    async identity() {
      return { team: "T1", domain: "acme.slack.com", user: "UOWNER" };
    },
    // The paired owner is the tape's signed-in user, with no command DM.
    async owner() {
      return { user: "UOWNER" };
    },
    // The tape's workspace has no bot: its messages come from the gap sync, as an extra workspace's do.
    async home() {
      return "T0";
    },
    now: () => NOW,
  };
}
// The same workspace as the bot's (it has the live feed).
const homeEnv = (e: Env & Tape): Env & Tape => ({ ...e, home: async () => "T1" });

function from(scope: string, page?: string): From {
  const cursor = GAP.cursors;
  const id = scope.slice(scope.indexOf(":") + 1);
  const high = isObj(cursor) ? Number(cursor[id] ?? 0) * 1000 : NOW;
  return { since: ISO(high - 2 * 3_600_000), ...(page ? { page } : {}) };
}

// One scope walked page by page, as the runner does: state carried, cursor followed.
async function walk(env: Env, scope: string, o: { start?: string } = {}): Promise<{ items: Item[]; pages: number; last: FetchResult }> {
  const items: Item[] = [];
  let state: Record<string, unknown> = {};
  let page = o.start;
  let pages = 0;
  for (;;) {
    const r = await fetchScope(env, scope, from(scope, page), state);
    if (!("page" in r)) return { items, pages, last: r };
    pages++;
    items.push(...r.page.items);
    state = { ...Object.fromEntries(Object.entries(state).filter(([k]) => !(r.page.state?.del ?? []).includes(k))), ...r.page.state?.set };
    if (r.page.done) return { items, pages, last: r };
    const next: Cursor | undefined = r.page.next;
    page = next?.page;
  }
}

const rowsOf = (items: Item[], table: string) => items.filter((i) => i.table === table).map((i) => i.row ?? {});
const news = (items: Item[]) => items.filter((i) => Date.parse(i.at) >= LIVE_SINCE.getTime());
const keyOf = (r: Obj, cols: string[]) => cols.map((c) => String(r[c])).join("/");

test("same input, same rows and events as legacy", async () => {
  const env = homeEnv(tapeEnv());
  const all: Item[] = [];
  for (const s of ["T1", "D1", "C1"]) all.push(...(await walk(env, s)).items);

  // The legacy gap pass at df9722227 on the same tape, its writes and the events it forwarded.
  const writes = arr(LEGACY.writes);
  for (const table of ["users", "channel", "message"]) {
    const keys = table === "users" ? ["team_id", "user_id"] : table === "channel" ? ["team_id", "channel_id"] : ["team_id", "channel_id", "ts"];
    const legacy = new Map(writes.filter((w) => w.table === table).map((w) => [keyOf(isObj(w.row) ? w.row : {}, keys), isObj(w.row) ? w.row : {}]));
    const ported = new Map(rowsOf(all, table).map((r) => [keyOf(r, keys), r]));
    expect([...ported.keys()].sort()).toEqual([...legacy.keys()].sort());
    for (const [k, want] of legacy) {
      expect<unknown>(ported.get(k)).toEqual(want);
    }
  }
  const events = new Map<string, SourceEvent>();
  for (const i of news(all)) for (const e of i.events ?? []) events.set(e.id, e);
  // Legacy named a message `channel:ts`; an event's identity is now the Slack team, channel and ts, and an edited message is its own
  // revision (`:edit:<edited.ts>`), so the legacy ids map onto those and nothing else differs.
  const EDITED: Record<string, string> = { "D1:1701000100.000100": ":edit:1701000120.000000" };
  const canonical = (id: string) => `T1:${id}${EDITED[id] ?? ""}`;
  const legacyEvents = new Map(arr(LEGACY.events).map((e) => [canonical(String(e.id)), { ...e, id: canonical(String(e.id)) }]));
  expect([...events.keys()].sort()).toEqual([...legacyEvents.keys()].sort());
  for (const [id, want] of legacyEvents) expect<unknown>(events.get(id)).toEqual(want);
});

test("live copy and gap copy of one message are one event", async () => {
  const env = homeEnv(tapeEnv());
  const gap = (await walk(env, "D1")).items.flatMap((i) => i.events ?? []).filter((e) => e.id === "T1:D1:1701000300.000100");
  const live = await webhook(pushOf(), { type: "events_api", payload: envelope("events_api_dm") });
  if (!("items" in live)) throw new Error("the live copy was refused");
  const liveEvents = live.items.flatMap((i) => i.events ?? []);
  expect(liveEvents).toHaveLength(1);
  expect(gap.length).toBeGreaterThan(0);
  for (const e of gap) expect<unknown>(e).toEqual(liveEvents[0]);
});

test("a live message carries its author's name, its channel's and the text its thread began with, as the warehouse holds them", async () => {
  const reply = { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C7", channel_type: "channel", user: "UOTHER", text: "agreed", ts: "1701000900.000200", thread_ts: "1701000900.000100" } };
  const asked: string[] = [];
  const read: Push["read"] = async (name, params) => {
    asked.push(`${name}:${params.join(",")}`);
    return name === "user_name" ? [{ name: "Remi" }] : name === "channel_name" ? [{ name: "platform" }] : name === "message_text" ? [{ text: "x".repeat(900) }] : [];
  };
  const live = await webhook(pushOf({ read }), { type: "events_api", payload: reply });
  if (!("items" in live)) throw new Error("the live copy was refused");
  const e = live.items.flatMap((i) => i.events ?? [])[0];
  expect(e).toMatchObject({ author: "UOTHER", author_name: "Remi", data: { resource_name: "#platform", thread_root: "x".repeat(500) } });
  expect(asked.filter((a) => !a.startsWith("bots"))).toEqual(["user_name:T1,UOTHER", "channel_name:T1,C7", "message_text:T1,C7,1701000900.000100"]);
  // A thread's own first message has no root to read, and a name the directory does not hold yet is left out.
  asked.length = 0;
  const top = { ...reply, event: { ...reply.event, thread_ts: reply.event.ts } };
  const bare = await webhook(pushOf({ read: async (name) => (asked.push(name), []) }), { type: "events_api", payload: top });
  if (!("items" in bare)) throw new Error("refused");
  expect(bare.items.flatMap((i) => i.events ?? [])[0]).not.toHaveProperty("author_name");
  expect(asked.filter((a) => a !== "bots")).toEqual(["user_name", "channel_name"]);
});

test("a gap-synced message carries the same names, each warehouse read asked once for the page", async () => {
  const asked: string[] = [];
  const env = { ...homeEnv(tapeEnv()), read: async (name: string, params: unknown[]): Promise<Obj[]> => {
    asked.push(name);
    return name === "user_name" ? [{ name: "Remi" }] : name === "channel_name" ? [{ name: "dm-room" }] : [];
  } };
  const events = (await walk(env, "D1")).items.flatMap((i) => i.events ?? []);
  expect(events.length).toBeGreaterThan(1);
  for (const e of events) expect(e).toMatchObject({ author_name: "Remi", data: { resource_name: "#dm-room" } });
  expect(asked.filter((n) => n === "user_name").length).toBeLessThan(events.length);
});

// The envelopes as each transport hands them over: Socket Mode's frame body as parsed; the signed request's raw body as
// the kernel's webhook route parses it (a JSON body, a form, or the `payload` field of a form).
function envelope(name: string): Obj {
  const e = ENVELOPES[name];
  if (!isObj(e) || !isObj(e.socket) || !isObj(e.socket.payload)) throw new Error(`no envelope ${name}`);
  return e.socket.payload;
}
function httpEnvelope(name: string): { type: string; payload: unknown } {
  const e = ENVELOPES[name];
  if (!isObj(e) || !isObj(e.http) || typeof e.http.raw !== "string" || typeof e.http.type !== "string") throw new Error(`no envelope ${name}`);
  const { raw, type } = e.http;
  if (type === "events_api") return { type, payload: JSON.parse(raw) };
  const form = new URLSearchParams(raw);
  return { type, payload: JSON.parse(form.get("payload") ?? "null") };
}
function socketEnvelope(name: string): { type: string; payload: unknown } {
  const e = ENVELOPES[name];
  if (!isObj(e) || !isObj(e.socket) || typeof e.socket.type !== "string") throw new Error(`no envelope ${name}`);
  return { type: e.socket.type, payload: e.socket.payload as Json };
}

function pushOf(o: { owner?: Paired; read?: Push["read"]; saved?: [string, string][]; held?: { key: string; code: string; user: string; channel: string }[]; home?: string | undefined; account?: string | undefined } = {}): Push {
  return {
    account: async () => ("account" in o ? o.account : "default"),
    home: async () => ("home" in o ? o.home : "T1"),
    owner: async () => o.owner ?? { user: "UOWNER", channel: "D0" },
    read: o.read ?? (async () => []),
    appOf: async (agent) => (o.owner?.apps ?? []).find((a) => a.agent === agent),
    hold: async (p) => void o.held?.push(p),
    saveResponse: async (t, u) => void o.saved?.push([t, u]),
    now: () => NOW,
  };
}

test("a pairing code DM'd to the bot is held for its sender and never logged or forwarded", async () => {
  const held: { key: string; code: string; user: string; channel: string }[] = [];
  const code = "A".repeat(11) + "b-_" + "9".repeat(8);
  const dm = { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "D7", channel_type: "im", user: "UNEW", text: ` ${code} `, ts: "1701000400.000100" } } };
  const paired = await webhook(pushOf({ held }), dm);
  // The held code redeems when this event commits (the kernel has taken the account); the event itself carries no code.
  expect(paired).toMatchObject({ account: "default", scope: "D7", items: [{ events: [{ kind: "slack.pair", id: "pair:D7:1701000400.000100", author: "UNEW", data: { key: "D7:1701000400.000100" } }] }] });
  expect(JSON.stringify(paired)).not.toContain(code);
  expect(held).toEqual([{ key: "D7:1701000400.000100", code, user: "UNEW", channel: "D7" }]);
  // In a channel the same text is an ordinary message, and nothing pairs.
  const inChannel = { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "C7", channel_type: "channel", user: "UNEW", text: code, ts: "1701000400.000200" } } };
  const r = await webhook(pushOf({ held }), inChannel);
  expect("items" in r && r.items.length).toBe(1);
  expect(held).toHaveLength(1);
});

test("http and socket envelopes map identically", async () => {
  for (const name of Object.keys(ENVELOPES)) {
    const a = await webhook(pushOf(), socketEnvelope(name));
    const b = await webhook(pushOf(), httpEnvelope(name));
    expect(b).toEqual(a);
    expect("items" in a && a.items.length).toBeGreaterThan(0);
  }
});

test("a foreign team is rejected by webhook()", async () => {
  const foreign = { ...envelope("events_api_dm"), team_id: "T9" };
  expect(await webhook(pushOf(), { type: "events_api", payload: foreign })).toEqual({ reject: "foreign_installation" });
  expect(await webhook(pushOf(), { type: "interactive", payload: { ...envelope("button"), team: { id: "T9" } } })).toEqual({ reject: "foreign_installation" });
  // No payload names a team, or the instance has no bot: nothing is this instance's.
  expect(await webhook(pushOf(), { type: "events_api", payload: { event: {} } })).toEqual({ reject: "foreign_installation" });
  expect(await webhook(pushOf({ home: undefined }), { type: "events_api", payload: envelope("events_api_dm") })).toEqual({ reject: "foreign_installation" });
});

test("a button becomes slack.action, and the response_url stays out of the log", async () => {
  const saved: [string, string][] = [];
  const btn = await webhook(pushOf({ saved }), socketEnvelope("button"));
  if (!("items" in btn)) throw new Error("refused");
  expect(btn.items[0]?.events).toEqual([
    {
      connection: "slack", resource: "D0", id: "action:789.012.def", kind: "slack.action", author: "UOWNER", from_owner: true,
      data: { action: "answer", value: "yes", channel: "D0", message_ts: "1701000700.000300", trigger: "789.012.def", message: { text: "Ship it?", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Ship it?" } }] } },
    },
  ]);
  expect(saved).toEqual([["789.012.def", "https://hooks.slack.com/actions/T1/2/secret"]]);
  expect(JSON.stringify(btn)).not.toContain("hooks.slack.com");
  // With nobody paired, nobody is the owner.
  const unpaired = await webhook(pushOf({ owner: {} }), socketEnvelope("button"));
  expect("items" in unpaired && unpaired.items[0]?.events?.[0]?.from_owner).toBe(false);
});

test("pushed messages: edits update the row, deletes are tombstones, a pairing code is never stored", async () => {
  const edit = await webhook(pushOf(), socketEnvelope("events_api_edit"));
  const del = await webhook(pushOf(), socketEnvelope("events_api_delete"));
  if (!("items" in edit) || !("items" in del)) throw new Error("refused");
  expect(edit.items[0]).toMatchObject({ at: ISO(1701000500000), table: "message", row: { channel_id: "C1", ts: "1701000400.000100", text: "edited text", edited_at: "2023-11-26T12:08:20.000Z" } });
  // An edit is a revision of its own: its event carries the edit's time.
  expect(edit.items[0]?.events?.map((e) => e.id)).toEqual(["T1:C1:1701000400.000100:edit:1701000500.000000"]);
  expect(del.items[0]).toMatchObject({ at: ISO(NOW), table: "message", tombstone: true, row: { deleted: true, text: null } });
  const code = { ...envelope("events_api_dm"), event: { type: "message", channel: "D1", channel_type: "im", user: "UOWNER", ts: "1701000800.000100", text: "A".repeat(22) } };
  // The code is held for the pairing, never stored as a message or forwarded as text.
  const held = await webhook(pushOf(), { type: "events_api", payload: code });
  expect(held).toMatchObject({ account: "default", items: [{ events: [{ kind: "slack.pair" }] }] });
  expect(JSON.stringify(held)).not.toContain("A".repeat(22));
  const pin = await webhook(pushOf(), socketEnvelope("events_api_pin"));
  expect("items" in pin && pin.items[0]?.events?.[0]).toMatchObject({ id: "T1:C1:1701000400.000100:reaction_added:1701000600.000200", kind: "reaction_added", author: "UOWNER" });
});

test("an extra workspace maps its messages as the bot workspace does, its conversations named by team, the signed-in owner attested", async () => {
  const items = (await walk(tapeEnv(), "C1")).items.concat((await walk(tapeEnv(), "D1")).items);
  const events = items.flatMap((i) => i.events ?? []);
  expect(events.map((e) => e.id).sort()).toEqual(["T1:C1:1701000060.000100", "T1:C1:1701000400.000100", "T1:D1:1701000100.000100:edit:1701000120.000000", "T1:D1:1701000200.000100", "T1:D1:1701000300.000100", "T1:D1:1701000350.000100"]);
  expect(events.every((e) => e.resource?.startsWith("T1:") && e.data?.team === "T1" && e.to_agent === undefined)).toBe(true);
  expect(events.find((e) => e.id === "T1:D1:1701000200.000100")).toMatchObject({ from_owner: true });
  expect(events.filter((e) => e.data?.catch_up === true).map((e) => e.id).sort()).toEqual(["T1:C1:1701000400.000100", "T1:D1:1701000100.000100:edit:1701000120.000000", "T1:D1:1701000200.000100", "T1:D1:1701000300.000100", "T1:D1:1701000350.000100"]);
});

test("the weekly scope tombstones what Slack no longer returns, and only after reading the whole week", async () => {
  const stored = [{ ts: "1701000300.000100", thread_ts: "1701000300.000100" }, { ts: "1701000299.000100", thread_ts: null }, { ts: "1701000350.000100", thread_ts: "1701000300.000100" }, { ts: "1701000333.000100", thread_ts: "1701000111.000100" }];
  const env = tapeEnv({ stored: (name) => (name === "week_messages" ? stored : []) });
  const first = await fetchScope(env, "week:D1", from("week:D1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page.done).toBe(false);
  expect(first.page.items.filter((i) => i.tombstone)).toEqual([]);
  const state = first.page.state?.set ?? {};
  const last = await fetchScope(env, "week:D1", from("week:D1", "D1p2"), state);
  if (!("page" in last)) throw new Error("no page");
  // 1701000299 is in no read; 1701000333 belongs to a thread this read never named, so it is left alone.
  expect(last.page.items.filter((i) => i.tombstone).map((i) => i.row?.ts)).toEqual(["1701000299.000100"]);
  expect(last.page.state?.del).toContain("live.seen");
});

test("scopes: a DM stays on with bulk off, a channel needs bulk, and every scope is purged with its account", async () => {
  const list = await scopes(tapeEnv());
  expect(list.map((s) => s.scope)).toEqual(["T1", "D1", "week:D1", "C1", "week:C1"]);
  expect(list.filter((s) => s.requiredBy).map((s) => s.scope)).toEqual(["T1", "D1", "week:D1"]);
  expect(list.every((s) => s.retire === "purge")).toBe(true);
});

test("summon_check: a conversation Slack won't describe is excluded; an unreachable Slack is no answer", async () => {
  const env = (error: string | undefined): Env => ({ ...tapeEnv(), api: async (m) => (error ? Promise.reject(error === "boom" ? new Error("network") : new SlackError(m, error)) : { ok: true }) });
  expect(await summonCheck(env(undefined), "slack|default|C1|1.1")).toBe("ok");
  expect(await summonCheck(env("channel_not_found"), "slack|default|C1|")).toBe("excluded");
  await expect(summonCheck(env("boom"), "slack|default|C1|")).rejects.toThrow("network");
});

// --- Against the real runner's page transaction ---

const key = (scope: string): SourceKey => ({ source: "slack", connection: "slack", account: "default", scope });

async function committed(run: (s: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const s = await setup();
  try {
    await run(s);
  } finally {
    await s.w.close();
  }
}

async function setup() {
  const w = await sourcesDb();
  const parsed = await w.apply(decl, "slack");
  await w.db.store.tx(async (tx) => {
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', 'default', $2)", [w.ws, LIVE_SINCE]);
    await tx.query(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms, live_run)
       values ($1, 'slack', 'default', 'D1', 'live', 'purge', $2, $3, 0, 60000, 'r1')`,
      [w.ws, LIVE_SINCE, JSON.stringify({ kind: "time", high: ISO(num(isObj(GAP.cursors) ? GAP.cursors.D1 : 0) * 1000) })],
    );
  });
  const q = async (sql: string, p: unknown[] = []) => (await w.db.owner.pool.query(sql, p)).rows;
  // Walks the scope through the page transaction, page by page, following the cursor the way a pass does.
  const pass = async (env: Env) => {
    let state: Record<string, unknown> = {};
    const outcomes: string[] = [];
    for (;;) {
      const s = await w.db.store.tx((tx) => loadScope(tx, w.ws, key("D1"), { lock: false, state: true }));
      const c = s?.live;
      if (!c || c.kind !== "time") throw new Error("no live cursor");
      const r = await fetchScope(env, "D1", { since: ISO(Date.parse(c.high) - 2 * 3_600_000), ...(c.page ? { page: c.page } : {}) }, s?.moduleState ?? state);
      if (!("page" in r)) {
        outcomes.push(Object.keys(r)[0] ?? "?");
        return outcomes;
      }
      const out = await w.db.store.tx((tx) =>
        commitPage(tx, w.ws, key("D1"), r.page, { kind: "pass", run: "r1", walk: "live", readCursor: c }, { decl: parsed, attests: true, writes: () => true, now: new Date(NOW) }),
      );
      if ("kind" in out) throw new Error(`refused: ${out.why}`);
      outcomes.push("page");
      state = {};
      if (r.page.done) return outcomes;
    }
  };
  const rows = () => q("select ts, text, baseline from src_slack.message order by ts");
  const events = () => q("select source_id from events.log where kind not like 'source.%' order by position");
  return { w, parsed, pass, rows, events, q };
}

test("relations match legacy", () =>
  committed(async (s) => {
    const have = await s.q(
      `select c.table_name as rel, c.column_name as col, c.data_type as type from information_schema.columns c where c.table_schema = 'src_slack' and c.column_name <> 'workspace_id' and c.table_name not in ('scope', 'change')`,
    );
    const view = (r: Obj) => `${r.rel}.${r.col}:${r.type}`;
    const want = arr(RELATIONS.list).map(view).sort();
    expect(have.map(view).sort()).toEqual(want);
  }));

test("second replay changes nothing", () =>
  committed(async (s) => {
    const env = homeEnv(tapeEnv());
    await s.pass(env);
    const rows = await s.rows();
    const events = await s.events();
    expect(rows.map((r) => r.ts)).toEqual(["1701000100.000100", "1701000200.000100", "1701000300.000100", "1701000350.000100"]);
    expect(new Set(events.map((e) => e.source_id)).size).toBe(events.length);
    expect(events).toHaveLength(4);
    // The live cursor moved on; replaying the same tape from the very start commits the same rows and no new event.
    await s.q("update core.source_scopes set live = $1 where scope = 'D1'", [JSON.stringify({ kind: "time", high: ISO(num(isObj(GAP.cursors) ? GAP.cursors.D1 : 0) * 1000) })]);
    await s.pass(env);
    expect(await s.rows()).toEqual(rows);
    expect(await s.events()).toEqual(events);
  }));

test("dead cursor injected at page 2 repairs", () =>
  committed(async (s) => {
    const env = homeEnv(tapeEnv({ fail: { cursor: "D1p2", times: 1 } }));
    // Page 1 commits, page 2 answers invalid_cursor: the module says so and the host repairs from the committed time.
    expect(await s.pass(env)).toEqual(["page", "cursorInvalid"]);
    // The repair restarts the listing from the committed high less the overlap: the tape's pages are read again, whole.
    await s.q("update core.source_scopes set live = $1 where scope = 'D1'", [JSON.stringify({ kind: "time", high: ISO(num(isObj(GAP.cursors) ? GAP.cursors.D1 : 0) * 1000) })]);
    await s.pass(env);
    expect((await s.rows()).map((r) => r.ts)).toEqual(["1701000100.000100", "1701000200.000100", "1701000300.000100", "1701000350.000100"]);
    const events = await s.events();
    expect(new Set(events.map((e) => e.source_id)).size).toBe(events.length);
  }));

// A message in a group DM (`G9`): only the conversation's own description says it is one.
const GROUP_DM = { ok: true, messages: [{ type: "message", user: "UOTHER", text: "lunch?", ts: "1701000500.000100" }], response_metadata: { next_cursor: "" } };
const groupEnv = (type: "mpim" | "private"): Env & Tape => {
  const env = homeEnv(tapeEnv());
  return {
    ...env,
    home: async () => "T0",
    async api(method, params = {}) {
      if (params.channel !== "G9") return env.api(method, params);
      env.calls.push(`${method} ${JSON.stringify(params)}`);
      return method === "conversations.info" ? { ok: true, channel: type === "mpim" ? { id: "G9", is_mpim: true } : { id: "G9", is_private: true, is_group: true } } : GROUP_DM;
    },
  };
};

test("a group DM stays a group DM: its type comes from the conversation, once, and rides the scope state", async () => {
  const env = groupEnv("mpim");
  const r = await walk(env, "G9");
  expect(rowsOf(r.items, "message")[0]).toMatchObject({ channel_id: "G9", channel_type: "mpim" });
  expect(r.items.flatMap((i) => i.events ?? []).map((e) => e.id)).toEqual(["T1:G9:1701000500.000100"]);
  // The type is kept in the scope's state, so the next walk does not ask Slack again.
  const again = await fetchScope(env, "G9", from("G9"), { type: ["mpim"] });
  if (!("page" in again)) throw new Error("no page");
  expect(again.page.state?.del).not.toContain("type");
  expect(env.calls.filter((c) => c.startsWith("conversations.info"))).toHaveLength(1);
  // A private channel with the same kind of id is not a DM.
  expect(rowsOf((await walk(groupEnv("private"), "G9")).items, "message")[0]).toMatchObject({ channel_type: "private" });
});

test("from.until bounds a resync: history and replies ask Slack for nothing newer", async () => {
  const env = homeEnv(tapeEnv());
  const until = ISO(NOW - 1000);
  const r = await fetchScope(env, "D1", { ...from("D1"), until }, {});
  if (!("page" in r)) throw new Error("no page");
  const latest = tsAt(NOW - 1000);
  expect(env.calls.filter((c) => c.startsWith("conversations.history"))[0]).toContain(`"latest":"${latest}"`);
  await fetchScope(env, "D1", { ...from("D1", "D1p2"), until }, r.page.state?.set ?? {});
  expect(env.calls.filter((c) => c.startsWith("conversations.replies")).length).toBeGreaterThan(0);
  for (const c of env.calls.filter((c) => c.startsWith("conversations."))) expect(c).toContain(`"latest":"${latest}"`);
});

test("a delivery for a team with no signed-in account is refused loudly, and one with an account is bound to it", async () => {
  await expect(webhook(pushOf({ account: undefined }), { type: "events_api", payload: envelope("events_api_dm") })).rejects.toThrow("team T1 has no signed-in account");
  const ok = await webhook(pushOf({ account: "work" }), { type: "events_api", payload: envelope("events_api_dm") });
  expect("account" in ok && ok.account).toBe("work");
  // The row keeps Slack's team as vendor identity.
  const edit = await webhook(pushOf({ account: "work" }), socketEnvelope("events_api_edit"));
  expect("items" in edit && edit.items[0]?.row?.team_id).toBe("T1");
});

test("retiring a conversation's scope purges its rows (and its names), never another conversation's or team's", () =>
  committed(async (s) => {
    await s.pass(homeEnv(tapeEnv()));
    // Another team's conversation and another conversation of this team stay.
    for (const [team, channel] of [["T2", "C9"], ["T1", "C1"]]) await s.q("insert into src_slack.message (workspace_id, team_id, channel_id, ts, text, deleted) select workspace_id, $1, $2, '1.000100', 'kept', false from src_slack.message limit 1", [team, channel]);
    await s.q("insert into src_slack.channel (workspace_id, team_id, channel_id, name) select $1, 'T1', 'D1', 'dm'", [s.w.ws]);
    await s.w.db.store.tx((tx) => applyEffects(tx, s.w.ws, { ...key("D1"), connection: "slack" }, [{ kind: "purge" }], { decl: s.parsed, now: new Date(NOW) }));
    expect(await s.q("select team_id, channel_id from src_slack.message order by team_id desc")).toEqual([{ team_id: "T2", channel_id: "C9" }, { team_id: "T1", channel_id: "C1" }]);
    expect(await s.q("select 1 from src_slack.channel where team_id = 'T1'")).toEqual([]);
  }));

test("a poll of the bot's workspace attests the paired owner, never the signed-in user, as the webhook does", async () => {
  const mine = async (paired: Paired) => (await walk({ ...homeEnv(tapeEnv()), owner: async () => paired }, "D1")).items.flatMap((i) => i.events ?? []).filter((e) => e.author === "UOWNER");
  expect((await mine({ user: "UOWNER" })).length).toBeGreaterThan(0);
  expect((await mine({ user: "UOWNER" })).every((e) => e.from_owner === true)).toBe(true);
  // Nobody paired, or someone else: the signed-in user's own messages carry no owner attestation.
  for (const paired of [{}, { user: "UPAIRED" }]) expect((await mine(paired)).every((e) => e.from_owner === false)).toBe(true);
});

test("a conversation gone for good is an empty page, but a missing permission fails loudly", async () => {
  const failing = (code: string): Env => ({ ...homeEnv(tapeEnv()), api: async (m) => Promise.reject(new SlackError(m, code)) });
  expect(await fetchScope(failing("channel_not_found"), "D1", from("D1"), {})).toEqual({ page: { items: [], done: true } });
  for (const code of ["missing_scope", "access_denied"]) await expect(fetchScope(failing(code), "D1", from("D1"), {})).rejects.toThrow(code);
});

test("the weekly pass reads the threads of stored roots history no longer lists", async () => {
  const env = homeEnv(tapeEnv({ stored: (name) => (name === "roots" ? [{ ts: "1690000000.000100" }] : []) }));
  const api = env.api;
  const asked: string[] = [];
  const first = await fetchScope({ ...env, async api(method, params = {}) {
    if (method === "conversations.replies" && params.ts === "1690000000.000100") {
      asked.push(params.ts);
      return { ok: true, messages: [{ ts: "1690000000.000100" }, { ts: "1701000250.000100", thread_ts: "1690000000.000100", user: "UX", text: "late reply" }], response_metadata: { next_cursor: "" } };
    }
    return api(method, params);
  } }, "week:D1", from("week:D1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(asked).toEqual(["1690000000.000100"]);
  expect(rowsOf(first.page.items, "message").map((m) => m.ts)).toContain("1701000250.000100");
});

const MENTIONS = { type: "events_api", payload: { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C1", channel_type: "channel", user: "UOTHER", text: "<@UBOT2> please file this", ts: "1701000900.000100" } } };

test("a message to the instance's bot, or naming another bot, is classified as legacy did", async () => {
  // A person's DM to our bot is addressed to its receiver.
  const dm = { type: "events_api", payload: { team_id: "T1", authorizations: [{ is_bot: true, user_id: "UBOT" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOTHER", text: "hello bot", ts: "1701000800.000100" } } };
  const to = await webhook(pushOf({ owner: { user: "UOWNER", channel: "D0", bot: "UBOT" } }), dm);
  expect("items" in to && to.items[0]?.events?.[0]).toMatchObject({ kind: "message", to_agent: "*", entry: "slack:bot" });
  // A mention of another bot of the workspace (from its ingested directory) is flagged for Intake.
  const other = await webhook(pushOf({ read: async (name) => (name === "bots" ? [{ user_id: "UBOT2" }] : []) }), MENTIONS);
  expect("items" in other && other.items[0]?.events?.[0]?.data).toMatchObject({ other_bot: true });
  // Only the users a message names are looked up (never the workspace's whole directory), and none when it names nobody.
  const asked: unknown[][] = [];
  const read: Push["read"] = async (name, params) => (name === "bots" && asked.push(params), []);
  await webhook(pushOf({ read }), MENTIONS);
  await webhook(pushOf({ read }), { ...MENTIONS, payload: { ...MENTIONS.payload, event: { ...MENTIONS.payload.event, text: "no mentions here" } } });
  expect(asked).toEqual([["T1", ["UBOT2"]]]);
  const plain = await webhook(pushOf(), MENTIONS);
  expect("items" in plain && plain.items[0]?.events?.[0]?.data?.other_bot).toBeUndefined();
});

test("retiring a workspace's directory scope purges its people and their change log, and no other team's", () =>
  committed(async (s) => {
    for (const team of ["T1", "T2"]) await s.q("insert into src_slack.users (workspace_id, team_id, user_id, handle) values ($1, $2, 'U1', 'x')", [s.w.ws, team]);
    await s.w.db.store.tx((tx) => applyEffects(tx, s.w.ws, { ...key("T1"), connection: "slack" }, [{ kind: "purge" }], { decl: s.parsed, now: new Date(NOW) }));
    expect(await s.q("select team_id from src_slack.users")).toEqual([{ team_id: "T2" }]);
  }));

test("a conversation that came to the bot is checked with the bot's token, the owner's with the sign-in", async () => {
  const env = tapeEnv();
  const api = env.api;
  env.api = async (method, params = {}) => (method === "conversations.info" ? (env.calls.push(`${method} ${JSON.stringify(params)}`), { ok: true }) : api(method, params));
  expect(await summonCheck(env, "slack|default|D5||slack:bot")).toBe("ok");
  expect(await summonCheck(env, "slack|default|T2:D5|")).toBe("ok");
  expect(env.calls.filter((c) => c.startsWith("bot "))).toEqual(["bot conversations.info"]);
  expect(env.calls.filter((c) => c.startsWith("conversations.info")).map((c) => JSON.parse(c.slice(c.indexOf(" ") + 1)).channel)).toEqual(["D5"]);
});

test("a rate limit mid-page commits the messages read so far and resumes with the threads left", async () => {
  const env = homeEnv(tapeEnv());
  const api = env.api;
  let limited = true;
  const limit = { ...env, async api(method: string, params: Record<string, string> = {}) {
    if (method === "conversations.replies" && limited) {
      limited = false;
      throw new RateLimited(7000);
    }
    return api(method, params);
  } };
  const first = await fetchScope(limit, "D1", from("D1"), {});
  if (!("page" in first)) throw new Error("the page was dropped");
  expect(first.page.done).toBe(false);
  expect(first.page.retryAfterMs).toBe(7000);
  expect(first.page.next?.page).toBe("threads");
  expect(rowsOf(first.page.items, "message").length).toBeGreaterThan(0);
  // The retry reads the threads left, then goes on with the history Slack paged.
  const state = first.page.state?.set ?? {};
  const again = await fetchScope(limit, "D1", from("D1", "threads"), state);
  if (!("page" in again)) throw new Error("no page");
  expect(env.calls.filter((c) => c.startsWith("conversations.history"))).toHaveLength(1);
  expect(again.page.next?.page).toBe("D1p2");
  expect(again.page.state?.set).toMatchObject({ "live.pending": [], "live.after": [] });
});

// A pass reads the live walk first and then resumes a paused history walk, in one scope's shared module state.
test("a live page between a history walk's pause and its resume leaves the walk's pending threads and next page alone", async () => {
  const env = homeEnv(tapeEnv());
  const api = env.api;
  let limited = true;
  const limit = { ...env, async api(method: string, params: Record<string, string> = {}) {
    if (method === "conversations.replies" && limited) {
      limited = false;
      throw new RateLimited(7000);
    }
    return api(method, params);
  } };
  const until = ISO(NOW - 1000);
  const paused = await fetchScope(limit, "D1", { ...from("D1"), until }, {});
  if (!("page" in paused)) throw new Error("the page was dropped");
  expect(paused.page.next?.page).toBe("threads");
  const held = paused.page.state?.set ?? {};
  expect(held["history.after"]).toEqual(["D1p2"]);
  // The next pass's live walk runs first and finishes, clearing its own keys.
  let state: Record<string, unknown> = held;
  for (let page: string | undefined, done = false; !done; ) {
    const live = await fetchScope(limit, "D1", from("D1", page), state);
    if (!("page" in live)) throw new Error("no page");
    state = { ...Object.fromEntries(Object.entries(state).filter(([k]) => !(live.page.state?.del ?? []).includes(k))), ...live.page.state?.set };
    done = live.page.done;
    page = live.page.next?.page;
  }
  expect(Object.keys(state).filter((k) => k.startsWith("live."))).toEqual([]);
  expect(state["history.after"]).toEqual(["D1p2"]);
  expect(state["history.pending"]).toEqual(held["history.pending"]);
  // The history walk resumes where it paused: the threads it had left, then the page Slack named.
  const again = await fetchScope(limit, "D1", { ...from("D1", "threads"), until }, state);
  if (!("page" in again)) throw new Error("no page");
  expect(again.page.next?.page).toBe("D1p2");
});

test("a walk paused before the live and history keys were split resumes from its unprefixed state; only the history walk clears it", async () => {
  const env = homeEnv(tapeEnv());
  const legacy = { pending: [], after: ["D1p2"], newest: ["1701000100"], readFrom: [tsAt(NOW)] };
  for (const until of [undefined, ISO(NOW - 1000)]) {
    const again = await fetchScope(env, "D1", { ...from("D1", "threads"), ...(until ? { until } : {}) }, legacy);
    if (!("page" in again)) throw new Error("no page");
    expect(again.page.next?.page).toBe("D1p2");
    const last = await fetchScope(env, "D1", { ...from("D1", "D1p2"), ...(until ? { until } : {}) }, legacy);
    if (!("page" in last)) throw new Error("no page");
    if (until) expect(last.page.state?.del).toContain("after");
    else expect(last.page.state?.del).not.toContain("after");
  }
});

test("a live walk that is mid-way and finishes leaves a paused unprefixed history walk's keys for the walk that resumes them", async () => {
  const env = homeEnv(tapeEnv());
  const state = { pending: [], after: ["D1p2"], newest: ["1701000100"], readFrom: [tsAt(NOW)], "live.newest": ["1701000200"], "live.readFrom": [tsAt(NOW)] };
  const last = await fetchScope(env, "D1", from("D1", "D1p2"), state);
  if (!("page" in last)) throw new Error("no page");
  expect(last.page.state?.del).toContain("live.after");
  expect(last.page.state?.del).not.toContain("after");
  // The same when the live walk itself resumed from the unprefixed keys (a walk paused before the upgrade): the history walk's keys stay.
  const resumed = await fetchScope(env, "D1", from("D1", "D1p2"), { pending: [], after: ["D1p2"], newest: ["1701000100"], readFrom: [tsAt(NOW)] });
  if (!("page" in resumed)) throw new Error("no page");
  expect(resumed.page.state?.del).not.toContain("after");
  expect(resumed.page.state?.del).not.toContain("pending");
  expect(last.page.state?.del).not.toContain("pending");
});

test("conversations the live feed stored but the owner is not in are scopes too, so a disconnect purges them", async () => {
  const list = await scopes(tapeEnv({ stored: (name) => (name === "stored" ? [{ channel_id: "D1", channel_type: "im" }, { channel_id: "D9", channel_type: "im" }] : []) }));
  expect(list.filter((s) => s.scope === "D1")).toHaveLength(1);
  expect(list.find((s) => s.scope === "D9")).toEqual({ scope: "D9", retire: "purge", historyDays: 0, everyMs: 604_800_000, requiredBy: ["intake"] });
});

// Slack's Tier 3 (conversations.history and conversations.replies, an internal app): 50 calls a minute per method and workspace.
const TIER3_PER_HOUR = 50 * 60;
// A workspace of `n` conversations the owner is in, the first `active` of them with stored messages (the newest first).
function wideEnv(n: number, active: number): Env & Tape {
  const ids = Array.from({ length: n }, (_, i) => `C${i}`);
  return {
    ...tapeEnv({ stored: (name) => (name === "stored" ? ids.slice(0, active).map((id, i) => ({ channel_id: id, channel_type: "public", last_at: ISO(NOW - i * 60_000) })) : []) }),
    async api(_method, params = {}) {
      const at = Number(params.cursor ?? 0);
      return { ok: true, channels: ids.slice(at, at + 200).map((id) => ({ id, is_channel: true })), response_metadata: { next_cursor: at + 200 < n ? String(at + 200) : "" } };
    },
  };
}
const perHour = (list: { scope: string; everyMs?: number }[]) => list.reduce((sum, s) => sum + (s.everyMs ? 3_600_000 / s.everyMs : 0), 0);

test("the steady polls of 4,000 conversations take under a fifth of Slack's conversations.history limit", async () => {
  const list = await scopes(wideEnv(4000, 400));
  expect(list.filter((s) => s.scope.startsWith("C"))).toHaveLength(4000);
  // A quiet conversation's pass is one conversations.history call (below), so passes an hour are its calls an hour.
  expect(perHour(list)).toBeLessThanOrEqual(TIER3_PER_HOUR / 5);
  // The most recently active are the ones polled often.
  expect(list.find((s) => s.scope === "C0")?.everyMs).toBe(3_600_000);
  expect(list.find((s) => s.scope === "C3999")?.everyMs).toBe(86_400_000);
  // However many there are.
  expect(perHour(await scopes(wideEnv(60_000, 400)))).toBeLessThanOrEqual(TIER3_PER_HOUR / 5);
});

test("a quiet conversation's poll is one conversations.history call", async () => {
  const calls: string[] = [];
  const env: Env = { ...tapeEnv(), api: async (method) => (calls.push(method), { ok: true, messages: [] }) };
  const r = await fetchScope(env, "D7", { since: ISO(NOW - 3_600_000) }, { type: ["im"] });
  expect("page" in r && r.page.done).toBe(true);
  expect(calls).toEqual(["conversations.history"]);
});

test("a live poll re-reads the threads active from a day before the previous poll, and records when it began", async () => {
  const asked: unknown[][] = [];
  const env: Env = { ...tapeEnv({ stored: (name, params) => (name === "active_threads" && asked.push(params), []) }), api: async () => ({ ok: true, messages: [] }) };
  const r = await fetchScope(env, "D7", { since: ISO(NOW - 3_600_000) }, { type: ["im"], polled: [tsAt(NOW - 86_400_000)] });
  expect(asked.map((p) => p[2])).toEqual(["172800 seconds"]);
  expect("page" in r && r.page.state?.set).toEqual({ polled: [tsAt(NOW)] });
  asked.length = 0;
  await fetchScope(env, "D7", { since: ISO(NOW - 3_600_000) }, { type: ["im"] });
  expect(asked.map((p) => p[2])).toEqual(["86400 seconds"]);
});

// An agent's own Slack app: its socket's events are that agent's, by the app's entry, and only what its own bot was sent.
const ADA = { agent: "ada", app_id: "A2APP", bot_user: "UADABOT" };
const appFrame = (event: Record<string, unknown>, o: { bot?: string; team?: string } = {}) => ({
  agent: "ada",
  body: { team_id: o.team ?? "T1", type: "event_callback", authorizations: [{ is_bot: true, user_id: o.bot ?? "UADABOT" }], event },
});

test("a DM to an agent's own app is that agent's, with the app's entry, attested as the owner's", async () => {
  const owner: Paired = { user: "UOWNER", channel: "D0", apps: [ADA] };
  const dm = { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" };
  const r = await webhook(pushOf({ owner }), { type: APP_EVENTS, payload: appFrame(dm) });
  if (!("items" in r)) throw new Error("not a delivery");
  expect(r.account).toBe("default");
  expect(r.items).toHaveLength(1);
  expect(r.items[0]).not.toHaveProperty("table");
  expect(r.items[0]?.events?.[0]).toMatchObject({ id: "T1:D5:1701000900.000100", kind: "message", to_agent: "ada", entry: "slack:app:A2APP", from_owner: true });
});

test("another bot's authorization, another workspace, a pairing code or an unproven app delivers nothing", async () => {
  const owner: Paired = { user: "UOWNER", channel: "D0", apps: [ADA] };
  const dm = { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "hello" };
  // The user-token copy of the same app (the instance's own stream) is not this agent's.
  expect(await webhook(pushOf({ owner }), { type: APP_EVENTS, payload: appFrame(dm, { bot: "UOTHER" }) })).toMatchObject({ items: [] });
  expect(await webhook(pushOf({ owner }), { type: APP_EVENTS, payload: appFrame({ ...dm, text: "A".repeat(22) }) })).toMatchObject({ items: [] });
  expect(await webhook(pushOf({ owner }), { type: APP_EVENTS, payload: appFrame(dm, { team: "T9" }) })).toEqual({ reject: "foreign_installation" });
  await expect(webhook(pushOf({ owner: { user: "UOWNER", channel: "D0" } }), { type: APP_EVENTS, payload: appFrame(dm) })).rejects.toThrow("no proven app of agent ada");
});

test("the instance's own stream sees an owner DM with an agent's bot as that agent's, so either stream makes the same event", async () => {
  const peers = new Map([["D5", "UADABOT"]]);
  const owner: Paired = { user: "UOWNER", channel: "D0", bot: "UBOT", apps: [ADA], peers };
  const dm = { team_id: "T1", type: "event_callback", authorizations: [{ is_bot: false, user_id: "UOWNER" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" } };
  const r = await webhook(pushOf({ owner }), { type: "events_api", payload: dm });
  if (!("items" in r)) throw new Error("not a delivery");
  expect(r.items[0]?.events?.[0]).toMatchObject({ id: "T1:D5:1701000900.000100", to_agent: "ada", entry: "slack:app:A2APP" });
});

// The event's resource, thread root and permalink are what the router keys a conversation by and what a chat links back to.
test("a channel message gives its thread root, a DM's top-level message gives none", () => {
  const route = { isBot: () => false, bots: {} } as unknown as Parameters<typeof toSourceEvent>[2];
  const base = { type: "message", text: "hello", user: "UOWNER", ts: "1712345678.000100" };
  const inThread = toSourceEvent({ event: { ...base, channel: "C0TEAM", channel_type: "channel", thread_ts: "1712345600.000100" }, authorizations: [{ is_bot: false }] }, "UOWNER", route);
  expect([inThread && "thread" in inThread ? inThread.thread : undefined, inThread?.url]).toEqual(["1712345600.000100", "https://slack.com/archives/C0TEAM/p1712345678000100"]);
  const dm = toSourceEvent({ event: { ...base, channel: "D0OWNER1", channel_type: "im" }, authorizations: [{ is_bot: false }] }, "UOWNER", route);
  expect(dm && "thread" in dm).toBe(false);
});
