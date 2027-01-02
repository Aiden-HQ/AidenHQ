import { CursorInvalid, type Cursor, type FetchResult, type HostApi, type Item, type Json, type Page, type SourceEvent, type SourceImpl } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceKey } from "../../../src/kinds/index.ts";
import { applyEffects, commitPage, loadScope } from "../../../src/sources/index.ts";
import { sourceWorld, sourcesDb } from "../../../test/fixtures/source-world.ts";
import { checkExpected } from "../../../test/fixtures/source-suite.ts";
import { slack } from "../../../test/fixtures/expected-slack.ts";
import { forgetAll } from "../src/cache.ts";
import { stageFiles } from "../src/files.ts";
import { eventOf, fileKey, isObj, tsAt, type Obj } from "../src/map.ts";
import { PaceYield } from "../src/pace.ts";
import { APP_EVENTS, decl, feedGapScopes, fetchScope, RateLimited, scopes, SlackError, start, summonCheck, webhook, type Env, type From, type Paired, type Push } from "../src/source.ts";

const tapes = (name: string): unknown => JSON.parse(readFileSync(join(import.meta.dir, "tapes", name), "utf8"));
const GAP = z0(tapes("gap.json"));
const ENVELOPES = z0(tapes("envelopes.json"));

// The synthetic tapes are checked-in JSON; this narrows them without assertions.
function z0(v: unknown): Obj {
  if (Array.isArray(v)) return Object.assign({}, { list: v });
  if (!isObj(v)) throw new Error("a tape is an object");
  return v;
}
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

const NOW = num(GAP.now);
const DAY = 86_400_000;
const LIVE_SINCE = new Date(num(GAP.liveSince));
const ISO = (ms: number) => new Date(ms).toISOString();

type Tape = { calls: string[]; failOnce?: Set<string> };
// Slack's Web API from the tape: a response matches by method and the params it names; a cursor is only given where the
// recorded response names one.
function tapeEnv(o: { stored?: (name: string, params: unknown[]) => Obj[]; fail?: { cursor: string; times: number }; stage?: Env["stage"] } = {}): Env & Tape {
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
    openAsk: async () => false,
    async read(name, params) {
      return o.stored?.(name, params) ?? [];
    },
    stage: o.stage ?? (async () => undefined),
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

// A channel walk also restates who the owner is (table `owner`) and that it is a bot's DM
// (`bot_dm`), beside the messages most tests are about.
const read = (items: Item[]) => items.filter((i) => i.table !== "owner" && i.table !== "bot_dm");
const rowsOf = (items: Item[], table: string) => items.filter((i) => i.table === table).map((i) => i.row ?? {});
const news = (items: Item[]) => items.filter((i) => Date.parse(i.at) >= LIVE_SINCE.getTime());
const keyOf = (r: Obj, cols: string[]) => cols.map((c) => String(r[c])).join("/");

// What the gap sync of the tape leaves, as the hand-written `expected-slack.ts` says: the rows, the events (an edit its own revision),
// and what each event says of its message.
test("a gap sync of the tape leaves the expected rows and events", async () => {
  const env = homeEnv(tapeEnv());
  const all: Item[] = [];
  for (const s of ["T1", "D1", "C1"]) all.push(...(await walk(env, s)).items);

  // A message read twice (history, then its thread) is one row and one event.
  const rows = (table: string) => [...new Map(rowsOf(all, table).map((r) => [keyOf(r, decl.tables.find((t) => t.name === table)?.key ?? []), r])).values()];
  const events = new Map<string, SourceEvent>();
  for (const i of news(all)) for (const e of i.events ?? []) events.set(`${e.id}${e.revision ? `:${e.revision}` : ""}`, e);
  expect([...events.values()].every((e) => e.connection === "slack")).toBe(true);
  await checkExpected(
    {
      connection: "slack",
      impl: { decl },
      rows: async (table) => rows(table),
      // The relations a user may query, as written out by hand below (the warehouse itself is checked against them in its own test).
      relations: async () => Object.fromEntries(Object.keys(RELATIONS).map((rel) => [rel, { kind: "table", cols: [] }])),
      events: async () => [...events].map(([source_id, e]) => ({ source_id, kind: e.kind })),
    },
    slack,
  );

  // What each event says of its message: who wrote it, whether the owner did, where, and the thread it belongs to (a message with
  // none is its own thread's root). The `slack` connection's events name the conversation as their resource.
  const said = (id: string) => {
    const e = events.get(id);
    return [e?.kind, e?.ns, e?.resource, e?.author, e?.bot, e?.from_owner, e?.text, e?.thread];
  };
  expect(said("D1:1701000100.000100:1701000120.000000")).toEqual(["message", "T1", "D1", "U2", false, false, "first words", undefined]);
  expect(said("D1:1701000200.000100")).toEqual(["message", "T1", "D1", "UOWNER", false, true, "my answer", undefined]);
  expect(said("D1:1701000300.000100")).toEqual(["message", "T1", "D1", "U2", false, false, "hello owner", undefined]);
  expect(said("D1:1701000350.000100")).toEqual(["message", "T1", "D1", "UOWNER", false, true, "thread answer", "1701000300.000100"]);
  expect(said("C1:1701000400.000100")).toEqual(["message", "T1", "C1", "U3", false, false, "<@UOWNER> can you look at this?", "1701000400.000100"]);
  expect(said("C1:1701000060.000100")).toEqual(["message", "T1", "C1", "U2", false, false, "plain chatter", "1701000060.000100"]);
});

test("live copy and gap copy of one message are one event", async () => {
  forgetAll();
  const env = homeEnv(tapeEnv());
  const gap = (await walk(env, "D1")).items.flatMap((i) => i.events ?? []).filter((e) => e.id === "D1:1701000300.000100");
  const live = await webhook(pushOf(), { type: "events_api", payload: envelope("events_api_dm") });
  if (!("items" in live)) throw new Error("the live copy was refused");
  const liveEvents = live.items.flatMap((i) => i.events ?? []);
  expect(liveEvents).toHaveLength(1);
  expect(gap.length).toBeGreaterThan(0);
  // Only the permalink differs (the poll knows the workspace's address); identity and routing facts are the same.
  for (const e of gap) expect<unknown>({ ...e, url: undefined }).toEqual({ ...liveEvents[0], url: undefined });
});

test("a block-only user message is stored with its block text and raises an event", async () => {
  const message = {
    type: "message",
    user: "U2",
    ts: "1701000900.000100",
    text: "",
    subtype: null,
    blocks: [{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "please check " }, { type: "user", user_id: "UOWNER" }, { type: "text", text: " for blockers" }] }] }],
  };
  const base = homeEnv(tapeEnv());
  const env: Env & Tape = {
    ...base,
    async api(method, params = {}) {
      if (method === "conversations.history") return { ok: true, messages: [message], response_metadata: { next_cursor: "" } };
      if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_channel: true, num_members: 2 } };
      return base.api(method, params);
    },
  };
  const r = await fetchScope(env, "C9", { since: ISO(NOW - 3_600_000) }, { type: ["public"] });
  if (!("page" in r)) throw new Error("no page");
  expect(read(r.page.items)).toHaveLength(1);
  expect(r.page.items[0]?.row).toMatchObject({ text: "please check <@UOWNER> for blockers", text_truncated: false, subtype: null, bot_id: null });
  expect(r.page.items[0]?.events?.[0]).toMatchObject({ text: "please check <@UOWNER> for blockers", addressing: { mentions_owner: true, mentions_others: false } });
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
  expect(asked.filter((a) => !a.startsWith("bots") && !a.startsWith("thread_known"))).toEqual(["user_name:T1,UOTHER", "channel_name:T1,C7", "message_text:T1,C7,1701000900.000100", "owner_in_thread:T1,C7,1701000900.000100,UOWNER,1701000900.000200", "owner_recent:T1,C7,UOWNER,1701000900.000200"]);
  // Who it is addressed to: a channel reply that names nobody, in a thread the owner never wrote in; whose message it answers
  // Slack did not say (no parent_user_id), so that fact is unknown, not false.
  expect(e?.addressing).toEqual({ conversation: "channel", conversation_size: null, mentions_owner: false, mentions_others: false, group_mention: false, reply_to_owner: null, owner_in_thread: false, owner_active_recent: false, external: null });
  // A thread's own first message has no root to read, and a name the directory does not hold yet is left out.
  asked.length = 0;
  const top = { ...reply, event: { ...reply.event, thread_ts: reply.event.ts } };
  const bare = await webhook(pushOf({ read: async (name) => (asked.push(name), []) }), { type: "events_api", payload: top });
  if (!("items" in bare)) throw new Error("refused");
  expect(bare.items.flatMap((i) => i.events ?? [])[0]).not.toHaveProperty("author_name");
  expect(asked.filter((a) => a !== "bots" && a !== "thread_known")).toEqual(["user_name", "channel_name", "owner_recent"]);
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

function pushOf(o: { owner?: Paired; read?: Push["read"]; saved?: [string, string][]; held?: { key: string; code: string; user: string; channel: string }[]; home?: string | undefined; account?: string | undefined; signedIn?: string | undefined; ask?: ReturnType<Push["ask"]>; openAsk?: Push["openAsk"] } = {}): Push {
  return {
    account: async () => ("account" in o ? o.account : "default"),
    home: async () => ("home" in o ? o.home : "T1"),
    signedIn: async () => ("signedIn" in o ? o.signedIn : "UOWNER"),
    owner: async () => o.owner ?? { user: "UOWNER", channel: "D0" },
    ask: () => o.ask ?? (async (_reader, method) => Promise.reject(new SlackError(method, "channel_not_found"))),
    read: o.read ?? (async () => []),
    openAsk: async (...a) => o.openAsk?.(...a) ?? false,
    appOf: async (agent) => (o.owner?.apps ?? []).find((a) => a.agent === agent),
    hold: async (p) => void o.held?.push(p),
    saveResponse: async (t, u) => void o.saved?.push([t, u]),
    now: () => NOW,
  };
}

test("a pairing code DM'd to the bot is held for its sender and never logged or forwarded", async () => {
  forgetAll();
  const held: { key: string; code: string; user: string; channel: string }[] = [];
  const code = "A".repeat(11) + "b-_" + "9".repeat(8);
  const dm = { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "D7", channel_type: "im", user: "UNEW", text: ` ${code} `, ts: "1701000400.000100" } } };
  // The DM is with the instance's bot: only the bot can see it.
  const ask: ReturnType<Push["ask"]> = async (reader, method) => (reader === "bot" ? { ok: true, channel: { id: "D7", is_im: true, user: "UNEW" } } : Promise.reject(new SlackError(method, "channel_not_found")));
  const owner: Paired = { user: "UOWNER", channel: "D0", bot: "UBOT" };
  const paired = await webhook(pushOf({ held, ask, owner }), dm);
  // The held code redeems when this event commits (the kernel has taken the account); the event itself carries no code.
  expect(paired).toMatchObject({ account: "default", scope: "D7", items: [{ events: [{ kind: "slack.pair", id: "pair:D7:1701000400.000100", author: "UNEW", data: { key: "D7:1701000400.000100" } }] }] });
  expect(JSON.stringify(paired)).not.toContain(code);
  expect(held).toEqual([{ key: "D7:1701000400.000100", code, user: "UNEW", channel: "D7" }]);
  // In a channel the same text is an ordinary message, and nothing pairs.
  const inChannel = { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "C7", channel_type: "channel", user: "UNEW", text: code, ts: "1701000400.000200" } } };
  const r = await webhook(pushOf({ held, ask, owner }), inChannel);
  expect("items" in r && r.items.length).toBe(1);
  expect(held).toHaveLength(1);
  // So is an ordinary 22-character message in a DM known to be between two people; one nobody can say who is in is guarded.
  const people: ReturnType<Push["ask"]> = async (_r, _m, p) => ({ ok: true, channel: { id: p.channel, is_im: true, user: "UDANA" } });
  const person = await webhook(pushOf({ held, owner, ask: people }), { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "D8", channel_type: "im", user: "UNEW", text: code, ts: "1701000400.000300" } } });
  expect(person).toMatchObject({ scope: "D8", items: [{ table: "message", row: { text: code } }] });
  expect(held).toHaveLength(1);
  // A pairing code sent in a formatted block is still a credential, held for the pairing rather than stored or forwarded.
  const fenced = { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel: "D7", channel_type: "im", user: "UNEW", ts: "1701000400.000150", text: "", blocks: [{ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: code }] }] }] } } };
  const fencedPaired = await webhook(pushOf({ held, ask, owner }), fenced);
  expect(fencedPaired).toMatchObject({ account: "default", scope: "D7", items: [{ events: [{ kind: "slack.pair", id: "pair:D7:1701000400.000150", author: "UNEW", data: { key: "D7:1701000400.000150" } }] }] });
  expect(JSON.stringify(fencedPaired)).not.toContain(code);
  expect(held).toHaveLength(2);
  expect(held[1]).toEqual({ key: "D7:1701000400.000150", code, user: "UNEW", channel: "D7" });
});

