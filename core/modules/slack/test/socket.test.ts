import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { netPolicy } from "../../../src/modhost/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { CLAIM } from "../src/socket.ts";
import envelopes from "./tapes/envelopes.json" with { type: "json" };

// Slack's Socket Mode through the real module host, the kernel's lease and push, and the real worker, against a fake Slack:
// its Web API (`apps.connections.open`, the checks and the reaction) and a websocket server speaking Slack's frames.
const TEAM = "T1";
const ACCOUNT = "default";
// Built, never written whole: a literal of the shape is what the repo's secret scans look for.
const APP_TOKEN = ["xapp", "1", "A0123456789", "1234567890", "abcdef0123456789abcdef"].join("-");

// The fake websocket: every socket gets Slack's hello; the acks the module sends are recorded with what the event log
// held when each arrived, so "acked after stored" is something the test can read.
type Ack = { envelope_id: string; stored: number };
const sockets: { send(data: string): void; close(code?: number): void }[] = [];
const acks: Ack[] = [];
const hello = { type: "hello", num_connections: 1, connection_info: { app_id: "A1" } };
let onAck: (id: string) => Promise<number> = async () => 0;
let vendor: ReturnType<typeof Bun.serve<{ n: number }>>;
beforeAll(() => {
  vendor = Bun.serve<{ n: number }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, server) => (server.upgrade(req, { data: { n: sockets.length } }) ? undefined : new Response("not a websocket", { status: 400 })),
    websocket: {
      open(ws) {
        sockets.push({ send: (d) => void ws.send(d), close: (code) => void ws.close(code) });
        ws.send(JSON.stringify(hello));
      },
      async message(_ws, m) {
        const id = String((JSON.parse(String(m)) as { envelope_id?: string }).envelope_id);
        acks.push({ envelope_id: id, stored: await onAck(id) });
      },
    },
  });
});
afterAll(() => vendor.stop(true));

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  sockets.length = 0;
  acks.length = 0;
  onAck = async () => 0;
});

type Api = { opened: { auth: string | undefined; method: string }[]; reactions: { auth: string | undefined; body: unknown }[] };
const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });

async function world(o: { conversations?: (auth: string | undefined, channel: string | null) => unknown } = {}) {
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-sock-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  const api: Api = { opened: [], reactions: [] };
  const net = {
    ...netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }),
    request: async (url: URL, r: { method: string; headers: Record<string, string>; body?: Buffer }) => {
      const auth = r.headers["authorization"];
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      if (url.pathname === "/api/auth.test") return reply(["Bearer xoxb-bot-token", "Bearer user-token"].includes(auth ?? "") ? { ok: true, team_id: TEAM, url: "https://acme.slack.com/", user_id: auth === "Bearer xoxb-bot-token" ? "UBOT" : "UOWNER" } : { ok: false, error: "invalid_auth" });
      if (url.pathname === "/api/apps.connections.open") {
        api.opened.push({ auth, method: r.method });
        return reply(auth === `Bearer ${APP_TOKEN}` ? { ok: true, url: `ws://wss-primary.slack.com:${vendor.port}/link/?ticket=secret-ticket-${api.opened.length}` } : { ok: false, error: "invalid_auth" });
      }
      if (url.pathname === "/api/reactions.add") {
        api.reactions.push({ auth, body: JSON.parse(r.body?.toString() ?? "{}") });
        return reply({ ok: true });
      }
      if (url.pathname === "/api/conversations.info") {
        const channel = url.searchParams.get("channel");
        return reply(o.conversations ? o.conversations(auth, channel) : auth === "Bearer xoxb-bot-token" ? (channel === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } } : { ok: false, error: "channel_not_found" }) : { ok: true, channel: { id: channel } });
      }
      // The scope list an account's reconcile asks for: no conversations.
      return reply({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
    },
  };
  h = await hostWorld({ dirs: { official }, net, http: true, credentials: { [`slack/${ACCOUNT}`]: { authorization: "Bearer user-token" }, "slack_bot/default": { authorization: "Bearer xoxb-bot-token" }, [`slack_user/${ACCOUNT}`]: { authorization: "Bearer user-token" } } });
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  h.vault.put("secrets/slack/slack_live_app_token", APP_TOKEN);
  expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  await h.db.owner.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name in ('slack', 'slack_bot', 'slack_user')", [h.ws]);
  // The source's schema is applied a moment after its module loads; an account can only be added once it is.
  const early = h;
  await until("the Slack source is declared", async () => (await early.q("select 1 from core.source_schemas where source = 'slack'")).length === 1);
  await h.db.owner.pool.query("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, 'slack', $2, true) on conflict do nothing", [h.ws, ACCOUNT]);
  await h.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', $2, '2020-01-01') on conflict do nothing", [h.ws, ACCOUNT]);
  // The account's first reconcile makes the worker learn which Slack team it is.
  await h.core.sources?.reconcile(h.ws, "slack", ACCOUNT);
  await until("the worker learns the account's team", async () => (await h?.db.owner.pool.query("select 1 from mod_slack.teams where account = $1 and team = $2", [ACCOUNT, TEAM]))?.rowCount === 1);
  const world = h;
  onAck = async () => (await world.q("select 1 from events.log where source = 'slack' and kind in ('message', 'slack.command')")).length;
  // The lease keeper takes the account's lease and starts its listen.
  await until("the socket is open", async () => (await world.core.sources?.keep(), sockets.length > 0), 15_000);
  return { h: world, api };
}

const send = (n: number, frame: unknown) => sockets[n]?.send(JSON.stringify(frame));
const message = (ts: string, text: string, user = "U2") => ({ type: "event_callback", team_id: TEAM, event_id: `Ev${ts}`, event: { type: "message", channel: "C1", channel_type: "channel", user, ts, text } });
const logged = (x: HostWorld, kind: string) => x.q("select source_id, kind, body from events.log where source = 'slack' and kind = $1 order by position", [kind]);

test("an envelope is stored, then acked; the same message redelivered under a new envelope is stored once", async () => {
  const { h: x, api } = await world();
  // The app-level token opens the socket (a POST), and its address never reaches the log.
  expect(api.opened).toEqual([{ auth: `Bearer ${APP_TOKEN}`, method: "POST" }]);
  send(0, { type: "events_api", envelope_id: "env-1", accepts_response_payload: false, payload: message("1701000300.000100", "hello team") });
  await until("the first envelope is acked", async () => acks.length === 1);
  // The row was in the event log when the ack arrived.
  expect(acks[0]).toEqual({ envelope_id: "env-1", stored: 1 });
  expect((await logged(x, "message")).map((e) => e.source_id)).toEqual([`${ACCOUNT}/C1:1701000300.000100`]);
  // Slack redelivers an envelope it saw no ack for (a new envelope id, a retry): acked again, stored once.
  send(0, { type: "events_api", envelope_id: "env-2", retry_attempt: 1, retry_reason: "timeout", payload: message("1701000300.000100", "hello team") });
  send(0, { type: "events_api", envelope_id: "env-1", payload: message("1701000300.000100", "hello team") });
  await until("both redeliveries are acked", async () => acks.length === 3);
  expect(acks.map((a) => a.envelope_id)).toEqual(["env-1", "env-2", "env-1"]);
  expect(await logged(x, "message")).toHaveLength(1);
  expect(JSON.stringify(await x.q("select * from events.log where source = 'slack'"))).not.toContain("secret-ticket");
});