test("http and socket envelopes map identically", async () => {
  forgetAll();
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

test("a signed HTTP file message defers to the bound history poll instead of recording a permanent omission", async () => {
  const ts = "1701000750.000100";
  const payload = {
    team_id: "T1",
    event: {
      type: "message",
      subtype: "file_share",
      channel: "C1",
      channel_type: "channel",
      user: "U1",
      ts,
      text: "",
      files: [{ id: "F1", name: "shot.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T1-F1/shot.png" }],
    },
  };
  const from = new Date(Number(ts.split(".")[0]) * 1000).toISOString();
  expect(await webhook(pushOf(), { type: "events_api", payload })).toEqual({ account: "default", scope: "C1", items: [], defer: { scopes: ["C1"], from } });
  // A message delivered by Socket Mode has its staged media, so it is mapped normally.
  const mapped = await webhook(pushOf(), { type: "events_api", payload: { ...payload, media: { staged: [{ key: fileKey("C1", ts, "F1"), name: "shot.png" }], omitted: [] } } });
  expect(mapped).toMatchObject({ account: "default", scope: "C1", items: [{ events: [{ id: `C1:${ts}`, data: { files: [{ key: fileKey("C1", ts, "F1"), name: "shot.png" }] } }] }] });
});

test("a button becomes slack.action, and the response_url stays out of the log", async () => {
  const saved: [string, string][] = [];
  const btn = await webhook(pushOf({ saved }), socketEnvelope("button"));
  if (!("items" in btn)) throw new Error("refused");
  expect(btn.items[0]?.events).toEqual([
    {
      connection: "slack", ns: "T1", resource: "D0", id: "action:789.012.def", kind: "slack.action", author: "UOWNER", from_owner: true,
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
  expect(edit.items[0]?.events?.map((e) => [e.id, e.revision])).toEqual([["C1:1701000400.000100", "1701000500.000000"]]);
  // A deletion is a tombstone of the row and the message's last revision for whoever made something of it.
  expect(del.items[0]).toMatchObject({ at: ISO(NOW), table: "message", tombstone: true, row: { deleted: true, text: null }, requiredBy: ["intake"], events: [{ deleted: true, object: "C1:1701000400.000100" }] });
  const code = { ...envelope("events_api_dm"), event: { type: "message", channel: "D1", channel_type: "im", user: "UOWNER", ts: "1701000800.000100", text: "A".repeat(22) } };
  // The code is held for the pairing, never stored as a message or forwarded as text.
  forgetAll();
  const ask: ReturnType<Push["ask"]> = async (reader, method) => (reader === "bot" ? { ok: true, channel: { id: "D1", is_im: true, user: "UOWNER" } } : Promise.reject(new SlackError(method, "channel_not_found")));
  const held = await webhook(pushOf({ ask, owner: { user: "UOWNER", channel: "D0", bot: "UBOT" } }), { type: "events_api", payload: code });
  expect(held).toMatchObject({ account: "default", items: [{ events: [{ kind: "slack.pair" }] }] });
  expect(JSON.stringify(held)).not.toContain("A".repeat(22));
  const pin = await webhook(pushOf(), socketEnvelope("events_api_pin"));
  // A pin is an event in the pins scope, whose held pins follow it.
  expect(pin).toMatchObject({ scope: "reactions:T1", state: { set: { "pin:C1:1701000400.000100": true } }, items: [{ requiredBy: ["intake"], events: [{ ns: "T1", id: "C1:1701000400.000100:reaction_added:1701000600.000200", kind: "reaction_added", author: "UOWNER", data: { target: { channel: "C1", ts: "1701000400.000100" } } }] }] });
});

test("a workspace without the bot gets the rule every workspace gets: what Intake needs is tagged, the rest only with bulk ingest on", async () => {
  forgetAll();
  const items = (await walk(tapeEnv(), "C1")).items.concat((await walk(tapeEnv(), "D1")).items);
  const events = items.flatMap((i) => i.events ?? []);
  expect(events.map((e) => `${e.id}${e.revision ? `/${e.revision}` : ""}`).sort()).toEqual(["C1:1701000060.000100", "C1:1701000400.000100", "D1:1701000100.000100/1701000120.000000", "D1:1701000200.000100", "D1:1701000300.000100", "D1:1701000350.000100"]);
  // The same ids and resources as the bot's workspace: nothing is named by team but the event's namespace.
  expect(events.every((e) => e.ns === "T1" && e.resource === e.id.split(":")[0] && e.to_agent === undefined && e.data?.team === undefined)).toBe(true);
  // The signed-in user is the owner where no bot is paired with.
  expect(events.find((e) => e.id === "D1:1701000200.000100")).toMatchObject({ from_owner: true });
  // A DM is for Intake whoever wrote it; a bot's post in a channel is chatter, kept only with bulk ingest on (`[]`).
  expect((await walk(tapeEnv(), "D1")).items.filter((i) => i.table === "message").every((i) => i.requiredBy?.join() === "intake")).toBe(true);
  const chatter = await fetchScope(tapeEnv({ stored: () => [] }), "C1", from("C1"), { type: ["public"] });
  if (!("page" in chatter)) throw new Error("no page");
  const bot = chatter.page.items.find((i) => i.row?.bot_id === "B9");
  expect(bot).toMatchObject({ requiredBy: [] });
  expect(chatter.page.items.find((i) => i.events?.[0]?.id === "C1:1701000400.000100")).toMatchObject({ requiredBy: ["intake"] });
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
  // A deleted thread parent the live feed missed is still listed, as a tombstone: the ordinary poll retires it the same way.
  const tape = tapeEnv();
  const parent = { type: "message", subtype: "tombstone", text: "This message was deleted.", user: "USLACKBOT", ts: "1701000300.000100", thread_ts: "1701000300.000100" };
  const polled = await walk({ ...tape, api: async (method, params) => (method === "conversations.history" ? { ok: true, messages: [parent] } : tape.api(method, params)) }, "D1");
  expect(polled.items.filter((i) => i.events || i.tombstone)).toMatchObject([{ at: ISO(NOW), tombstone: true, row: { ts: parent.ts, deleted: true, text: null }, requiredBy: ["intake"], events: [{ id: `D1:${parent.ts}:deleted`, deleted: true }] }]);
  // A tombstone is the message's last revision for Intake, and tagged as the row it retires.
  expect(last.page.items.find((i) => i.tombstone)).toMatchObject({ requiredBy: ["intake"], events: [{ ns: "T1", id: "D1:1701000299.000100:deleted", deleted: true }] });
  // The weekly pass announces nothing else: what a poll missed is the ordinary walk's.
  expect(first.page.items.concat(last.page.items).filter((i) => !i.tombstone)).toEqual([]);
});

test("scopes: every conversation is Intake's, with the pins and the people; every scope is purged with its account", async () => {
  const list = await scopes(tapeEnv());
  expect(list.map((s) => s.scope)).toEqual(["T1", "reactions:T1", "D1", "week:D1", "C1", "week:C1"]);
  expect(list.every((s) => s.requiredBy?.join() === "intake" && s.retire === "purge")).toBe(true);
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

// The relations a user's queries and the board's views read, written by hand: every column, its type, tables and views alike.
const RELATIONS: Record<string, string> = {
  bot_dm: "team_id text, channel_id text, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint",
  chat_messages: "conversation text, id text, thread text, name text, kind text, sent_at timestamp with time zone, from_owner boolean, sender text, text text, url text, to_owner boolean, owner_reacted boolean, ignore boolean",
  changes: "seq bigint, entity text, entity_id text, team_id text, channel_id text, field text, old_value text, new_value text, url text, observed_at timestamp with time zone, baseline boolean",
  channel: "team_id text, channel_id text, name text, channel_type text, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint",
  message:
    "team_id text, channel_id text, ts text, channel_type text, user_id text, bot_id text, subtype text, text text, text_truncated boolean, thread_ts text, source_ts timestamp with time zone, edited_at timestamp with time zone, deleted boolean, permalink text, tsv tsvector, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint",
  messages:
    "team_id text, channel_id text, channel_name text, channel_type text, ts text, thread_ts text, user_id text, bot_id text, subtype text, text text, text_truncated boolean, deleted boolean, edited_at timestamp with time zone, source_ts timestamp with time zone, permalink text, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint, tsv tsvector",
  threads: "team_id text, channel_id text, channel_name text, channel_type text, thread_ts text, first_ts text, last_ts text, reply_count bigint, participants ARRAY, last_text text, last_at timestamp with time zone, baseline boolean, ingested_at timestamp with time zone, seq bigint, permalink text",
  owner: "team_id text, user_id text, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint",
  users: "team_id text, user_id text, handle text, display_name text, email text, is_bot boolean, tz text, tz_offset integer, title text, deleted boolean, baseline boolean, first_seen_at timestamp with time zone, ingested_at timestamp with time zone, seq bigint",
};

test("the warehouse relations keep every column a query reads", () =>
  committed(async (s) => {
    const have = await s.q(
      `select c.table_name as rel, c.column_name as col, c.data_type as type from information_schema.columns c where c.table_schema = 'src_slack' and c.column_name <> 'workspace_id' and c.table_name not in ('scope', 'change')`,
    );
    const view = (r: Obj) => `${r.rel}.${r.col}:${r.type}`;
    const want = Object.entries(RELATIONS).flatMap(([rel, cols]) => cols.split(", ").map((c) => `${rel}.${c.slice(0, c.indexOf(" "))}:${c.slice(c.indexOf(" ") + 1)}`));
    expect(have.map(view).sort()).toEqual(want.sort());
  }));

// One DM of three messages over two pages, small enough to read at a glance: the live cursor is reset to replay it from the start.
const SMALL = ["1701000100.000100", "1701000200.000100", "1701000300.000100"];
function smallDm(o: { failPage2?: boolean } = {}): Env & Tape {
  let failed = !o.failPage2;
  const env = homeEnv(tapeEnv());
  const message = (ts: string) => ({ type: "message", user: "U2", text: `note ${ts}`, ts });
  return {
    ...env,
    async api(method, params = {}) {
      if (method !== "conversations.history") return env.api(method, params);
      if (params.cursor === "D1p2") {
        if (!failed) {
          failed = true;
          throw new SlackError(method, "invalid_cursor");
        }
        return { ok: true, messages: [message(SMALL[0] ?? "")] };
      }
      return { ok: true, has_more: true, response_metadata: { next_cursor: "D1p2" }, messages: [message(SMALL[2] ?? ""), message(SMALL[1] ?? "")] };
    },
  };
}
const rewind = (s: Awaited<ReturnType<typeof setup>>) => s.q("update core.source_scopes set live = $1 where scope = 'D1'", [JSON.stringify({ kind: "time", high: ISO(num(isObj(GAP.cursors) ? GAP.cursors.D1 : 0) * 1000) })]);

test("second replay changes nothing", () =>
  committed(async (s) => {
    const env = smallDm();
    await s.pass(env);
    const rows = await s.rows();
    const events = await s.events();
    expect(rows.map((r) => r.ts)).toEqual(SMALL);
    expect(events).toHaveLength(3);
    expect(new Set(events.map((e) => e.source_id)).size).toBe(3);
    // The live cursor moved on; replaying the same pages from the very start commits the same rows and no new event.
    await rewind(s);
    await s.pass(env);
    expect(await s.rows()).toEqual(rows);
    expect(await s.events()).toEqual(events);
  }));

test("dead cursor injected at page 2 repairs", () =>
  committed(async (s) => {
    const env = smallDm({ failPage2: true });
    // Page 1 commits, page 2 answers invalid_cursor: the module says so and the host repairs from the committed time.
    expect(await s.pass(env)).toEqual(["page", "cursorInvalid"]);
    // The repair restarts the listing from the committed high less the overlap: the pages are read again, whole.
    await rewind(s);
    await s.pass(env);
    expect((await s.rows()).map((r) => r.ts)).toEqual(SMALL);
    const events = await s.events();
    expect(new Set(events.map((e) => e.source_id)).size).toBe(events.length);
  }));

test("a served conversation that becomes unreadable records one gap, never one per pass, and a readable pass covers the skip", () =>
  committed(async (s) => {
    // A scope served before, with its cursor well behind now, so the skipped window is longer than a read's overlap.
    const seen = ISO(NOW - 80 * 60_000);
    await s.q("update core.source_scopes set live = $1, module_state = $2 where scope = 'D1'", [JSON.stringify({ kind: "time", high: seen }), JSON.stringify({ type: ["im"], polled: [String(NOW - 60_000)] })]);
    const env = homeEnv(tapeEnv());
    const failing: Env = { ...env, api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")) };
    const gaps = async () => (await s.q("select count(*)::int as n from core.dispositions where outcome = 'window_expired' and resolved_at is null"))[0];
    expect(await s.pass(failing)).toEqual(["page"]);
    expect(await gaps()).toEqual({ n: 1 });
    // The unreadable window never moves the live cursor.
    expect((await s.q("select live from core.source_scopes where scope = 'D1'"))[0]?.live).toEqual({ kind: "time", high: seen });
    expect(await s.pass(failing)).toEqual(["page"]);
    expect(await gaps()).toEqual({ n: 1 });
    // Readable again: a message three hours old still reaches the warehouse, so the read began from the kept cursor rather
    // than from a cursor moved to now (whose two-hour overlap would start after it).
    const ts = `${(NOW - 3 * 3_600_000) / 1000}.000100`;
    const at = Number(ts.split(".")[0]) * 1000;
    const readable: Env = {
      ...env,
      api: async (m, p = {}) =>
        m === "conversations.history"
          ? { ok: true, messages: Math.round(Number(p.oldest ?? 0) * 1000) <= at ? [{ type: "message", user: "U2", text: "while unreadable", ts }] : [], response_metadata: { next_cursor: "" } }
          : env.api(m, p),
    };
    expect(await s.pass(readable)).toEqual(["page"]);
    expect((await s.rows()).map((r) => r.ts)).toContain(ts);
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
      if (method === "conversations.members") return { ok: true, members: ["UOWNER", "UOTHER"] };
      return method === "conversations.info" ? { ok: true, channel: type === "mpim" ? { id: "G9", is_mpim: true } : { id: "G9", is_private: true, is_group: true } } : GROUP_DM;
    },
  };
};

test("a group DM stays a group DM: its type comes from the conversation, once, and rides the scope state", async () => {
  const env = groupEnv("mpim");
  const r = await walk(env, "G9");
  expect(rowsOf(r.items, "message")[0]).toMatchObject({ channel_id: "G9", channel_type: "mpim" });
  expect(r.items.flatMap((i) => i.events ?? []).map((e) => e.id)).toEqual(["G9:1701000500.000100"]);
  // The type is kept in the scope's state, so the next walk does not ask Slack again.
  const again = await fetchScope(env, "G9", from("G9"), { type: ["mpim"] });
  if (!("page" in again)) throw new Error("no page");
  expect(again.page.state?.del).not.toContain("type");
  expect(env.calls.filter((c) => c.startsWith("conversations.info"))).toHaveLength(1);
  // A private channel with the same kind of id is not a DM.
  expect(rowsOf((await walk(groupEnv("private"), "G9")).items, "message")[0]).toMatchObject({ channel_type: "private" });
});

test("an MPIM mention reaches its agent with no bot entry, so the owner's account answers", async () => {
  forgetAll();
  const app = { agent: "ada", app_id: "A2APP", bot_user: "UADABOT" };
  const owner: Paired = { user: "UOWNER", channel: "D0", bot: "UBOT", apps: [app] };
  // The bot can describe its own DM; a group DM it is not in is not readable by it, as in Slack.
  const ask: ReturnType<Push["ask"]> = async (reader, method, p) =>
    reader === "bot" && p.channel === "D5"
      ? { ok: true, channel: { id: "D5", is_im: true, user: "UBOT" } }
      : method === "conversations.members" && p.channel === "G6" ? { ok: true, members: ["UOWNER", "UADABOT"] } : Promise.reject(new SlackError(method, "channel_not_found"));
  const live = async (channel: string, channel_type: string, text: string) => {
    const r = await webhook(pushOf({ owner, ask }), { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel, channel_type, user: "UOTHER", text, ts: "1701000900.000100" } } });
    if (!("items" in r)) throw new Error("refused");
    return r.items[0]?.events?.[0];
  };
  // A bot cannot be in a group DM: the agent is still named, without its bot's entry.
  expect(await live("G9", "mpim", "<@UADABOT> can you look?")).toMatchObject({ to_agent: "ada", entry: "" });
  // An app that is in the group DM keeps its own entry.
  expect(await live("G6", "mpim", "<@UADABOT> can you look?")).toMatchObject({ to_agent: "ada", entry: "slack:app:A2APP" });
  const own = await webhook(pushOf({ owner, ask }), { type: APP_EVENTS, payload: appFrame({ type: "message", channel: "G6", channel_type: "mpim", user: "UOTHER", text: "<@UADABOT> can you look?", ts: "1701000900.000200" }) });
  expect("items" in own && own.items[0]?.events?.[0]).toMatchObject({ to_agent: "ada", entry: "slack:app:A2APP" });
  // The same message in a channel or a DM keeps the bot's entry.
  expect(await live("C1", "channel", "<@UBOT> can you look?")).toMatchObject({ to_agent: "*", entry: "slack:bot" });
  expect(await live("D5", "im", "hello bot")).toMatchObject({ to_agent: "*", entry: "slack:bot" });
});

test("the paired owner's DM to the bot carries the bot entry, plain or naming the bot; a DM to anyone else has no target", async () => {
  forgetAll();
  const owner: Paired = { user: "UOWNER", channel: "D0", bot: "UBOT" };
  // Slack names the other side of each one-to-one DM: the bot in D0, another person in D8.
  const ask: ReturnType<Push["ask"]> = async (_reader, method, p) => {
    if (method === "conversations.info" && p.channel === "D0") return { ok: true, channel: { id: "D0", is_im: true, user: "UBOT" } };
    if (method === "conversations.info" && p.channel === "D8") return { ok: true, channel: { id: "D8", is_im: true, user: "UDANA" } };
    return Promise.reject(new SlackError(method, "channel_not_found"));
  };
  const live = async (channel: string, text: string) => {
    const r = await webhook(pushOf({ owner, ask }), { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel, channel_type: "im", user: "UOWNER", text, ts: "1701000900.000100" } } });
    if (!("items" in r)) throw new Error("refused");
    return r.items[0]?.events?.[0];
  };
  expect(await live("D0", "Are you live right now?")).toMatchObject({ from_owner: true, to_agent: "*", entry: "slack:bot" });
  expect(await live("D0", "<@UBOT> Are you live right now?")).toMatchObject({ from_owner: true, to_agent: "*", entry: "slack:bot" });
  const person = await live("D8", "quick question");
  expect(person).toMatchObject({ from_owner: true });
  expect(person?.to_agent).toBeUndefined();
  expect(person?.entry).toBeUndefined();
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
  for (const c of env.calls.filter((c) => c.startsWith("conversations.history") || c.startsWith("conversations.replies"))) expect(c).toContain(`"latest":"${latest}"`);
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

test("a conversation no reader of ours has ever served is skipped, one served before is a lost stretch, and a missing permission fails loudly", async () => {
  const failing = (code: string): Env => ({ ...homeEnv(tapeEnv()), api: async (m) => Promise.reject(new SlackError(m, code)) });
  for (const code of ["channel_not_found", "not_in_channel", "is_archived"]) {
    expect(await fetchScope(failing(code), "D1", from("D1"), {})).toEqual({ page: { items: [], done: true, unread: true } });
    const lost = await fetchScope(failing(code), "D1", from("D1"), { polled: [String(NOW - 1000)] });
    expect(lost).toMatchObject({ page: { items: [], done: true, lost: [{ from: from("D1").since, why: expect.stringContaining("can read the conversation") }] } });
  }
  // A recovery walk of a scope never served finishes plainly, with no next cursor.
  expect(await fetchScope(failing("channel_not_found"), "D1", { ...from("D1"), until: ISO(NOW) }, {})).toEqual({ page: { items: [], done: true, unread: true } });
  // A resumed page of one never served is likewise skipped, with no gap.
  expect(await fetchScope(failing("channel_not_found"), "D1", { ...from("D1"), until: ISO(NOW), page: "p2" }, {})).toEqual({ page: { items: [], done: true, unread: true } });
  // A walk's own saved progress is evidence it was served, too.
  const byWalk = await fetchScope(failing("channel_not_found"), "D1", from("D1"), { "live.newest": ["1700000000.000100"] });
  if (!("page" in byWalk)) throw new Error("no page");
  expect(byWalk.page.lost).toHaveLength(1);
  // A weekly scope never sets `polled` and clears its walk keys when a pass completes; its learned type is durable evidence.
  const weekly = await fetchScope(failing("channel_not_found"), "week:D1", from("week:D1"), { type: ["channel"] });
  if (!("page" in weekly)) throw new Error("no page");
  expect(weekly.page.lost).toHaveLength(1);
  // A message stored by a live push is evidence the conversation was served, even before its first poll.
  const byStored = await fetchScope({ ...failing("channel_not_found"), read: async (name) => (name === "stored_message" ? [{ served: 1 }] : []) }, "D1", from("D1"), {});
  if (!("page" in byStored)) throw new Error("no page");
  expect(byStored.page.lost).toHaveLength(1);
  for (const code of ["missing_scope", "access_denied"]) await expect(fetchScope(failing(code), "D1", from("D1"), {})).rejects.toThrow(code);
  // A page that is not a whole one is an error, not a shorter history.
  const page = (r: Obj): Env => ({ ...tapeEnv(), api: async () => r });
  for (const bad of [{ ok: true }, { ok: true, messages: [], has_more: true }, { ok: true, messages: [], is_limited: true }]) await expect(fetchScope(page(bad), "C7", from("C7"), { type: ["public"] })).rejects.toThrow();
});

test("a served conversation no reader can see is one open accessibility gap, and a readable pass clears it", async () => {
  const env = homeEnv(tapeEnv());
  const failing: Env = { ...env, api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")) };
  const served = { type: ["im"], polled: [String(NOW - 60_000)] };
  const first = await fetchScope(failing, "D1", from("D1"), served);
  if (!("page" in first)) throw new Error("no page");
  // The first reach records the range, keeps the cursor and coverage where they were, and marks the gap.
  expect(first.page).toMatchObject({ items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW) }], state: { set: { inaccessible: [ISO(NOW)] } } });
  expect(first.page.next).toBeUndefined();
  // The next reach records nothing new: the gap is already open.
  const carried = { ...served, ...(first.page.state?.set ?? {}) };
  expect(await fetchScope(failing, "D1", from("D1"), carried)).toEqual({ page: { items: [], done: true, unread: true } });
  // A readable pass reads the conversation again and ends the gap, so a later loss records a new range.
  let state: Record<string, unknown> = carried;
  let page: string | undefined;
  let items = 0;
  for (;;) {
    const readable = await fetchScope(env, "D1", from("D1", page), state);
    if (!("page" in readable)) throw new Error("no page");
    items += readable.page.items.length;
    state = { ...Object.fromEntries(Object.entries(state).filter(([k]) => !(readable.page.state?.del ?? []).includes(k))), ...readable.page.state?.set };
    if (readable.page.done) {
      expect(readable.page.state?.del).toContain("inaccessible");
      break;
    }
    page = readable.page.next?.page;
  }
  expect(items).toBeGreaterThan(0);
});

test("a served scope's unreadable history walk ends unread and records its walked range, even with the gap marked", async () => {
  const failing: Env = { ...homeEnv(tapeEnv()), api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")) };
  const served = { type: ["im"] };
  const range = { ...from("D1"), until: ISO(NOW) };
  const why = "no sign-in, bot or agent app of this instance can read the conversation";
  // A served recovery walk with no gap marked yet ends unread and records its walked range once, bounded by `until`.
  const walked = await fetchScope(failing, "D1", range, served);
  if (!("page" in walked)) throw new Error("no page");
  expect(walked.page).toMatchObject({ items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW), why }], state: { set: { inaccessible: [ISO(NOW)] } } });
  expect(walked.page.next).toBeUndefined();
  // Once the gap is marked, a live walk records nothing new, while a history walk still records its own walked range
  // without moving the gap's timestamp.
  const marked = { ...served, inaccessible: [ISO(1000)] };
  expect(await fetchScope(failing, "D1", from("D1"), marked)).toEqual({ page: { items: [], done: true, unread: true } });
  expect(await fetchScope(failing, "D1", range, marked)).toEqual({ page: { items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW), why }] } });
  // A resumed history page (a saved pagination cursor) with every permanent reader failing ends unread too.
  const resumed = await fetchScope(failing, "D1", { ...range, page: "p2" }, served);
  if (!("page" in resumed)) throw new Error("no page");
  expect(resumed.page).toMatchObject({ items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW) }], state: { set: { inaccessible: [ISO(NOW)] } } });
  expect(await fetchScope(failing, "D1", { ...range, page: "p2" }, marked)).toEqual({ page: { items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW), why }] } });
  // A weekly scope's recovery walk ends unread while its accessibility gap is open, recording its walked range.
  expect(await fetchScope(failing, "week:D1", { ...from("week:D1"), until: ISO(NOW) }, { type: ["channel"], inaccessible: [ISO(NOW)] })).toEqual({
    page: { items: [], done: true, unread: true, lost: [{ from: from("week:D1").since, to: ISO(NOW), why }] },
  });
});