test("a slash command is acked and becomes one slack.command event, its response_url kept out of the log", async () => {
  const { h: x } = await world();
  send(0, { type: "slash_commands", envelope_id: "cmd-1", accepts_response_payload: true, payload: envelopes.slash.socket.payload });
  await until("the command is acked", async () => acks.some((a) => a.envelope_id === "cmd-1"));
  await until("the command is stored", async () => (await logged(x, "slack.command")).length === 1);
  expect((await logged(x, "slack.command"))[0]).toMatchObject({ source_id: `${ACCOUNT}/command:123.456.abc` });
  expect(JSON.stringify(await x.q("select * from events.log where source = 'slack'"))).not.toContain("response_url");
  expect((await x.db.owner.pool.query("select url from mod_slack.responses")).rows).toEqual([{ url: "https://hooks.slack.com/commands/T1/1/secret" }]);
});

test("Slack's disconnect and a dropped socket each open a new connection with a new address", async () => {
  const { h: x, api } = await world();
  // A routine refresh: Slack says so, then closes.
  send(0, { type: "disconnect", reason: "refresh_requested" });
  sockets[0]?.close(1000);
  await until("a second connection is opened", async () => sockets.length === 2 && api.opened.length === 2, 15_000);
  send(1, { type: "events_api", envelope_id: "after-refresh", payload: message("1701000400.000100", "after the refresh") });
  await until("the new connection delivers", async () => acks.some((a) => a.envelope_id === "after-refresh"));
  // An error: the socket drops with no word from Slack.
  sockets[1]?.close(1011);
  await until("a third connection is opened", async () => sockets.length === 3 && api.opened.length === 3, 15_000);
  send(2, { type: "events_api", envelope_id: "after-drop", payload: message("1701000500.000100", "after the drop") });
  await until("the third connection delivers", async () => acks.some((a) => a.envelope_id === "after-drop"));
  expect((await logged(x, "message")).map((e) => e.source_id)).toEqual([`${ACCOUNT}/C1:1701000400.000100`, `${ACCOUNT}/C1:1701000500.000100`]);
});

test("another workspace's payload is refused for good: nothing is stored, and it is acked so Slack stops retrying", async () => {
  const { h: x } = await world();
  send(0, { type: "events_api", envelope_id: "foreign", payload: { ...message("1701000600.000100", "not ours"), team_id: "T9" } });
  await until("the foreign payload is acked", async () => acks.some((a) => a.envelope_id === "foreign"));
  expect(await logged(x, "message")).toEqual([]);
});

test("the owner's cc of an agent is reacted to with 👀 as the owner, as a kernel receipt, and the summons is filed", async () => {
  const { h: x, api } = await world();
  await x.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'ada', 'Ada', 'test')", [x.ws]);
  // The owner pairs over the socket itself: a code DM'd to the bot.
  const minted = await x.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  send(0, { type: "events_api", envelope_id: "pair", payload: { type: "event_callback", team_id: TEAM, event_id: "EvPair", event: { type: "message", channel: "D0", channel_type: "im", user: "UOWNER", text: minted.code, ts: "1701000100.000100" } } });
  await until("the owner is paired", async () => (await x.q("select identity from core.connection_owners where connection = 'slack'"))[0]?.identity === "UOWNER");
  expect(JSON.stringify(await x.q("select body from events.log where source = 'slack'"))).not.toContain(minted.code);
  send(0, { type: "events_api", envelope_id: "cc", payload: message("1701000700.000100", "cc Ada can you check the invoice", "UOWNER") });
  await until("the reaction is sent", async () => api.reactions.length === 1, 20_000);
  // The owner's own sign-in, on the message, with the emoji the kernel names.
  expect(api.reactions[0]).toEqual({ auth: "Bearer user-token", body: { channel: "C1", timestamp: "1701000700.000100", name: "eyes" } });
  await until("the summons is filed", async () => (await x.q("select state, reacted_at is not null as reacted from core.summon_claims"))[0]?.state === "filed", 20_000);
  expect((await x.q("select reacted_at is not null as reacted from core.summon_claims"))[0]).toEqual({ reacted: true });
});