test("the live walk of a served conversation records one gap, and a resumed live page does the same", async () => {
  const failing: Env = { ...homeEnv(tapeEnv()), api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")) };
  const served = { type: ["im"] };
  // The live walk records the gap once with its exact bounds; the next reach reads plainly unread.
  const live = await fetchScope(failing, "D1", from("D1"), served);
  if (!("page" in live)) throw new Error("no page");
  expect(live.page).toMatchObject({ items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW), why: expect.stringContaining("can read the conversation") }], state: { set: { inaccessible: [ISO(NOW)] } } });
  expect(await fetchScope(failing, "D1", from("D1"), { ...served, ...(live.page.state?.set ?? {}) })).toEqual({ page: { items: [], done: true, unread: true } });
  // A resumed live page records its held range once as well.
  const resumedLive = await fetchScope(failing, "D1", { ...from("D1"), page: "p2" }, served);
  if (!("page" in resumedLive)) throw new Error("no page");
  expect(resumedLive.page).toMatchObject({ items: [], done: true, unread: true, lost: [{ from: from("D1").since, to: ISO(NOW) }], state: { set: { inaccessible: [ISO(NOW)] } } });
  // A weekly live sweep with the gap already open records nothing new.
  expect(await fetchScope(failing, "week:D1", from("week:D1"), { type: ["channel"], inaccessible: [ISO(NOW)] })).toEqual({ page: { items: [], done: true, unread: true } });
});