test("a conversation the source cannot read is excluded: no reaction, no task", async () => {
  const { h: x, api } = await world({ conversations: (auth, channel) => (channel === "C1" && auth !== "Bearer xoxb-bot-token" ? { ok: false, error: "channel_not_found" } : channel === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } } : { ok: false, error: "channel_not_found" }) });
  await x.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'ada', 'Ada', 'test')", [x.ws]);
  const minted = await x.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  send(0, { type: "events_api", envelope_id: "pair", payload: { type: "event_callback", team_id: TEAM, event_id: "EvPair", event: { type: "message", channel: "D0", channel_type: "im", user: "UOWNER", text: minted.code, ts: "1701000100.000100" } } });
  await until("the owner is paired", async () => (await x.q("select identity from core.connection_owners where connection = 'slack'"))[0]?.identity === "UOWNER");
  send(0, { type: "events_api", envelope_id: "cc", payload: message("1701000700.000100", "cc Ada can you check the invoice", "UOWNER") });
  await until("the summons is released", async () => (await x.q("select state from core.summon_claims"))[0]?.state === "released", 20_000);
  expect(api.reactions).toEqual([]);
});

test("a message to the bot that names an agent is reacted to by the bot, in a conversation the owner is not in", async () => {
  // Only the bot sees this DM: the owner's sign-in is refused it, as for a coworker's own chat with the bot.
  const { h: x, api } = await world({ conversations: (auth, channel) => (channel === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } } : channel === "D5" && auth === "Bearer xoxb-bot-token" ? { ok: true, channel: { id: "D5", is_im: true, user: "U7PERSON" } } : { ok: false, error: "channel_not_found" }) });
  await x.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'ada', 'Ada', 'test')", [x.ws]);
  send(0, { type: "events_api", envelope_id: "dm", payload: { type: "event_callback", team_id: TEAM, event_id: "EvDm", authorizations: [{ is_bot: true, user_id: "UBOT" }], event: { type: "message", channel: "D5", channel_type: "im", user: "U7PERSON", ts: "1701000800.000100", text: "cc Ada can you look at this" } } });
  await until("the bot reacts", async () => api.reactions.length === 1, 20_000);
  expect(api.reactions[0]).toEqual({ auth: "Bearer xoxb-bot-token", body: { channel: "D5", timestamp: "1701000800.000100", name: "eyes" } });
  await until("the summons is filed", async () => (await x.q("select state from core.summon_claims"))[0]?.state === "filed", 20_000);
});

test("only one sign-in holds the app's socket: a second claims nothing until the holder's beat is old, and deliveries bind to the holder", async () => {
  const { h: x } = await world();
  const q = (sql: string, params: unknown[] = []) => x.db.owner.pool.query(sql, params);
  // The listen of the first account holds the claim; a second account of the same workspace gets none.
  expect((await q("select account from mod_slack.socket_holder")).rows).toEqual([{ account: ACCOUNT }]);
  await q("insert into mod_slack.teams (account, team) values ('second', $1), ('elsewhere', 'T2')", [TEAM]);
  expect((await q(CLAIM, [TEAM, "second"])).rowCount).toBe(0);
  expect((await q(CLAIM, [TEAM, ACCOUNT])).rowCount).toBe(1);
  // A sign-in to another workspace never takes the bot workspace's socket, however stale the holder.
  await q("update mod_slack.socket_holder set beat_at = now() - interval '5 minutes'");
  expect((await q(CLAIM, [TEAM, "elsewhere"])).rowCount).toBe(0);
  expect((await q(CLAIM, [TEAM, "unknown"])).rowCount).toBe(0);
  await q("update mod_slack.socket_holder set beat_at = now()");
  // A holder that stopped beating is replaced, and the old one no longer holds.
  await q("update mod_slack.socket_holder set beat_at = now() - interval '5 minutes'");
  expect((await q(CLAIM, [TEAM, "second"])).rowCount).toBe(1);
  expect((await q(CLAIM, [TEAM, ACCOUNT])).rowCount).toBe(0);
});