test("a push to an agent's app is durable evidence its event-only conversation was served", async () => {
  forgetAll();
  const owner: Paired = { user: "UOWNER", channel: "D0", apps: [ADA] };
  const pushed = await webhook(pushOf({ owner }), { type: APP_EVENTS, payload: appFrame({ type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" }) });
  if (!("items" in pushed)) throw new Error("not a delivery");
  expect(pushed).toMatchObject({ scope: "D5", state: { set: { served: true } } });
  const unreadable = await fetchScope({ ...homeEnv(tapeEnv()), api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")) }, "D5", from("D5"), pushed.state?.set ?? {});
  if (!("page" in unreadable)) throw new Error("no page");
  expect(unreadable.page).toMatchObject({ items: [], done: true, lost: [{ why: expect.stringContaining("can read the conversation") }] });
});

test("a conversation only the bot is in is read as the bot, and the reader is kept with the scope", async () => {
  const asked: string[] = [];
  const env: Env = {
    ...homeEnv(tapeEnv()),
    owner: async () => ({ user: "UOWNER", bot: "UBOT" }),
    api: async (m) => Promise.reject(new SlackError(m, "channel_not_found")),
    botApi: async (m, p = {}) => (asked.push(`${m} ${p.channel}`), m === "conversations.history" ? { ok: true, messages: [{ type: "message", user: "UDANA", text: "hello bot", ts: "1701000900.000100" }] } : { ok: true, channel: { id: "D5", is_im: true, user: "UDANA" } }),
  };
  forgetAll();
  const r = await fetchScope(env, "D5", from("D5"), { type: ["im"] });
  if (!("page" in r)) throw new Error("no page");
  expect(r.page.state?.set).toMatchObject({ reader: ["bot"] });
  // A DM to the bot is the bot's, whoever reads it; and what is read is stored like any message.
  expect(r.page.items[0]).toMatchObject({ table: "message", requiredBy: ["intake"], events: [{ id: "D5:1701000900.000100", to_agent: "*", entry: "slack:bot" }] });
  expect(asked).toContain("conversations.history D5");
});

test("a conversation of an agent's own app stays out of the warehouse, whichever credential reads it", async () => {
  forgetAll();
  const app = { agent: "ada", app_id: "A2APP", bot_user: "UADABOT" };
  const env: Env = {
    ...homeEnv(tapeEnv()),
    owner: async () => ({ user: "UOWNER", bot: "UBOT", apps: [app] }),
    api: async (m, p = {}) => (m === "conversations.history" ? { ok: true, messages: [{ type: "message", user: "UOWNER", text: "look at the invoice", ts: "1701000900.000100" }] } : { ok: true, channel: { id: p.channel, is_im: true, user: "UADABOT" } }),
  };
  const r = await fetchScope(env, "D5", from("D5"), { type: ["im"] });
  if (!("page" in r)) throw new Error("no page");
  expect(read(r.page.items)).toHaveLength(1);
  expect(r.page.items[0]).not.toHaveProperty("table");
  expect(r.page.items[0]?.events?.[0]).toMatchObject({ to_agent: "ada", entry: "slack:app:A2APP", from_owner: true });
});

// The first reply to a root the warehouse knows the owner is in, however old the root: found by the stored message, not the history.
const OLD_ROOT = "1690000000.000100";
const oldRoot = (o: { cold?: string; replied?: boolean } = {}) => {
  const asked: string[] = [];
  const env = homeEnv(tapeEnv({ stored: (name) => (name === "known_threads" ? [{ thread_ts: OLD_ROOT, last_ts: o.cold ?? OLD_ROOT, replied: o.replied ?? false }] : []) }));
  const api = env.api;
  return {
    asked,
    env: { ...env, async api(method: string, params: Record<string, string> = {}) {
      if (method === "conversations.replies" && params.ts === OLD_ROOT) {
        asked.push(`${params.oldest}`);
        return { ok: true, messages: [{ ts: OLD_ROOT, user: "UOWNER" }, { ts: "1701000250.000100", thread_ts: OLD_ROOT, user: "UX", text: "late reply" }], response_metadata: { next_cursor: "" } };
      }
      return api(method, params);
    } } satisfies Env,
  };
};

test("a first reply to an old root the owner is in is found by the warehouse's known thread, as needed, once its read is due", async () => {
  const { env, asked } = oldRoot();
  // Nothing was read of the older threads yet: this poll reads them (from a week back), and says when.
  const first = await fetchScope(env, "D1", from("D1"), { type: ["im"] });
  if (!("page" in first)) throw new Error("no page");
  expect(asked).toHaveLength(1);
  const reply = first.page.items.find((i) => i.row?.ts === "1701000250.000100");
  expect(reply).toMatchObject({ table: "message", requiredBy: ["intake"] });
  // Later polls the same week leave the older thread alone, and a weekly one reads it again.
  asked.length = 0;
  const cold = tsAt(NOW);
  await fetchScope(env, "D1", from("D1"), { type: ["im"], cold: [String(NOW - 1000)], polled: [cold] });
  expect(asked).toEqual([]);
  await fetchScope(env, "D1", from("D1"), { type: ["im"], cold: [String(NOW - 8 * 86_400_000)] });
  expect(asked).toHaveLength(1);
});

test("a thread with replies that moved in the last week is read on every poll (one with none yet, weekly), and a recovery walk reads only stored threads with old roots", async () => {
  const { env, asked } = oldRoot({ cold: tsAt(NOW - 3600_000), replied: true });
  await fetchScope(env, "D1", from("D1"), { type: ["im"], cold: [String(NOW - 1000)] });
  expect(asked).toHaveLength(1);
  // A stored top-level message with no replies is not a thread: a recovery walk does not probe it.
  const top = oldRoot();
  await fetchScope(top.env, "D1", { ...from("D1"), until: ISO(NOW - 1000) }, { type: ["im"], cold: [String(NOW - 1000)] });
  expect(top.asked).toEqual([]);
  // A stored thread whose root is older than the walk's week window is still read over the walk's own range.
  const old = oldRoot({ replied: true });
  await fetchScope(old.env, "D1", { ...from("D1"), until: ISO(NOW - 1000) }, { type: ["im"], cold: [String(NOW - 1000)] });
  expect(old.asked).toEqual([tsAt(Date.parse(from("D1").since))]);
});

test("a DM recovery walk reads the full eligible set of stored threads with old roots across bounded pages, and still finds a gap reply under a parent within the week", async () => {
  const [since, until] = [NOW - 12 * 60_000, NOW];
  const at = (msAgo: number) => tsAt(NOW - msAgo);
  const parent = { ts: at(3 * 86_400_000), thread_ts: at(3 * 86_400_000), user: "UY", text: "old question", reply_count: 1, latest_reply: at(5 * 60_000), reply_users: ["UOWNER"], reply_users_count: 1 };
  const oldRoot = at(10 * 86_400_000);
  const generated = Array.from({ length: 300 }, (_, i) => ({ ts: at(10 * 86_400_000 + (i + 1) * 60_000), last: at(2 * 60_000 + i * 1_000) }));
  const inWindow = at(2 * 86_400_000);
  const falseOld = at(20 * 86_400_000);
  const falseInWindow = at(4 * 86_400_000);
  const rows = [
    { thread_ts: oldRoot, last_ts: at(60_000), replied: true },
    { thread_ts: inWindow, last_ts: at(90_000), replied: true },
    { thread_ts: falseOld, last_ts: at(30_000), replied: false },
    { thread_ts: falseInWindow, last_ts: at(45_000), replied: false },
    ...generated.map((g) => ({ thread_ts: g.ts, last_ts: g.last, replied: true })),
    ...Array.from({ length: 300 }, (_, i) => ({ thread_ts: at(15 * 86_400_000 + i * 60_000), last_ts: at(10 * 60_000 + i * 1_000), replied: false })),
  ];
  const base = homeEnv(tapeEnv({ stored: (name) => (name === "known_threads" ? rows : []) }));
  const asked: { ts: string; oldest: string | undefined }[] = [];
  const env: Env = {
    ...base,
    async api(method, params = {}) {
      if (method === "conversations.history") return { ok: true, messages: [parent], response_metadata: { next_cursor: "" } };
      if (method === "conversations.replies") {
        asked.push({ ts: String(params.ts), oldest: params.oldest });
        if (params.ts === parent.ts) return { ok: true, messages: [parent, { ts: at(5 * 60_000), thread_ts: parent.ts, user: "UY", text: "can you check <@UOWNER>?" }], response_metadata: { next_cursor: "" } };
        if (params.ts === oldRoot) return { ok: true, messages: [{ ts: oldRoot, thread_ts: oldRoot, user: "UY", text: "old root" }, { ts: at(2 * 60_000), thread_ts: oldRoot, user: "UX", text: "still here" }], response_metadata: { next_cursor: "" } };
        return { ok: true, messages: [{ ts: String(params.ts), thread_ts: String(params.ts), user: "UY", text: "root" }], response_metadata: { next_cursor: "" } };
      }
      return base.api(method, params);
    },
  };
  const state: Record<string, unknown> = {};
  const items: Item[] = [];
  let page: string | undefined;
  let firstDone: boolean | undefined;
  let firstPage: string | undefined;
  let done = false;
  const perCall: number[] = [];
  let seenAsked = 0;
  for (let calls = 1; ; calls++) {
    const r = await fetchScope(env, "D1", { since: ISO(since), until: ISO(until), ...(page ? { page } : {}) }, state);
    if (!("page" in r)) throw new Error("no page");
    perCall.push(asked.length - seenAsked);
    seenAsked = asked.length;
    if (calls === 1) {
      firstDone = r.page.done;
      firstPage = r.page.next?.page;
    }
    items.push(...r.page.items);
    Object.assign(state, r.page.state?.set ?? {});
    for (const k of r.page.state?.del ?? []) delete state[k];
    if (r.page.done) {
      done = true;
      break;
    }
    page = r.page.next?.page;
    if (calls > 10) throw new Error("the recovery walk did not converge");
  }
  expect(done).toBe(true);
  // The page's work bound counts each thread checked, not only items emitted: the first fetch yields the rest.
  expect({ done: firstDone, page: firstPage }).toEqual({ done: false, page: "threads" });
  // Only stored threads with old roots were read, over the walk's own range; no top-level message or in-window root was probed.
  expect(asked.every((a) => a.oldest === tsAt(since))).toBe(true);
  expect(asked.some((a) => a.ts === inWindow)).toBe(false);
  expect(asked.some((a) => a.ts === falseOld || a.ts === falseInWindow)).toBe(false);
  expect(asked.filter((a) => a.ts === parent.ts)).toHaveLength(1);
  expect(asked.some((a) => a.ts === oldRoot)).toBe(true);
  // The whole eligible set is read across bounded pages, most recently active first: no old thread is dropped, each is
  // checked once, and no page exceeds the work bound.
  expect(asked.some((a) => a.ts === generated[0]?.ts)).toBe(true);
  expect(asked.some((a) => a.ts === generated.at(-1)?.ts)).toBe(true);
  expect(new Set(asked.map((a) => a.ts)).size).toBe(asked.length);
  expect(perCall.length).toBeGreaterThan(1);
  expect(perCall.every((n) => n <= 200)).toBe(true);
  expect(asked.length).toBeLessThan(rows.length);
  // A gap reply under a parent within the week, and one under an old stored thread, are both kept as Intake's.
  const kept = read(items).map((i) => [String(i.row?.ts), i.requiredBy?.join()]);
  expect(kept).toContainEqual([at(5 * 60_000), "intake"]);
  expect(kept).toContainEqual([at(2 * 60_000), "intake"]);
});

test("a weekly cold pass over many stored roots continues across bounded pages, checks each once, and marks the sweep done", async () => {
  const roots = Array.from({ length: 260 }, (_, i) => {
    const ts = tsAt(NOW - 20 * 86_400_000 - i * 60_000);
    return { thread_ts: ts, last_ts: ts, replied: false };
  });
  const asked: string[] = [];
  const base = homeEnv(tapeEnv({ stored: (name) => (name === "known_threads" ? roots : []) }));
  const env: Env = {
    ...base,
    async api(method, params = {}) {
      if (method === "conversations.replies" && roots.some((r) => r.thread_ts === params.ts)) {
        asked.push(String(params.ts));
        return { ok: true, messages: [{ ts: String(params.ts), user: "UY", text: "root" }], response_metadata: { next_cursor: "" } };
      }
      return base.api(method, params);
    },
  };
  const state: Record<string, unknown> = { type: ["im"] };
  const pages: number[] = [];
  let done = false;
  for (let n = 0; n < 10 && !done; n++) {
    const before = asked.length;
    const r = await fetchScope(env, "D1", from("D1", n ? "threads" : undefined), state);
    if (!("page" in r)) throw new Error("no page");
    pages.push(asked.length - before);
    Object.assign(state, r.page.state?.set ?? {});
    for (const k of r.page.state?.del ?? []) delete state[k];
    done = r.page.done;
  }
  expect(done).toBe(true);
  expect(asked).toHaveLength(260);
  expect(new Set(asked).size).toBe(260);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every((n) => n <= 200)).toBe(true);
  expect(state["cold"]).toEqual([String(NOW)]);
});

test("the weekly scope reads only stored threads with roots older than its week, and does not probe top-level rows", async () => {
  const oldRoot = tsAt(NOW - 10 * 86_400_000);
  const falseRoot = tsAt(NOW - 20 * 86_400_000);
  const inWindow = tsAt(NOW - 2 * 86_400_000);
  const rows = [
    { thread_ts: oldRoot, last_ts: oldRoot, replied: true },
    { thread_ts: falseRoot, last_ts: falseRoot, replied: false },
    { thread_ts: inWindow, last_ts: inWindow, replied: true },
  ];
  const week = [
    { ts: "1701000299.000100", thread_ts: null },
    { ts: tsAt(NOW - 9 * 86_400_000), thread_ts: oldRoot },
    { ts: tsAt(NOW - 19 * 86_400_000), thread_ts: falseRoot },
  ];
  const base = tapeEnv({ stored: (name) => (name === "known_threads" ? rows : name === "week_messages" ? week : []) });
  const asked: string[] = [];
  const env: Env = {
    ...base,
    async api(method, params = {}) {
      if (method === "conversations.replies") {
        asked.push(String(params.ts));
        if (params.ts === oldRoot) return { ok: true, messages: [{ ts: oldRoot, thread_ts: oldRoot, user: "UY", text: "old root" }], response_metadata: { next_cursor: "" } };
        if (params.ts !== "1701000300.000100") return { ok: true, messages: [{ ts: String(params.ts), thread_ts: String(params.ts), user: "UY", text: "root" }], response_metadata: { next_cursor: "" } };
      }
      return base.api(method, params);
    },
  };
  const walked = await walk(env, "week:D1");
  if (!("page" in walked.last)) throw new Error("no page");
  expect(walked.last.page.done).toBe(true);
  // Only the old stored thread and the thread its own page named were read; top-level and in-window rows were not.
  expect(asked.sort()).toEqual([oldRoot, "1701000300.000100"].sort());
  expect(asked).not.toContain(falseRoot);
  expect(asked).not.toContain(inWindow);
  // Deletion evidence includes the missing reply in the old thread read, and not the one under an unprobed top-level row.
  const tombstones = walked.items.filter((i) => i.tombstone).map((i) => String(i.row?.ts));
  expect(tombstones).toContain("1701000299.000100");
  expect(tombstones).toContain(tsAt(NOW - 9 * 86_400_000));
  expect(tombstones).not.toContain(tsAt(NOW - 19 * 86_400_000));
});

test("a recovery walk finds a first mention in a thread the owner is not in, its parent older than the walked range but within a week", async () => {
  const [since, until] = [NOW - 3_600_000, NOW];
  const at = (msAgo: number) => tsAt(NOW - msAgo);
  const reply = { ts: at(1_800_000), thread_ts: at(3 * 86_400_000), user: "UX", text: "<@UOWNER> can you check?" };
  const root = { ts: reply.thread_ts, thread_ts: reply.thread_ts, user: "UY", text: "old question", reply_count: 1, latest_reply: reply.ts, reply_users: ["UX"], reply_users_count: 1 };
  // Slack answers history with the top-level messages newer than `oldest`, and only those. The walk reaches this page days after
  // its range was frozen (a long pause): the week is counted from the range's end, not from the clock.
  const env: Env = {
    ...tapeEnv(),
    now: () => NOW + 5 * 86_400_000,
    async api(method, params = {}) {
      if (method === "conversations.history") return { ok: true, messages: [root].filter((m) => Number(m.ts) > Number(params.oldest)), response_metadata: { next_cursor: "" } };
      return { ok: true, messages: [root, reply], response_metadata: { next_cursor: "" } };
    },
  };
  const r = await fetchScope(env, "C9", { since: ISO(since), until: ISO(until) }, { type: ["public"] });
  if (!("page" in r)) throw new Error("no page");
  // Only what moved in the walked range: the old parent is read to find the thread, never re-emitted.
  expect(read(r.page.items).map((i) => [i.row?.ts, i.requiredBy?.join()])).toEqual([[reply.ts, "intake"]]);
});

test("a recovery walk keeps what an older parent says of the owner's part in its thread, across a rate limit", async () => {
  const at = (msAgo: number) => tsAt(NOW - msAgo);
  const reply = { ts: at(1_800_000), thread_ts: at(3 * 86_400_000), user: "UX", text: "any news?" };
  // The owner answered before the walked range: only the parent's reply_users says so, and the replies read returns neither.
  const root = { ts: reply.thread_ts, user: "UY", text: "old question", reply_count: 2, latest_reply: reply.ts, reply_users: ["UOWNER", "UX"] };
  let limited = true;
  const env: Env = {
    ...tapeEnv(),
    async api(method) {
      if (method === "conversations.history") return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
      if (limited) {
        limited = false;
        throw new RateLimited(1000);
      }
      return { ok: true, messages: [reply], response_metadata: { next_cursor: "" } };
    },
  };
  const range = { since: ISO(NOW - 3_600_000), until: ISO(NOW) };
  const paused = await fetchScope(env, "C9", range, { type: ["public"] });
  if (!("page" in paused)) throw new Error("no page");
  const r = await fetchScope(env, "C9", { ...range, page: "threads" }, { type: ["public"], ...paused.page.state?.set });
  if (!("page" in r)) throw new Error("no page");
  expect(read(r.page.items).map((i) => [i.row?.ts, i.requiredBy?.join()])).toEqual([[reply.ts, "intake"]]);
});

test("a reply in a thread the owner answered in is needed whoever wrote it and whatever it says", async () => {
  const root = { ts: "1701000300.000100", user: "UX", text: "who can look?", thread_ts: "1701000300.000100", reply_count: 2, latest_reply: "1701000400.000100", reply_users: ["UOWNER", "UY"] };
  const env: Env = {
    ...tapeEnv(),
    async api(method) {
      if (method === "conversations.history") return { ok: true, messages: [root] };
      return { ok: true, messages: [root, { ts: "1701000350.000100", user: "UOWNER", text: "me", thread_ts: root.ts }, { ts: "1701000400.000100", user: "UY", text: "thanks, done", thread_ts: root.ts }] };
    },
  };
  const r = await fetchScope(env, "C9", from("C9"), { type: ["public"] });
  if (!("page" in r)) throw new Error("no page");
  const tags = new Map(read(r.page.items).map((i) => [String(i.row?.ts), i.requiredBy?.join()]));
  expect([...tags]).toEqual([["1701000300.000100", "intake"], ["1701000350.000100", "intake"], ["1701000400.000100", "intake"]]);
  // The same thread without the owner in it is chatter.
  const quiet = await fetchScope({ ...env, async api(m, p) { return m === "conversations.history" ? { ok: true, messages: [{ ...root, reply_users: ["UY"] }] } : { ok: true, messages: [{ ...root, reply_users: ["UY"] }, { ts: "1701000400.000100", user: "UY", text: "thanks, done", thread_ts: root.ts }] }; } }, "C9", from("C9"), { type: ["public"] });
  if (!("page" in quiet)) throw new Error("no page");
  expect(read(quiet.page.items).map((i) => i.requiredBy?.join() ?? "")).toEqual(["", ""]);
  // The same chatter is kept when the kernel holds an open ask in that thread (a reply the live feed missed, recovered by a poll).
  const asked = await fetchScope({ ...env, openAsk: async () => true, async api(m, p) { return m === "conversations.history" ? { ok: true, messages: [{ ...root, reply_users: ["UY"] }] } : { ok: true, messages: [{ ...root, reply_users: ["UY"] }, { ts: "1701000400.000100", user: "UY", text: "thanks, done", thread_ts: root.ts }] }; } }, "C9", from("C9"), { type: ["public"] });
  if (!("page" in asked)) throw new Error("no page");
  expect(read(asked.page.items).map((i) => i.requiredBy?.join() ?? "")).toEqual(["", "intake"]);
});

test("a live reply in a thread the warehouse knows the owner is in is needed; another is chatter", async () => {
  const reply = { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C7", channel_type: "channel", user: "UOTHER", text: "agreed", ts: "1701000900.000200", thread_ts: "1701000900.000100" } };
  const live = async (known: boolean) => {
    const r = await webhook(pushOf({ read: async (name) => (name === "thread_known" && known ? [{ known: 1 }] : []) }), { type: "events_api", payload: reply });
    if (!("items" in r)) throw new Error("refused");
    return r.items[0]?.requiredBy;
  };
  expect(await live(true)).toEqual(["intake"]);
  expect(await live(false)).toEqual([]);
});

test("a third person's reply in a big-channel thread with an open ask is logged, the owner not in it", () =>
  committed(async (s) => {
    // The ask: someone addressed the instance's bot in a channel's thread root; the owner never wrote there.
    await s.q("insert into src_slack.message (workspace_id, team_id, channel_id, ts, channel_type, user_id, text, deleted) values ($1, 'T1', 'C7', '1701000900.000100', 'public', 'UASKER', '<@UBOT> can you find us a time?', false)", [s.w.ws]);
    const read: Push["read"] = async (name, params) => s.q(decl.reads?.[name] ?? "", [s.w.ws, ...params]);
    // A colleague answers in the thread first: the usefulness gate's re-read of the thread must see it.
    const reply = { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C7", channel_type: "channel", user: "UCOLLEAGUE", text: "Thursday 3pm works", ts: "1701000900.000200", thread_ts: "1701000900.000100" } };
    const r = await webhook(pushOf({ owner: { user: "UOWNER", channel: "D0", bot: "UBOT" }, read }), { type: "events_api", payload: reply });
    if (!("items" in r)) throw new Error("refused");
    expect(r.items[0]?.requiredBy).toEqual(["intake"]);
    expect(r.items[0]?.events?.[0]).toMatchObject({ author: "UCOLLEAGUE", thread: "1701000900.000100" });
  }));

test("a reply in a big-channel thread the kernel holds an open ask in is logged, however the thread named its agent", async () => {
  const reply = { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C7", channel_type: "channel", user: "UCOLLEAGUE", text: "Thursday 3pm works", ts: "1701000900.000200", thread_ts: "1701000900.000100" } };
  const asked: string[][] = [];
  const live = async (open: boolean) => {
    const r = await webhook(pushOf({ openAsk: async (...a) => (asked.push(a), open) }), { type: "events_api", payload: reply });
    if (!("items" in r)) throw new Error("refused");
    return r.items[0]?.requiredBy;
  };
  expect(await live(true)).toEqual(["intake"]);
  expect(await live(false)).toEqual([]);
  expect(asked[0]).toEqual(["T1", "C7", "1701000900.000100"]);
});

const MENTIONS = { type: "events_api", payload: { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel: "C1", channel_type: "channel", user: "UOTHER", text: "<@UBOT2> please file this", ts: "1701000900.000100" } } };

test("a message to the instance's bot, or naming another bot, is addressed to the bot or flagged for Intake", async () => {
  // A person's DM to our bot is addressed to its receiver.
  forgetAll();
  const dm = { type: "events_api", payload: { team_id: "T1", authorizations: [{ is_bot: true, user_id: "UBOT" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOTHER", text: "hello bot", ts: "1701000800.000100" } } };
  // Only the bot can see the DM: it is learned from the conversation, not from who delivered it.
  const ask: ReturnType<Push["ask"]> = async (reader, method) => (reader === "bot" ? { ok: true, channel: { id: "D5", is_im: true, user: "UOTHER" } } : Promise.reject(new SlackError(method, "channel_not_found")));
  const to = await webhook(pushOf({ ask, owner: { user: "UOWNER", channel: "D0", bot: "UBOT" } }), dm);
  expect("items" in to && to.items[0]?.events?.[0]).toMatchObject({ kind: "message", to_agent: "*", entry: "slack:bot" });
  // And the DM is kept as the bot's, so the coworker's words in it never count as waiting on the owner.
  expect("items" in to && to.items[1]).toMatchObject({ table: "bot_dm", row: { team_id: "T1", channel_id: "D5" } });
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

test("a paced-out thread read commits the messages read so far and resumes with the threads left after its slot wait", async () => {
  const env = homeEnv(tapeEnv());
  const api = env.api;
  let paced = true;
  const limit = { ...env, async api(method: string, params: Record<string, string> = {}) {
    if (method === "conversations.replies" && paced) {
      paced = false;
      throw new PaceYield(7000, method);
    }
    return api(method, params);
  } };
  const first = await fetchScope(limit, "D1", from("D1"), {});
  if (!("page" in first)) throw new Error("the page was dropped");
  expect(first.page.done).toBe(false);
  expect(first.page.retryAfterMs).toBeUndefined();
  expect(first.page.yieldMs).toBe(7000);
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

test("a paced-out thread reply page keeps bounded progress, then scans and emits the whole thread", async () => {
  const base = homeEnv(tapeEnv());
  const root = { type: "message", ts: "1701000300.000100", user: "U2", text: "root", reply_count: 2, latest_reply: "1701000340.000100" };
  const first = { type: "message", ts: "1701000320.000100", user: "U2", text: "one", thread_ts: root.ts };
  const second = { type: "message", ts: "1701000340.000100", user: "UOWNER", text: "two", thread_ts: root.ts };
  const cursors: (string | undefined)[] = [];
  let paced = true;
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "conversations.history") return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
    if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_channel: true, num_members: 3 } };
    if (method !== "conversations.replies") return { ok: true, messages: [] };
    cursors.push(params.cursor);
    if (!params.cursor) return { ok: true, messages: [root, first], response_metadata: { next_cursor: "r2" } };
    if (paced) {
      paced = false;
      throw new PaceYield(9000, method);
    }
    return { ok: true, messages: [root, second], response_metadata: { next_cursor: "" } };
  };
  const env = { ...base, api };
  const from = { since: ISO(NOW - 3_600_000) };
  const step = async (previous: Record<string, unknown>, page?: string) => {
    const r = await fetchScope(env, "C9", { ...from, ...(page ? { page } : {}) }, previous);
    if (!("page" in r)) throw new Error("the page was dropped");
    const next = { ...Object.fromEntries(Object.entries(previous).filter(([k]) => !(r.page.state?.del ?? []).includes(k))), ...r.page.state?.set };
    return { page: r.page, state: next };
  };
  const opened = await step({ type: ["public"] });
  expect(opened.page).toMatchObject({ done: false, next: { page: "threads" } });
  expect(rowsOf(opened.page.items, "message").map((r) => r.ts)).toEqual([root.ts]);
  const state = opened.state;
  expect(state["live.reply"]).toMatchObject({ ts: root.ts, phase: "scan", cursor: "r2", mine: false, ownerFirst: null });
  expect(state["live.reply"]).not.toHaveProperty("messages");
  // The next page paces out; the page after finishes the scan, and emission then reads from the thread's start one page at a time.
  const heldStep = await step(state, "threads");
  expect(heldStep.page).toMatchObject({ done: false, next: { page: "threads" }, yieldMs: 9000 });
  const scanned = await step(heldStep.state, "threads");
  expect(scanned.page).toMatchObject({ done: false, next: { page: "threads" } });
  expect(scanned.state["live.reply"]).toMatchObject({ phase: "emit", cursor: "", mine: true });
  const earlier = await step(scanned.state, "threads");
  expect(earlier.page).toMatchObject({ done: false, next: { page: "threads" } });
  expect(rowsOf(earlier.page.items, "message").map((r) => r.ts)).toEqual([first.ts]);
  // The owner appears only on the later page, so the earlier reply is classified after the whole thread is read.
  expect(earlier.page.items.find((item) => item.row?.ts === first.ts)).toMatchObject({ requiredBy: ["intake"] });
  const later = await step(earlier.state, "threads");
  expect(rowsOf(later.page.items, "message").map((r) => r.ts)).toEqual([second.ts]);
  expect(later.page.done).toBe(true);
  expect(cursors).toEqual([undefined, "r2", "r2", undefined, "r2"]);
});

test("a restarted page reads its threads fresh instead of reusing a refused reply cursor", async () => {
  const base = homeEnv(tapeEnv());
  const root = { type: "message", ts: "1701000300.000100", user: "U2", text: "root", reply_count: 2, latest_reply: "1701000340.000100" };
  const first = { type: "message", ts: "1701000320.000100", user: "U2", text: "one", thread_ts: root.ts };
  const cursors: (string | undefined)[] = [];
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "conversations.history") return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
    if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_channel: true, num_members: 3 } };
    if (method !== "conversations.replies") return { ok: true, messages: [] };
    cursors.push(params.cursor);
    if (params.cursor === "r2") throw new SlackError(method, "invalid_cursor");
    return { ok: true, messages: [root, first], response_metadata: { next_cursor: "r2" } };
  };
  const env = { ...base, api };
  const from = { since: ISO(NOW - 3_600_000) };
  const opened = await fetchScope(env, "C9", from, { type: ["public"] });
  if (!("page" in opened)) throw new Error("no page");
  expect(opened.page).toMatchObject({ done: false, next: { page: "threads" } });
  const state = held(opened.page.state);
  // Resuming the thread hits a refused reply cursor; the kernel clears the outer page token and restarts the page.
  expect(await fetchScope(env, "C9", { ...from, page: "threads" }, state)).toEqual({ cursorInvalid: true });
  const restarted = await fetchScope(env, "C9", from, state);
  if (!("page" in restarted)) throw new Error("no page");
  expect(restarted.page).toMatchObject({ done: false, next: { page: "threads" } });
  // The abandoned reply cursor is not replayed: the restarted page starts the thread from its first page.
  expect(cursors).toEqual([undefined, "r2", undefined]);
});

test("a paced-out huge thread keeps bounded progress instead of every raw reply", async () => {
  const base = homeEnv(tapeEnv());
  const root = { type: "message", ts: "1701000300.000100", user: "U2", text: "root", reply_count: 201, latest_reply: "1701000400.000100" };
  const replies = Array.from({ length: 200 }, (_, i) => ({ type: "message", ts: `17010003${String(i).padStart(2, "0")}.000100`, user: "U2", text: "x".repeat(50_000), thread_ts: root.ts }));
  let paced = true;
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "conversations.history") return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
    if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_channel: true, num_members: 3 } };
    if (method !== "conversations.replies") return { ok: true, messages: [] };
    if (!params.cursor) return { ok: true, messages: [root, ...replies], response_metadata: { next_cursor: "r2" } };
    if (paced) {
      paced = false;
      throw new PaceYield(9000, method);
    }
    return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
  };
  const env = { ...base, api };
  const first = await fetchScope(env, "C9", { since: ISO(NOW - 3_600_000) }, { type: ["public"] });
  if (!("page" in first)) throw new Error("the page was dropped");
  expect(first.page).toMatchObject({ done: false, next: { page: "threads" } });
  expect(JSON.stringify(first.page.state?.set ?? {}).length).toBeLessThan(10_000);
  const heldStep = await fetchScope(env, "C9", { since: ISO(NOW - 3_600_000), page: "threads" }, first.page.state?.set ?? {});
  if (!("page" in heldStep)) throw new Error("the page was dropped");
  expect(heldStep.page).toMatchObject({ done: false, next: { page: "threads" }, yieldMs: 9000 });
  expect(JSON.stringify(heldStep.page.state?.set ?? {}).length).toBeLessThan(10_000);
});

test("a paused thread reply page resumes at the message that paused, never re-emitting the ones before it", async () => {
  const base = homeEnv(tapeEnv());
  const root = { type: "message", ts: "1701000300.000100", user: "U2", text: "root", reply_count: 2, reply_users: ["U2", "U3"], reply_users_count: 2, latest_reply: "1701000340.000100" };
  const first = { type: "message", ts: "1701000320.000100", user: "U2", text: "hi <@U2>", thread_ts: root.ts };
  const second = { type: "message", ts: "1701000340.000100", user: "U3", text: "hi <@U3>", thread_ts: root.ts };
  let held = true;
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "conversations.history") return { ok: true, messages: [root], response_metadata: { next_cursor: "" } };
    if (method === "conversations.info") return { ok: true, channel: { id: params.channel, is_channel: true, num_members: 3 } };
    if (method === "conversations.replies") return { ok: true, messages: [root, first, second], response_metadata: { next_cursor: "" } };
    return { ok: true, messages: [] };
  };
  const env = {
    ...base,
    api,
    read: async (name: string, params: unknown[]) => {
      if (name === "bots" && JSON.stringify(params).includes("U3") && held) {
        held = false;
        throw new PaceYield(5000);
      }
      return [];
    },
  };
  const from = { since: ISO(NOW - 3_600_000) };
  const firstTry = await fetchScope(env, "C9", from, { type: ["public"] });
  if (!("page" in firstTry)) throw new Error("the page was dropped");
  expect(firstTry.page).toMatchObject({ done: false, next: { page: "threads" }, yieldMs: 5000 });
  expect(rowsOf(firstTry.page.items, "message").map((r) => r.ts)).toEqual([root.ts, first.ts]);
  expect(firstTry.page.state?.set?.["live.reply"]).toMatchObject({ phase: "emit", cursor: "", offset: 2 });
  const retry = await fetchScope(env, "C9", { ...from, page: "threads" }, firstTry.page.state?.set ?? {});
  if (!("page" in retry)) throw new Error("the retry page was dropped");
  expect(rowsOf(retry.page.items, "message").map((r) => r.ts)).toEqual([second.ts]);
  expect(retry.page.done).toBe(true);
});

test("a paced-out directory orphan lookup keeps the channels read and resumes after the last orphan", async () => {
  let listCalls = 0;
  let paced = true;
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "users.conversations") {
      listCalls++;
      return { ok: true, channels: [{ id: "C0", name: "general", is_channel: true }], response_metadata: { next_cursor: "" } };
    }
    if (method === "conversations.info") {
      if (params.channel === "C2" && paced) {
        paced = false;
        throw new PaceYield(5000, method);
      }
      return { ok: true, channel: { id: params.channel, name: params.channel, is_channel: true } };
    }
    return { ok: true };
  };
  const env = { ...homeEnv(tapeEnv({ stored: (name) => (name === "orphans" ? [{ channel_id: "C2" }, { channel_id: "C1" }] : []) })), api };
  const from = { since: ISO(NOW - 3_600_000), page: "c:" };
  const first = await fetchScope(env, "T1", from, {});
  if (!("page" in first)) throw new Error("the directory page was dropped");
  expect(first.page).toMatchObject({ done: false, next: { page: "o:C1" }, yieldMs: 5000 });
  expect(rowsOf(first.page.items, "channel").map((r) => r.channel_id)).toEqual(["C0", "C1"]);
  const resumed = await fetchScope(env, "T1", { ...from, page: "o:C1" }, {});
  if (!("page" in resumed)) throw new Error("the resumed directory page was dropped");
  expect(rowsOf(resumed.page.items, "channel").map((r) => r.channel_id)).toEqual(["C2"]);
  expect(resumed.page.done).toBe(true);
  expect(listCalls).toBe(1);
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

test("a conversation only the bot is in is a scope: listed as the bot, and kept from what was stored when that listing fails", async () => {
  const env = (bot: "ok" | "fails"): Env => ({
    ...homeEnv(tapeEnv({ stored: (name) => (name === "stored" ? [{ channel_id: "D1", channel_type: "im" }, { channel_id: "D9", channel_type: "im" }] : []) })),
    owner: async () => ({ user: "UOWNER", bot: "UBOT" }),
    botApi: async (m) => (bot === "fails" ? Promise.reject(new SlackError(m, "internal_error")) : { ok: true, channels: [{ id: "D5", is_im: true, user: "UDANA", created: 1701000500 }, { id: "D1", is_im: true }] }),
  });
  const ok = await scopes(env("ok"));
  expect(ok.filter((s) => s.scope === "D1")).toHaveLength(1);
  expect(ok.find((s) => s.scope === "D5")).toEqual({ scope: "D5", retire: "purge", everyMs: 3_600_000, requiredBy: ["intake"], created: "2023-11-26T12:08:20.000Z" });
  expect(ok.find((s) => s.scope === "D9")).toBeUndefined();
  // A listing that failed alone keeps what the warehouse holds of conversations it may have listed (a scope left out is purged).
  const failed = await scopes(env("fails"));
  expect(failed.find((s) => s.scope === "D9")).toMatchObject({ scope: "D9", requiredBy: ["intake"] });
  expect(failed.find((s) => s.scope === "D1")).toBeDefined();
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

test("a gap in the live feed owes the pins and the conversations active in the last week (stored or delivered), not the directory or the weekly re-reads", () => {
  const stored = [
    { channel_id: "C1", last_at: ISO(NOW - 60_000) },
    { channel_id: "D2", last_at: ISO(NOW - 6 * 86_400_000) },
    { channel_id: "C3", last_at: ISO(NOW - 8 * 86_400_000) },
    { channel_id: "C4", last_at: null },
  ];
  expect(feedGapScopes("T1", stored, [], NOW)).toEqual(["reactions:T1", "C1", "D2"]);
  // A conversation the live feed delivered into this week counts whether or not its messages are stored (an agent's DM is not).
  expect(feedGapScopes("T1", stored, ["DAPP", "C1"], NOW)).toEqual(["reactions:T1", "C1", "D2", "DAPP"]);
});

test("a quiet conversation's poll is one conversations.history call", async () => {
  const calls: string[] = [];
  const env: Env = { ...tapeEnv(), api: async (method) => (calls.push(method), { ok: true, messages: [] }) };
  const r = await fetchScope(env, "C7", { since: ISO(NOW - 3_600_000) }, { type: ["public"] });
  expect("page" in r && r.page.done).toBe(true);
  expect(calls).toEqual(["conversations.history"]);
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
  expect(r.items[0]?.events?.[0]).toMatchObject({ ns: "T1", id: "D5:1701000900.000100", kind: "message", to_agent: "ada", entry: "slack:app:A2APP", from_owner: true });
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

test("the instance's own stream sees an owner DM with an agent's bot as that agent's, so either stream makes the same event and neither stores it", async () => {
  forgetAll();
  const owner: Paired = { user: "UOWNER", channel: "D0", bot: "UBOT", apps: [ADA] };
  const ask: ReturnType<Push["ask"]> = async (reader, method) => (reader === "user" ? { ok: true, channel: { id: "D5", is_im: true, user: "UADABOT" } } : Promise.reject(new SlackError(method, "channel_not_found")));
  const dm = { team_id: "T1", type: "event_callback", authorizations: [{ is_bot: false, user_id: "UOWNER" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" } };
  const viaInstance = await webhook(pushOf({ owner, ask }), { type: "events_api", payload: dm });
  if (!("items" in viaInstance)) throw new Error("not a delivery");
  const viaApp = await webhook(pushOf({ owner, ask }), { type: APP_EVENTS, payload: appFrame(dm.event) });
  if (!("items" in viaApp)) throw new Error("not a delivery");
  expect(viaInstance.items).toHaveLength(1);
  expect(viaInstance).toMatchObject({ state: { set: { served: true } } });
  expect(viaInstance.items[0]).not.toHaveProperty("table");
  expect(viaInstance.items[0]?.events?.[0]).toMatchObject({ ns: "T1", id: "D5:1701000900.000100", to_agent: "ada", entry: "slack:app:A2APP" });
  expect(viaApp.items[0]?.events).toEqual(viaInstance.items[0]?.events);
});

// The event's resource, thread root and permalink are what the router keys a conversation by and what a chat links back to.
test("a channel message gives its thread root, a DM's top-level message gives none", () => {
  const route = { isBot: () => false, bots: {} };
  const base = { type: "message", text: "hello", user: "UOWNER", ts: "1712345678.000100" };
  const inThread = eventOf({ team_id: "T1", event: { ...base, channel: "C0TEAM", channel_type: "channel", thread_ts: "1712345600.000100" } }, "UOWNER", route)?.event;
  expect([inThread && "thread" in inThread ? inThread.thread : undefined, inThread?.url]).toEqual(["1712345600.000100", "https://slack.com/archives/C0TEAM/p1712345678000100"]);
  const dm = eventOf({ team_id: "T1", event: { ...base, channel: "D0OWNER1", channel_type: "im" } }, "UOWNER", route)?.event;
  expect(dm && "thread" in dm).toBe(false);
});

// --- Pins: the owner's task emoji, as state the daily listing and the live feed both keep ---

const pin = (channel: string, ts: string, users = ["UOWNER"]) => ({ type: "message", channel, message: { ts, reactions: [{ name: "pushpin", users }] } });
function pinsEnv(items: Obj[]): Env & Tape {
  return { ...tapeEnv(), api: async (method) => (method === "reactions.list" ? { ok: true, items, response_metadata: { next_cursor: "" } } : Promise.reject(new Error(`no ${method}`))) };
}
const held = (state: { set?: Record<string, Json> | undefined; del?: string[] | undefined } | undefined, was: Record<string, unknown> = {}) => {
  const next = { ...was, ...state?.set };
  for (const k of state?.del ?? []) delete next[k];
  return next;
};

test("a pin on a stored reply names the reply's thread, live and in a listing, so it joins the thread's own task", async () => {
  const REPLY = "1701000400.000100";
  const ROOT = "1701000300.000100";
  const read: Push["read"] = async (name) => (name === "thread_of" ? [{ thread_ts: ROOT }] : []);
  const live = await webhook(pushOf({ read }), socketEnvelope("events_api_pin"));
  if (!("items" in live)) throw new Error("refused");
  expect(live.items[0]?.events?.[0]).toMatchObject({ kind: "reaction_added", thread: ROOT, data: { target: { channel: "C1", ts: REPLY } } });
  const listed = await fetchScope({ ...pinsEnv([pin("C1", REPLY)]), read }, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in listed)) throw new Error("no page");
  expect(listed.page.items[0]?.events?.[0]).toMatchObject({ kind: "reaction_added", thread: ROOT });
  // Any other emoji joins the thread the same way, and is no pin: the held pins stay as they are.
  const envelopeOf = envelope("events_api_pin");
  const cheer = await webhook(pushOf({ read }), { type: "events_api", payload: { ...envelopeOf, event: { ...(envelopeOf.event as Obj), reaction: "white_check_mark" } } });
  if (!("items" in cheer)) throw new Error("refused");
  expect(cheer.items[0]?.events?.[0]).toMatchObject({ kind: "reaction", thread: ROOT });
  expect(cheer.state).toBeUndefined();
  // A message that starts no thread is its own.
  const own = await webhook(pushOf({ read: async (name) => (name === "thread_of" ? [{ thread_ts: null }] : []) }), socketEnvelope("events_api_pin"));
  if (!("items" in own)) throw new Error("refused");
  expect(own.items[0]?.events?.[0]).toMatchObject({ thread: REPLY });
});

test("pins: each observed transition is one event keyed by itself; the first listing is silent for pins older than the account, and a live pin is not announced again", async () => {
  const OLD = "1600000000.000100";
  const NEW = "1701000400.000100";
  const first = await fetchScope(pinsEnv([pin("C2", OLD), pin("C1", NEW), pin("C3", "1701000500.000100", ["UOTHER"])]), "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  // Another person's pin is none of ours. An old message's pin carries its own old time, so the kernel's news rule keeps it silent.
  expect(first.page.items.map((i) => [i.events?.[0]?.id, i.at, i.requiredBy])).toEqual([
    [`C2:${OLD}:reaction_added:seen:${tsAt(NOW)}`, "2020-09-13T12:26:40.000Z", ["intake"]],
    [`C1:${NEW}:reaction_added:seen:${tsAt(NOW)}`, "2023-11-26T12:06:40.000Z", ["intake"]],
  ]);
  expect(first.page.items[1]?.events?.[0]).toMatchObject({ ns: "T1", kind: "reaction_added", author: "UOWNER", data: { target: { channel: "C1", ts: NEW } } });
  let state = held(first.page.state);
  expect(Object.keys(state).filter((k) => k.startsWith("pin:")).sort()).toEqual([`pin:C1:${NEW}`, `pin:C2:${OLD}`]);
  // Nothing changed: nothing is announced.
  const same = await fetchScope(pinsEnv([pin("C2", OLD), pin("C1", NEW)]), "reactions:T1", from("reactions:T1"), state);
  if (!("page" in same)) throw new Error("no page");
  expect(same.page.items).toEqual([]);
  // A pin added while the socket was down is announced when seen, at the time it was seen; one taken off is a removal.
  const later = await fetchScope(pinsEnv([pin("C1", NEW), pin("C4", OLD)]), "reactions:T1", from("reactions:T1"), state);
  if (!("page" in later)) throw new Error("no page");
  expect(later.page.items.map((i) => [i.events?.[0]?.kind, i.events?.[0]?.data?.target, i.at])).toEqual([
    ["reaction_added", { channel: "C4", ts: OLD }, ISO(NOW)],
    ["reaction_removed", { channel: "C2", ts: OLD }, ISO(NOW)],
  ]);
  state = held(later.page.state, state);
  // A pin the live feed took is in the state already: the next listing finds nothing new.
  const liveAdd = await webhook(pushOf(), socketEnvelope("events_api_pin"));
  if (!("items" in liveAdd)) throw new Error("refused");
  state = held(liveAdd.state, state);
  const afterLive = await fetchScope(pinsEnv([pin("C1", NEW), pin("C4", OLD)]), "reactions:T1", from("reactions:T1"), state);
  if (!("page" in afterLive)) throw new Error("no page");
  expect(afterLive.page.items).toEqual([]);
  // A pin the live feed saw removed is gone from the state, and is not announced a second time.
  const gone = await webhook(pushOf(), { type: "events_api", payload: { ...envelope("events_api_pin"), event: { ...(envelope("events_api_pin").event as Obj), type: "reaction_removed", event_ts: "1701000700.000100" } } });
  if (!("items" in gone)) throw new Error("refused");
  expect(gone).toMatchObject({ scope: "reactions:T1", state: { del: ["pin:C1:1701000400.000100"] }, items: [{ events: [{ kind: "reaction_removed", id: "C1:1701000400.000100:reaction_removed:1701000700.000100" }] }] });
});

test("a listing that is not whole proves nothing: a failing page changes no state and announces nothing", async () => {
  const env: Env = { ...tapeEnv(), api: async (method, params = {}) => (method === "reactions.list" && params.cursor === "p2" ? Promise.reject(new SlackError(method, "ratelimited")) : { ok: true, items: [pin("C1", "1701000400.000100")], response_metadata: { next_cursor: "p2" } }) };
  const one = await fetchScope(env, "reactions:T1", from("reactions:T1"), { "pin:C9:1.000100": true });
  if (!("page" in one)) throw new Error("no page");
  expect(one.page).toMatchObject({ done: false, items: [], next: { page: "c:p2" } });
  expect(one.page.state?.del ?? []).toEqual([]);
  // A listing paged by number is whole only after its last page.
  const numbered = await fetchScope({ ...tapeEnv(), api: async () => ({ ok: true, items: [], paging: { page: 1, pages: 3 } }) }, "reactions:T1", from("reactions:T1"), {});
  expect(numbered).toMatchObject({ page: { done: false, next: { page: "p:2" } } });
  await expect(fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(one.page.state, { "pin:C9:1.000100": true }))).rejects.toThrow("ratelimited");
});

test("pins: a restarted listing discards pins seen on the abandoned pages", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  let clock = NOW;
  let listing = 0;
  const env: Env = {
    ...tapeEnv(),
    now: () => clock,
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      if (params.cursor === "p3") throw new SlackError(method, "invalid_cursor");
      if (params.page === "3") throw new SlackError(method, "invalid_cursor");
      if (params.cursor === "p2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" }, paging: { page: 2, pages: null, count: 200 } };
      listing++;
      // The abandoned listing saw C1 then C2; C2 is unpinned before the restarted listing reads C1 alone.
      return listing === 1
        ? { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } }
        : { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "" } };
    },
  };
  const was = { [`pin:C1:${C1}`]: true, [`pin:C2:${C2}`]: true, pinsRead: [String(NOW)] };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), was);
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, items: [], next: { page: "c:p2" } });
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state, was));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page).toMatchObject({ done: false, items: [], next: { page: "c:p3" } });
  // Page 3's cursor is refused; the kernel clears the page token and restarts the listing.
  expect(await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p3"), held(second.page.state, was))).toEqual({ cursorInvalid: true });
  clock += 60_000;
  const restarted = await fetchScope(env, "reactions:T1", from("reactions:T1"), held(second.page.state, was));
  if (!("page" in restarted)) throw new Error("no page");
  expect(restarted.page.done).toBe(true);
  // C2 was only on the abandoned listing, so the completed listing reports it removed at the restarted listing's read time.
  expect(restarted.page.items.map((i) => [i.events?.[0]?.kind, i.events?.[0]?.data?.target, i.at])).toEqual([
    ["reaction_removed", { channel: "C2", ts: C2 }, ISO(clock)],
  ]);
  expect(restarted.page.state).toEqual({
    set: { pinsRead: [String(clock)] },
    del: ["live.found", "live.readAt", "live.paging", `pin:C2:${C2}`],
  });
});

test("pins: a restarted listing never announces a pin the live feed already removed", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  let listing = 0;
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      if (params.cursor === "p2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" }, paging: { page: 2, pages: null, count: 200 } };
      if (params.cursor === "p3") throw new SlackError(method, "invalid_cursor");
      if (params.page === "3") throw new SlackError(method, "invalid_cursor");
      listing++;
      return listing === 1
        ? { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } }
        : { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "" } };
    },
  };
  // C2 was seen on the abandoned page 2, and the live feed removed it meanwhile: the held state has no C2.
  const was = { [`pin:C1:${C1}`]: true, pinsRead: [String(NOW)] };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), was);
  if (!("page" in first)) throw new Error("no page");
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state, was));
  if (!("page" in second)) throw new Error("no page");
  expect(await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p3"), held(second.page.state, was))).toEqual({ cursorInvalid: true });
  const restarted = await fetchScope(env, "reactions:T1", from("reactions:T1"), held(second.page.state, was));
  if (!("page" in restarted)) throw new Error("no page");
  expect(restarted.page.done).toBe(true);
  expect(restarted.page.items).toEqual([]);
});

test("pins: a refused cursor with no numbered next page ends partial, announcing additions only", async () => {
  const C1 = "1701000400.000100";
  const C9 = "1701000300.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p2") throw new SlackError(method, "invalid_cursor");
      // The first page was asked by number, but Slack answered with only a cursor and no paging block.
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" } };
    },
  };
  const was = { [`pin:C9:${C9}`]: true, pinsRead: [String(NOW)] };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), was);
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, items: [], next: { page: "c:p2" } });
  // The cursor page is refused; with no numbered next page the listing ends with what it read: additions only, no removals.
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state, was));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page.done).toBe(true);
  expect(second.page.items.map((i) => [i.events?.[0]?.kind, i.events?.[0]?.data?.target])).toEqual([
    ["reaction_added", { channel: "C1", ts: C1 }],
  ]);
  expect(second.page.state).toEqual({
    set: { pinsRead: [String(NOW)], [`pin:C1:${C1}`]: true },
    del: ["live.found", "live.readAt", "live.paging"],
  });
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
  ]);
});

test("pins: numbered paging wins over a cursor in the same answer", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const C3 = "1701000600.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.page === "2") return { ok: true, items: [pin("C2", C2)], paging: { page: 2, pages: 3, count: 1 } };
      if (params.page === "3") return { ok: true, items: [pin("C3", C3)], paging: { page: 3, pages: 3, count: 1 } };
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: 3, count: 1 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, items: [], next: { page: "p:2" } });
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "p:2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page).toMatchObject({ done: false, items: [], next: { page: "p:3" } });
  const third = await fetchScope(env, "reactions:T1", from("reactions:T1", "p:3"), held(second.page.state, held(first.page.state)));
  if (!("page" in third)) throw new Error("no page");
  expect(third.page.done).toBe(true);
  expect(third.page.items.map((i) => i.events?.[0]?.data?.target)).toEqual([
    { channel: "C1", ts: C1 },
    { channel: "C2", ts: C2 },
    { channel: "C3", ts: C3 },
  ]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", count: "1", page: "2" },
    { full: "true", count: "1", page: "3" },
  ]);
});

test("pins: a cursor page that answers without a paging block invents no numbered next page", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p2") return { ok: true, items: [pin("C2", C2)] };
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, items: [], next: { page: "c:p2" } });
  // The last page answers through the cursor without a paging block: no numbered page is guessed or requested.
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page.done).toBe(true);
  expect(second.page.items.map((i) => i.events?.[0]?.data?.target)).toEqual([
    { channel: "C1", ts: C1 },
    { channel: "C2", ts: C2 },
  ]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
  ]);
});

test("pins: a refused cursor continues by number while Slack's paging advances", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const C3 = "1701000600.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor !== undefined) throw new SlackError(method, "invalid_cursor");
      if (params.page === "2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" }, paging: { page: 2, pages: null, count: 200 } };
      if (params.page === "3") return { ok: true, items: [pin("C3", C3)], paging: { page: 3, pages: 3, count: 200 } };
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, next: { page: "c:p2" } });
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page).toMatchObject({ done: false, next: { page: "c:p3" } });
  const third = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p3"), held(second.page.state, held(first.page.state)));
  if (!("page" in third)) throw new Error("no page");
  expect(third.page.done).toBe(true);
  expect(third.page.items.map((i) => i.events?.[0]?.data?.target)).toEqual([
    { channel: "C1", ts: C1 },
    { channel: "C2", ts: C2 },
    { channel: "C3", ts: C3 },
  ]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
    { full: "true", count: "200", page: "2" },
    { full: "true", limit: "200", cursor: "p3" },
    { full: "true", count: "200", page: "3" },
  ]);
});

test("pins: a successful cursor page whose legacy paging did not advance still follows its next cursor", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const C3 = "1701000600.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" }, paging: { page: 1, pages: null, count: 200 } };
      if (params.cursor === "p3") return { ok: true, items: [pin("C3", C3)] };
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page).toMatchObject({ done: false, next: { page: "c:p3" } });
  const third = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p3"), held(second.page.state, held(first.page.state)));
  if (!("page" in third)) throw new Error("no page");
  expect(third.page.done).toBe(true);
  expect(third.page.items.map((i) => i.events?.[0]?.data?.target)).toEqual([
    { channel: "C1", ts: C1 },
    { channel: "C2", ts: C2 },
    { channel: "C3", ts: C3 },
  ]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
    { full: "true", limit: "200", cursor: "p3" },
  ]);
});

test("pins: a refused cursor on Slack's last numbered page ends partial, never asking past the end", async () => {
  const C1 = "1701000400.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p2") throw new SlackError(method, "invalid_cursor");
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: 1, count: 200 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, next: { page: "c:p2" } });
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page.done).toBe(true);
  expect(second.page.items.map((i) => i.events?.[0]?.kind)).toEqual(["reaction_added"]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
  ]);
});

test("pins: a numbered fallback whose paging does not advance ends partial", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p2") throw new SlackError(method, "invalid_cursor");
      if (params.page === "2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" }, paging: { page: 1, pages: null, count: 200 } };
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page.done).toBe(true);
  expect(second.page.items.map((i) => i.events?.[0]?.data?.target)).toEqual([
    { channel: "C1", ts: C1 },
    { channel: "C2", ts: C2 },
  ]);
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
    { full: "true", count: "200", page: "2" },
  ]);
});

test("pins: a cursor-only page clears Slack's earlier numbered position before a later refusal", async () => {
  const C1 = "1701000400.000100";
  const C2 = "1701000500.000100";
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      if (params.cursor === "p3") throw new SlackError(method, "invalid_cursor");
      if (params.cursor === "p2") return { ok: true, items: [pin("C2", C2)], response_metadata: { next_cursor: "p3" } };
      // Slack supplied page 1 but no page count, then continued by cursor without any paging block.
      return { ok: true, items: [pin("C1", C1)], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: null, count: 200 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, next: { page: "c:p2" } });
  const second = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), held(first.page.state));
  if (!("page" in second)) throw new Error("no page");
  expect(second.page).toMatchObject({ done: false, next: { page: "c:p3" } });
  expect(second.page.state?.del).toEqual(["live.paging"]);
  const state = held(second.page.state, held(first.page.state));
  expect(state["live.paging"]).toBeUndefined();
  const third = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p3"), state);
  if (!("page" in third)) throw new Error("no page");
  // With no numbered position left to continue by, the refused cursor ends the listing with what it read: additions only.
  expect(third.page.done).toBe(true);
  expect(third.page.items.map((i) => [i.events?.[0]?.kind, i.events?.[0]?.data?.target])).toEqual([
    ["reaction_added", { channel: "C1", ts: C1 }],
    ["reaction_added", { channel: "C2", ts: C2 }],
  ]);
  expect(third.page.state).toEqual({
    set: { pinsRead: [String(NOW)], [`pin:C1:${C1}`]: true, [`pin:C2:${C2}`]: true },
    del: ["live.found", "live.readAt", "live.paging"],
  });
  expect(asks).toEqual([
    { full: "true", count: "200", page: "1" },
    { full: "true", limit: "200", cursor: "p2" },
    { full: "true", limit: "200", cursor: "p3" },
  ]);
});

test("pins: a refused cursor page with no known paging ends partial, never a guessed page", async () => {
  const asks: Record<string, string>[] = [];
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      asks.push(params);
      throw new SlackError(method, "invalid_cursor");
    },
  };
  const r = await fetchScope(env, "reactions:T1", from("reactions:T1", "c:p2"), {});
  if (!("page" in r)) throw new Error("no page");
  expect(r.page).toMatchObject({ done: true, items: [] });
  expect(r.page.state).toEqual({ set: { pinsRead: [String(NOW)] }, del: ["live.found", "live.readAt", "live.paging"] });
  expect(asks).toEqual([{ full: "true", limit: "200", cursor: "p2" }]);
});

test("pins: a refused numbered page is an invalid cursor too, never a loop", async () => {
  const env: Env = {
    ...tapeEnv(),
    api: async (method, params = {}) => {
      if (method !== "reactions.list") throw new Error(`no ${method}`);
      if (params.cursor === "p2" || params.page === "2") throw new SlackError(method, "invalid_cursor");
      return { ok: true, items: [pin("C1", "1701000400.000100")], response_metadata: { next_cursor: "p2" }, paging: { page: 1, pages: 2, count: 1 } };
    },
  };
  const first = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in first)) throw new Error("no page");
  expect(first.page).toMatchObject({ done: false, items: [], next: { page: "p:2" } });
  expect(await fetchScope(env, "reactions:T1", from("reactions:T1", "p:2"), held(first.page.state))).toEqual({ cursorInvalid: true });
});

test("a scheduled pins pass whose cursor is refused finishes partial without backing off", async () => {
  const pinned = "1701000400.000100";
  const env = homeEnv(tapeEnv());
  const api: Env["api"] = async (method, params = {}) => {
    if (method === "users.list") return { ok: true, members: [], response_metadata: { next_cursor: "" } };
    if (method === "users.conversations") return { ok: true, channels: [], response_metadata: { next_cursor: "" } };
    if (method !== "reactions.list") throw new Error(`no fake for ${method}`);
    if (params.cursor === "p2") throw new SlackError(method, "invalid_cursor");
    return { ok: true, items: [pin("C1", pinned)], response_metadata: { next_cursor: "p2" } };
  };
  const impl: SourceImpl = {
    decl,
    scopes: () => scopes({ ...env, api }),
    start: async (_at, since) => start(since, NOW),
    fetch: async (at, from, _mode, state): Promise<Page> => {
      if ("token" in from) throw new Error("slack reads by time");
      const r = await fetchScope({ ...env, api }, at.scope, from, state);
      if ("page" in r) return r.page;
      if ("cursorInvalid" in r) throw new CursorInvalid();
      throw new Error(`unexpected fetch answer: ${JSON.stringify(r)}`);
    },
  };
  const w = await sourceWorld({ module: "slack", connection: "slack", impl: () => impl, at: new Date(NOW), pin: true });
  const lastRun = async () =>
    (await w.w.q("select finished, error, detail from src_meta.ingest_run where source = 'slack' and scope = 'acct/reactions:T1' and status is distinct from 'running' order by finished_at desc limit 1"))[0];
  const scope = async () => (await w.w.q("select state, page_refusals, fails, module_state, next_at from core.source_scopes where scope = 'reactions:T1'"))[0];
  try {
    await w.connect();
    await w.settle();
    // The listing's refused cursor ends the pass partial: finished, no refusal detail, and the scope returns to its daily cadence.
    expect(await lastRun()).toMatchObject({ finished: true, error: null, detail: null });
    expect(await scope()).toMatchObject({ state: "live", page_refusals: [], fails: 0 });
    expect((await scope())?.module_state).toMatchObject({ pinsRead: [String(NOW)], [`pin:C1:${pinned}`]: true });
    expect((await scope())?.module_state).not.toHaveProperty("live.paging");
    expect(new Date(String((await scope())?.next_at)).getTime()).toBe(NOW + DAY);
    // A refusal recorded by the pass this replaces is cleared once a pass finishes the listing instead of backing off.
    await w.w.q("update core.source_scopes set page_refusals = $1, next_at = $2 where scope = 'reactions:T1'", [
      JSON.stringify([{ walk: "live", page: "c:p2", refusals: 2 }]),
      new Date(NOW - 1000).toISOString(),
    ]);
    await w.settle();
    expect(await lastRun()).toMatchObject({ finished: true, error: null, detail: null });
    expect(await scope()).toMatchObject({ state: "live", page_refusals: [], fails: 0 });
    expect(new Date(String((await scope())?.next_at)).getTime()).toBe(NOW + DAY);
  } finally {
    await w.close();
  }
}, 30_000);

test("with nobody to attest as the owner, nothing is announced as theirs", async () => {
  const env = { ...homeEnv(pinsEnv([pin("C1", "1701000400.000100")])), owner: async () => ({}) };
  const r = await fetchScope(env, "reactions:T1", from("reactions:T1"), {});
  if (!("page" in r)) throw new Error("no page");
  expect(r.page.items).toEqual([]);
  expect(Object.keys(r.page.state?.set ?? {}).filter((k) => k.startsWith("pin:"))).toEqual([]);
});

// --- Against the real page transaction: one announcement per message, whichever copy commits first ---

const pushPage = (s: Awaited<ReturnType<typeof setup>>, items: Item[]) =>
  s.w.db.store.tx((tx) => commitPage(tx, s.w.ws, key("D1"), { items, done: true }, { kind: "webhook" }, { decl: s.parsed, attests: true, writes: () => true, now: new Date(NOW) }));

test("a poll copy and a live copy of one message are one event in the log, in either order, with the same routing", async () => {
  for (const liveFirst of [true, false]) {
    await committed(async (s) => {
      forgetAll();
      const live = await webhook(pushOf(), { type: "events_api", payload: envelope("events_api_dm") });
      if (!("items" in live)) throw new Error("refused");
      if (liveFirst) await pushPage(s, live.items);
      await s.pass(homeEnv(tapeEnv()));
      if (!liveFirst) await pushPage(s, live.items);
      const events = await s.q("select source_id, body from events.log where kind = 'message' and source_id like '%1701000300.000100%'");
      expect(events.map((e) => e.source_id)).toEqual(["T1/D1:1701000300.000100/"]);
      expect(events[0]?.body).toMatchObject({ ns: "T1", id: "D1:1701000300.000100", account: "default" });
    });
  }
}, 60_000);

test("with bulk ingest off, what Intake needs is stored and announced and chatter is neither", () =>
  committed(async (s) => {
    forgetAll();
    const chatter = { ok: true, messages: [{ type: "message", user: "U3", ts: "1701000100.000100", text: "lunch anyone?" }, { type: "message", user: "U3", ts: "1701000200.000100", text: "<@UOWNER> can you look?" }] };
    const env: Env = { ...homeEnv(tapeEnv()), api: async () => chatter };
    const page = await fetchScope(env, "D1", { since: ISO(LIVE_SINCE.getTime()), until: undefined }, { type: ["public"] });
    if (!("page" in page)) throw new Error("no page");
    // The kernel's own rule: an item's tag replaces its table's, and `[]` is only with bulk ingest on.
    const bulkOff = (_t: string, requiredBy?: readonly string[]) => (requiredBy ?? ["intake"]).includes("intake");
    await s.w.db.store.tx((tx) => commitPage(tx, s.w.ws, key("D1"), { items: page.page.items, done: true }, { kind: "webhook" }, { decl: s.parsed, attests: true, writes: bulkOff, now: new Date(NOW) }));
    expect((await s.rows()).map((r) => r.text)).toEqual(["<@UOWNER> can you look?"]);
    expect((await s.events()).map((e) => e.source_id)).toEqual(["T1/D1:1701000200.000100/"]);
  }));

test("a channel's member count is Slack's own, asked once a day per channel, and unknown when Slack does not say", async () => {
  forgetAll();
  const calls: string[] = [];
  const ask: ReturnType<Push["ask"]> = async (_r, method, p) => {
    calls.push(`${method}:${p.channel}:${p.include_num_members}`);
    if (p.channel === "CBROKEN") throw new SlackError(method, "internal_error");
    return { ok: true, channel: { id: p.channel, is_channel: true, ...(p.channel === "CSMALL" ? { num_members: 4 } : {}) } };
  };
  const size = async (channel: string, ts: string) => {
    const r = await webhook(pushOf({ ask }), { type: "events_api", payload: { team_id: "T1", authorizations: [{ is_bot: false }], event: { type: "message", channel, channel_type: "channel", user: "UOTHER", text: "can you look?", ts } } });
    if (!("items" in r)) throw new Error("refused");
    return [r.items[0]?.events?.[0]?.addressing?.conversation_size, r.items[0]?.requiredBy];
  };
  // A small channel's untagged message is Intake's to read; a channel of unknown size keeps needing a tag.
  expect(await size("CSMALL", "1701000900.000100")).toEqual([4, ["intake"]]);
  expect(await size("CSMALL", "1701000901.000100")).toEqual([4, ["intake"]]);
  expect(calls).toEqual(["conversations.info:CSMALL:true"]);
  expect(await size("CBROKEN", "1701000902.000100")).toEqual([null, []]);
  expect(await size("CNOCOUNT", "1701000903.000100")).toEqual([null, []]);
  // Deliveries arriving together share one read.
  forgetAll();
  calls.length = 0;
  await Promise.all(["1701000910.000100", "1701000911.000100", "1701000912.000100"].map((ts) => size("CSMALL", ts)));
  expect(calls).toEqual(["conversations.info:CSMALL:true"]);
});

test("parties: a DM or group DM names its members, a channel message the users it mentions, as Slack gives them", async () => {
  forgetAll();
  const ask: ReturnType<Push["ask"]> = async (_r, method, p) =>
    method === "conversations.members" ? { ok: true, members: ["UOWNER", "UDANA", "UREMI"] } : { ok: true, channel: { id: p.channel, is_im: true, user: "UDANA" } };
  const live = async (channel: string, channel_type: string, text: string) => {
    const r = await webhook(pushOf({ ask }), { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel, channel_type, user: "UOWNER", text, ts: "1701000900.000100" } } });
    if (!("items" in r)) throw new Error("refused");
    return r.items[0]?.events?.[0]?.parties;
  };
  expect(await live("D5", "im", "can you send the deck?")).toEqual(["UDANA"]);
  expect(await live("G5", "mpim", "lunch?")).toEqual(["UDANA", "UREMI"]);
  expect(await live("C5", "channel", "<@UDANA> and <@UREMI> please review")).toEqual(["UDANA", "UREMI"]);
  expect(await live("C5", "channel", "no one named")).toBeUndefined();
  // The poll copy names the same parties.
  const env: Env = { ...tapeEnv(), api: async (m, p = {}) => (m === "conversations.history" ? { ok: true, messages: [{ type: "message", user: "UOWNER", text: "lunch?", ts: "1701000900.000100" }] } : ask("user", m, p)) };
  const r = await fetchScope(env, "G5", from("G5"), { type: ["mpim"] });
  if (!("page" in r)) throw new Error("no page");
  expect(r.page.items[0]?.events?.[0]?.parties).toEqual(["UDANA", "UREMI"]);
});

test("a live pin's state is committed with its event, through the push path, and a removal takes it out", () =>
  committed(async (s) => {
    await s.q(
      `insert into core.source_scopes (workspace_id, source, account, scope, state, retire, live_since, live, history_days, every_ms, live_run)
       select workspace_id, source, account, 'reactions:T1', 'live', 'purge', live_since, live, 0, 86400000, 'r1' from core.source_scopes where scope = 'D1'`,
    );
    const commit = async (r: Awaited<ReturnType<typeof webhook>>) => {
      if (!("items" in r)) throw new Error("refused");
      const out = await s.w.db.store.tx((tx) =>
        commitPage(tx, s.w.ws, key(r.scope), { items: r.items, done: true, ...(r.state ? { state: r.state } : {}) }, { kind: "webhook" }, { decl: s.parsed, attests: true, writes: () => true, now: new Date(NOW) }),
      );
      if ("kind" in out) throw new Error(`refused: ${out.why}`);
    };
    const state = async () => (await s.q("select module_state from core.source_scopes where scope = 'reactions:T1'"))[0]?.module_state;
    await commit(await webhook(pushOf(), socketEnvelope("events_api_pin")));
    expect(await state()).toEqual({ "pin:C1:1701000400.000100": true });
    expect((await s.q("select source_id from events.log where kind = 'reaction_added'")).map((e) => e.source_id)).toEqual(["T1/C1:1701000400.000100:reaction_added:1701000600.000200/"]);
    const removed = { ...envelope("events_api_pin"), event: { ...(envelope("events_api_pin").event as Obj), type: "reaction_removed", event_ts: "1701000700.000100" } };
    await commit(await webhook(pushOf(), { type: "events_api", payload: removed }));
    expect(await state()).toEqual({});
  }));

test("a pushed original redelivered after its edit never overwrites the edited text", () =>
  committed(async (s) => {
    const commit = async (r: Awaited<ReturnType<typeof webhook>>) => {
      if (!("items" in r)) throw new Error("refused");
      const out = await s.w.db.store.tx((tx) => commitPage(tx, s.w.ws, key(r.scope), { items: r.items, done: true }, { kind: "webhook" }, { decl: s.parsed, attests: true, writes: () => true, now: new Date(NOW) }));
      if ("kind" in out) throw new Error(`refused: ${out.why}`);
    };
    const dm = socketEnvelope("events_api_dm");
    const edit = JSON.parse(JSON.stringify(socketEnvelope("events_api_edit")));
    Object.assign(edit.payload.event, { channel: "D1", channel_type: "im" });
    Object.assign(edit.payload.event.message, { ts: "1701000300.000100", user: "U2" });
    await commit(await webhook(pushOf(), dm));
    await commit(await webhook(pushOf(), edit));
    expect((await s.rows())[0]?.text).toBe("edited text");
    await commit(await webhook(pushOf(), dm));
    expect((await s.rows())[0]?.text).toBe("edited text");
  }));

test("a pairing-code-shaped message in a DM nobody can say who is in, or in a group DM, is never text", async () => {
  forgetAll();
  const code = "A".repeat(22);
  const live = async (channel: string, channel_type: string) => {
    const r = await webhook(pushOf(), { type: "events_api", payload: { team_id: "T1", event: { type: "message", channel, channel_type, user: "UNEW", text: code, ts: "1701000400.000100" } } });
    return JSON.stringify(r);
  };
  expect(await live("D9", "im")).not.toContain(code);
  expect(await live("G9", "mpim")).not.toContain(code);
  expect(await live("C9", "channel")).toContain(code);
});

test("a thread read resumed after a long rate limit leaves the history position where its own history read stopped, so an unseen top-level post stays reachable", async () => {
  const began = Date.parse("2027-01-01T00:00:00Z");
  let now = began;
  const ts = (at: number) => String(at / 1000);
  const root = { ts: ts(began - 60000), user: "U2", text: "root", reply_count: 1, latest_reply: ts(began - 30000) };
  const unseen = { ts: ts(began + 60000), user: "U3", text: "unseen root" };
  const reply = { ts: ts(began + 3 * 3600000), user: "U2", text: "new reply", thread_ts: root.ts };
  const api: Env["api"] = async (method, p = {}) => {
    if (method === "conversations.history") return { messages: [root, ...(now > began ? [unseen] : [])].filter((m) => Number(m.ts) > Number(p.oldest)), response_metadata: { next_cursor: "" } };
    if (method === "conversations.replies") {
      if (now === began) throw new RateLimited(3 * 3600000);
      return { messages: [root, reply] };
    }
    return { ok: true, members: [], channel: { id: "C9", num_members: 3 } };
  };
  const env: Env = { api, botApi: api, entryApi: async () => { throw new Error("unexpected entry"); }, read: async () => [], stage: async () => undefined, openAsk: async () => false, identity: async () => ({ team: "T1", domain: "test.slack.com", user: "U1" }), owner: async () => ({ user: "U1" }), home: async () => "T0", now: () => now };
  const since = new Date(began - 2 * 3600000).toISOString();
  const first = await fetchScope(env, "C9", { since }, { type: ["public"] });
  if (!("page" in first)) throw new Error("expected a paused page");
  now += 3 * 3600000 + 1000;
  const resumed = await fetchScope(env, "C9", { since, page: "threads" }, first.page.state?.set ?? {});
  if (!("page" in resumed) || resumed.page.next?.kind !== "time") throw new Error("expected a completed time page");
  // The next poll reads from the high mark less the two-hour overlap: it must still begin before the unseen post.
  expect(Date.parse(resumed.page.next.high) - 2 * 3600000).toBeLessThan(Number(unseen.ts) * 1000);
});

test("the history poll stages a message's files (an over-10 MB file is omitted) and maps them into its event", async () => {
  forgetAll();
  const channel = "C1";
  const ts = "1765000000.000100";
  const fileUrl = "https://files.slack.com/files-pri/T1-F1/shot.png";
  const files = [
    { id: "F1", name: "shot.png", mimetype: "image/png", size: 12, url_private: fileUrl },
    { id: "F2", name: "huge.mov", mimetype: "video/quicktime", size: 10 * 1024 * 1024 + 1, url_private: "https://files.slack.com/files-pri/T1-F2/huge.mov" },
  ];
  const staged: { key: string; name: string; mime: string; data_base64: string }[] = [];
  let edited = false;
  const host = {
    http: {
      fetch: async (req: { url: string; credential?: true; answer?: string }) => {
        expect(req).toEqual({ url: fileUrl, credential: true, answer: "base64" });
        return { status: 200, headers: {}, body: "", body_base64: Buffer.from("image bytes").toString("base64") };
      },
    },
    host: async (fn: string, args: unknown) => {
      expect(fn).toBe("files.stage");
      staged.push(args as { key: string; name: string; mime: string; data_base64: string });
      return { key: String((args as { key: string }).key) };
    },
  } as unknown as Pick<HostApi, "http" | "host">; // as: the fake host this one helper needs
  const api: Env["api"] = async (method) => {
    if (method === "conversations.history") return { ok: true, messages: [{ type: "message", subtype: "file_share", user: "U2", channel, ts, text: "", files, ...(edited ? { edited: { ts: "1765000000.000200" } } : {}) }], response_metadata: { next_cursor: "" } };
    if (method === "conversations.info") return { ok: true, channel: { id: channel, num_members: 3 } };
    return { ok: true, messages: [] };
  };
  const env: Env = {
    api,
    botApi: api,
    entryApi: async () => {
      throw new Error("unexpected entry");
    },
    read: async () => [],
    stage: (m, ch, at, o) => stageFiles(host, { message: m, channel: ch, ts: at, ...o }),
    openAsk: async () => false,
    identity: async () => ({ team: "T1", domain: "acme.slack.com", user: "UOWNER" }),
    owner: async () => ({ user: "UOWNER" }),
    home: async () => "T0",
    now: () => NOW,
  };
  const r = await fetchScope(env, channel, { since: ISO(NOW - 3_600_000) }, { type: ["public"] });
  if (!("page" in r)) throw new Error("no page");
  const event = r.page.items[0]?.events?.[0];
  expect(event?.text).toBe("shot.png\nhuge.mov");
  expect(event?.id).toBe(`${channel}:${ts}`);
  expect(event?.data?.files).toEqual([
    { key: fileKey(channel, ts, "F1"), name: "shot.png" },
    { name: "huge.mov", why: "over 10 MB, the most a task can hold" },
  ]);
  expect(staged).toEqual([{ key: fileKey(channel, ts, "F1"), name: "shot.png", mime: "image/png", data_base64: Buffer.from("image bytes").toString("base64") }]);
  // The scope remembers the followed keys, so the next pass over the overlap does not download them again.
  expect((r.page.state?.set as Record<string, unknown> | undefined)?.["live.files"]).toEqual({ [fileKey(channel, ts, "F1")]: "", [fileKey(channel, ts, "F2")]: "" });
  // An edit is a new event revision: its files are staged again rather than skipped as already seen.
  edited = true;
  const again = await fetchScope(env, channel, { since: ISO(NOW - 3_600_000) }, r.page.state?.set ?? {});
  expect("page" in again && again.page.items[0]?.events?.[0]?.revision).toBe("1765000000.000200");
  const editKey = fileKey(channel, ts, "F1", "1765000000.000200");
  expect(editKey).not.toBe(fileKey(channel, ts, "F1"));
  expect("page" in again && again.page.items[0]?.events?.[0]?.data?.files).toEqual([
    { key: editKey, name: "shot.png" },
    { name: "huge.mov", why: "over 10 MB, the most a task can hold" },
  ]);
  expect(staged).toHaveLength(2);
  expect(staged[1]?.key).toBe(editKey);
  if (!("page" in again)) throw new Error("no page");
  // A later pass over the same edited revision skips the keys it already staged.
  await fetchScope(env, channel, { since: ISO(NOW - 3_600_000) }, again.page.state?.set ?? {});
  expect(staged).toHaveLength(2);
});

test("the ten-file cap counts files actually staged, not earlier omitted ones", async () => {
  const ts = "1765000001.000100";
  const staged: string[] = [];
  const host = {
    http: { fetch: async () => ({ status: 200, headers: {}, body: "", body_base64: Buffer.from("image").toString("base64") }) },
    host: async (fn: string, args: unknown) => {
      expect(fn).toBe("files.stage");
      const key = String((args as { key: string }).key);
      staged.push(key);
      return { key };
    },
  } as unknown as Pick<HostApi, "http" | "host">; // as: the fake host this one helper needs
  const files = [
    { id: "BIG", name: "big.mov", mimetype: "video/quicktime", size: 10 * 1024 * 1024 + 1, url_private: "https://files.slack.com/files-pri/T1-BIG/big.mov" },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `F${i}`, name: `f${i}.png`, mimetype: "image/png", size: 4, url_private: `https://files.slack.com/files-pri/T1-F${i}/f${i}.png` })),
  ];
  const r = await stageFiles(host, { message: { files }, channel: "C1", ts });
  expect(r?.staged.map((f) => f.key)).toEqual(files.slice(1).map((f) => fileKey("C1", ts, f.id)));
  expect(r?.omitted).toEqual([{ key: fileKey("C1", ts, "BIG"), name: "big.mov", why: "over 10 MB, the most a task can hold" }]);
  expect(staged).toHaveLength(10);
});
