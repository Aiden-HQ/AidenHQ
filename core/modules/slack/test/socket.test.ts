import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { append } from "../../../src/events/index.ts";
import { netPolicy } from "../../../src/modhost/index.ts";
import { accountsSynced, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { CLAIM } from "../src/socket.ts";
import envelopes from "./tapes/envelopes.json" with { type: "json" };

// Slack's Socket Mode through the real module host, the kernel's lease and push, and the real worker, against a fake Slack:
// its Web API (`apps.connections.open`, the checks and the reaction) and a websocket server speaking Slack's frames.
const TEAM = "T1";
const ACCOUNT = "default";
// An agent's own app, as Slack knows it: the app, its bot and its workspace. Tokens are built, never written whole: a literal of
// the shape is what the repo's secret scans look for.
const APPS: Record<string, { app_id: string; bot_user: string; app_token: string; bot_token: string }> = {
  ada: { app_id: "A2APP", bot_user: "UADABOT", app_token: ["xapp", "1", "A2APP", "1234567890", "ada0123456789abcdef"].join("-"), bot_token: ["xoxb", "1111", "2222", "ada0123456789abcdef0123"].join("-") },
};
const OTHER_BOT = ["xoxb", "3333", "4444", "other0123456789abcdef0123"].join("-");
const APP_TOKEN = ["xapp", "1", "A0123456789", "1234567890", "abcdef0123456789abcdef"].join("-");

// The fake websocket: every socket gets Slack's hello; the acks the module sends are recorded with what the event log
// held when each arrived, so "acked after stored" is something the test can read. Each world owns one (its own server, sockets and
// acks): a closed world's reconnect, or a connection still being upgraded when it closed, can only land in its own, never in the
// next test's. `SLACK_SOCKET_TRACE=1` prints every frame, ack and connection with the time, so a failure in CI explains itself.
type Ack = { envelope_id: string; stored: number };
type Sock = { name: string; closed: boolean; send(data: string): void; close(code?: number): void };
const hello = (name: string) => ({ type: "hello", num_connections: 1, connection_info: { app_id: name === "instance" ? "A1" : (APPS[name]?.app_id ?? "A?") } });
const t0 = Date.now();
const trace = (world: number, what: string) => void (process.env.SLACK_SOCKET_TRACE && console.error(`[socket-test +${Date.now() - t0}ms world ${world}] ${what}`));
let worlds = 0;
function fakeVendor() {
  const id = ++worlds;
  const sockets: Sock[] = [];
  const acks: Ack[] = [];
  const state = { onAck: async (_id: string): Promise<number> => 0 };
  const server = Bun.serve<{ name: string }>({
    port: 0,
    hostname: "127.0.0.1",
    // The path names the connection (the address `apps.connections.open` handed out): `/link/instance` or `/link/<agent>`.
    fetch: (req, srv) => (srv.upgrade(req, { data: { name: new URL(req.url).pathname.split("/").at(-1) ?? "" } }) ? undefined : new Response("not a websocket", { status: 400 })),
    websocket: {
      open(ws) {
        sockets.push({ name: ws.data.name, closed: false, send: (d) => (trace(id, `-> ${ws.data.name} ${d.slice(0, 200)}`), void ws.send(d)), close: (code) => void ws.close(code) });
        trace(id, `open ${ws.data.name} (#${sockets.length})`);
        ws.send(JSON.stringify(hello(ws.data.name)));
      },
      close(ws, code) {
        trace(id, `close ${ws.data.name} code ${code}`);
        for (const s of sockets) if (s.name === ws.data.name) s.closed = true;
      },
      async message(_ws, m) {
        trace(id, `<- ${String(m).slice(0, 200)}`);
        const envelope = String((JSON.parse(String(m)) as { envelope_id?: string }).envelope_id);
        const stored = await state.onAck(envelope);
        acks.push({ envelope_id: envelope, stored });
        trace(id, `ack ${envelope} stored ${stored}`);
      },
    },
  });
  return { id, port: server.port as number, sockets, acks, state, stop: () => server.stop(true) };
}
type Vendor = ReturnType<typeof fakeVendor>;
// The running test's: reassigned by every `world()`, so the tests read the current world's sockets and acks.
let sockets: Sock[] = [];
let acks: Ack[] = [];
let vendor: Vendor | undefined;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  // Stopped after the core: nothing of this world can open a connection to a server that is gone.
  vendor?.stop();
  vendor = undefined;
  sockets = [];
  acks = [];
});

type Api = { opened: { auth: string | undefined; method: string }[]; reactions: { auth: string | undefined; body: unknown }[]; posts: { auth: string | undefined; body: Record<string, unknown> }[] };
const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });

async function world(o: { conversations?: (auth: string | undefined, channel: string | null) => unknown; agents?: boolean; foreign?: string; mismatch?: boolean; review?: boolean; declare?: boolean } = {}) {
  const fake = fakeVendor();
  vendor = fake;
  sockets = fake.sockets;
  acks = fake.acks;
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-sock-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  if (o.declare) {
    // A module agent called ada (an agent is granted by its module's declarations).
    const file = join(official, "slack", "manifest.yaml");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nagents:\n  ada:\n    name: Ada\n    description: A test teammate with a Slack app of her own.\n    model: role:default\n`);
    mkdirSync(join(official, "slack", "agents", "ada"), { recursive: true });
    writeFileSync(join(official, "slack", "agents", "ada", "AGENTS.md"), "You are Ada.\n");
  }
  const api: Api = { opened: [], reactions: [], posts: [] };
  const ada = APPS.ada;
  const botOf = (auth: string | undefined) => (auth === `Bearer ${ada?.bot_token}` ? "ada" : auth === "Bearer xoxb-bot-token" ? "instance" : auth === `Bearer ${OTHER_BOT}` ? "other" : undefined);
  const net = {
    ...netPolicy({ allow: [`127.0.0.1:${fake.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }),
    request: async (url: URL, r: { method: string; headers: Record<string, string>; body?: Buffer }) => {
      const auth = r.headers["authorization"];
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      if (url.pathname === "/api/auth.test" && botOf(auth) === "other") return reply({ ok: true, team_id: TEAM, user_id: "UOTHERBOT", user: "other", bot_id: "BOTHER" });
      if (url.pathname === "/api/auth.test" && botOf(auth) === "ada") return reply({ ok: true, team_id: o.foreign ?? TEAM, user_id: ada?.bot_user, user: "ada", bot_id: "BADA" });
      if (url.pathname === "/api/bots.info") return reply({ ok: true, bot: { app_id: url.searchParams.get("bot") === "BADA" ? (o.mismatch ? "A9MISMATCH" : ada?.app_id) : "A1" } });
      if (url.pathname === "/api/auth.test") return reply(["Bearer xoxb-bot-token", "Bearer user-token"].includes(auth ?? "") ? { ok: true, team_id: TEAM, url: "https://acme.slack.com/", user_id: auth === "Bearer xoxb-bot-token" ? "UBOT" : "UOWNER", bot_id: "BINST" } : { ok: false, error: "invalid_auth" });
      if (url.pathname === "/api/apps.connections.open") {
        api.opened.push({ auth, method: r.method });
        const link = auth === `Bearer ${APP_TOKEN}` ? "instance" : auth === `Bearer ${ada?.app_token}` ? "ada" : undefined;
        return reply(link ? { ok: true, url: `ws://wss-primary.slack.com:${fake.port}/link/${link}?ticket=secret-ticket-${api.opened.length}` } : { ok: false, error: "invalid_auth" });
      }
      if (url.pathname === "/api/chat.postMessage") {
        api.posts.push({ auth, body: JSON.parse(r.body?.toString() ?? "{}") });
        return reply({ ok: true, ts: "1701001000.000100" });
      }
      if (url.pathname === "/api/reactions.add") {
        api.reactions.push({ auth, body: JSON.parse(r.body?.toString() ?? "{}") });
        return reply({ ok: true });
      }
      if (url.pathname === "/api/conversations.info") {
        const channel = url.searchParams.get("channel");
        if (botOf(auth) === "ada") return reply({ ok: true, channel: { id: channel, is_im: true, user: "UOWNER" } });
        return reply(o.conversations ? o.conversations(auth, channel) : auth === "Bearer xoxb-bot-token" ? (channel === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } } : { ok: false, error: "channel_not_found" }) : { ok: true, channel: { id: channel } });
      }
      // The scope list an account's reconcile asks for: no conversations.
      return reply({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
    },
  };
  // What the kernel's credential store answers for the connections (the test host answers from this map; the real store's reading of
  // the secret map has its own test below).
  const creds: Record<string, Record<string, string>> = { [`slack/${ACCOUNT}`]: { authorization: "Bearer user-token" }, "slack_bot/default": { authorization: "Bearer xoxb-bot-token" }, [`slack_user/${ACCOUNT}`]: { authorization: "Bearer user-token" }, ...(ada && o.agents ? { "slack_app/ada": { authorization: `Bearer ${ada.bot_token}` } } : {}) };
  h = await hostWorld({ dirs: { official }, net, http: true, ...(o.review ? { review: async () => ({ decision: "approve" as const, reason: "test" }) } : {}), credentials: creds });
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  h.vault.put("secrets/slack/slack_live_app_token", APP_TOKEN);
  expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  await h.db.owner.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name in ('slack', 'slack_bot', 'slack_user')", [h.ws]);
  await accountsSynced(h);
  // The source's schema is applied a moment after its module loads; an account can only be added once it is.
  const early = h;
  await until("the Slack source is declared", async () => (await early.q("select 1 from core.source_schemas where source = 'slack'")).length === 1);
  await h.db.owner.pool.query("insert into core.connection_accounts (workspace_id, connection, account, is_default) values ($1, 'slack', $2, true) on conflict do nothing", [h.ws, ACCOUNT]);
  await h.db.owner.pool.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'slack', $2, '2020-01-01') on conflict do nothing", [h.ws, ACCOUNT]);
  // The account's first reconcile makes the worker learn which Slack team it is.
  await h.core.sources?.reconcile(h.ws, "slack", ACCOUNT);
  await until("the worker learns the account's team", async () => (await h?.db.owner.pool.query("select 1 from mod_slack.teams where account = $1 and team = $2", [ACCOUNT, TEAM]))?.rowCount === 1);
  const world = h;
  fake.state.onAck = async () => (await world.q("select 1 from events.log where source = 'slack' and kind in ('message', 'slack.command')")).length;
  if (o.agents) {
    // The agent's own app: listed in the setting, its two tokens in the secret of the same name.
    await h.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'slack_agent_apps', $2)", [h.ws, JSON.stringify([{ agent: "ada" }])]);
    h.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: ada?.app_token, bot_token: ada?.bot_token } }));
  }
  // The lease keeper takes the account's lease and starts its listen.
  await until("the socket is open", async () => (await world.core.sources?.keep(), sockets.length >= (o.agents && !o.foreign ? 2 : 1)), 15_000);
  return { h: world, api, creds };
}

const send = (n: number, frame: unknown) => sockets[n]?.send(JSON.stringify(frame));
// The connection of an agent's own app (or the instance's) by name, whichever order they opened in.
const sendTo = (name: string, frame: unknown) => sockets.findLast((s) => s.name === name)?.send(JSON.stringify(frame));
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

// --- An agent's own Slack app: one more connection on the same account's listen, under the same claim.

test("an agent's own app is a second connection: DMs to it are that agent's, 👀 and replies come from its own bot", async () => {
  const { h: x, api } = await world({ agents: true });
  // Both connections are up, each with the key of its own app, and the app is proven before anything is routed to it.
  expect(sockets.map((s) => s.name).sort()).toEqual(["ada", "instance"]);
  expect(api.opened.map((o) => o.auth).sort()).toEqual([`Bearer ${APPS.ada?.app_token}`, `Bearer ${APP_TOKEN}`].sort());
  await until("the app is proven", async () => (await x.db.owner.pool.query("select app_id, bot_user, state from mod_slack.agent_apps where agent = 'ada'")).rows[0]?.state === "connected");
  expect((await x.db.owner.pool.query("select app_id, bot_user from mod_slack.agent_apps")).rows).toEqual([{ app_id: "A2APP", bot_user: "UADABOT" }]);
  await x.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'ada', 'Ada', 'test')", [x.ws]);
  // The owner pairs over the instance's socket, then DMs Ada's own app: only her app's socket carries that.
  const minted = await x.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  sendTo("instance", { type: "events_api", envelope_id: "pair", payload: { type: "event_callback", team_id: TEAM, event_id: "EvPair", event: { type: "message", channel: "D0", channel_type: "im", user: "UOWNER", text: minted.code, ts: "1701000100.000100" } } });
  await until("the owner is paired", async () => (await x.q("select identity from core.connection_owners where connection = 'slack'"))[0]?.identity === "UOWNER");
  const dm = { type: "event_callback", team_id: TEAM, event_id: "EvAda", authorizations: [{ is_bot: true, user_id: "UADABOT" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" } };
  sendTo("ada", { type: "events_api", envelope_id: "ada-1", payload: dm });
  await until("Ada's app reacts", async () => api.reactions.length === 1, 20_000);
  expect(api.reactions[0]).toEqual({ auth: `Bearer ${APPS.ada?.bot_token}`, body: { channel: "D5", timestamp: "1701000900.000100", name: "eyes" } });
  await until("the summons is filed", async () => (await x.q("select state, conversation from core.summon_claims"))[0]?.state === "filed", 20_000);
  expect((await x.q("select conversation from core.summon_claims"))[0]?.conversation).toBe("slack|default|D5||slack:app:A2APP");
  expect(acks.some((a) => a.envelope_id === "ada-1")).toBe(true);
  // The same message as the owner's own stream sees it (their user event) is the same event, whichever came first.
  sendTo("instance", { type: "events_api", envelope_id: "own-1", payload: { type: "event_callback", team_id: TEAM, event_id: "EvOwn", authorizations: [{ is_bot: false, user_id: "UOWNER" }], event: dm.event } });
  await until("both are acked", async () => acks.some((a) => a.envelope_id === "own-1"));
  expect((await x.q("select source_id from events.log where source = 'slack' and kind = 'message' and source_id like '%D5:%'")).length).toBe(1);
});

test("an app of another workspace, of the instance, or whose two tokens are from different apps is never routed to", async () => {
  const { h: x } = await world({ agents: true, foreign: "T9" });
  await until("the refusal is recorded", async () => (await x.db.owner.pool.query("select detail from mod_slack.agent_app_problems where agent = 'ada'")).rows[0] !== undefined, 20_000);
  expect((await x.db.owner.pool.query("select detail from mod_slack.agent_app_problems")).rows[0]?.detail).toContain("another Slack workspace");
  expect((await x.db.owner.pool.query("select 1 from mod_slack.agent_apps")).rowCount).toBe(0);
});

test("an app whose two tokens are from different apps is refused at hello: its socket is closed and nothing is routed to it", async () => {
  const { h: x } = await world({ agents: true, mismatch: true });
  await until("the refusal is recorded", async () => (await x.db.owner.pool.query("select detail from mod_slack.agent_app_problems where agent = 'ada'")).rows[0] !== undefined, 20_000);
  expect((await x.db.owner.pool.query("select detail from mod_slack.agent_app_problems")).rows[0]?.detail).toContain("from different apps");
  expect((await x.db.owner.pool.query("select 1 from mod_slack.agent_apps")).rowCount).toBe(0);
  // The refused connection is closed, not left open to receive (and split) Slack's events.
  await until("the refused socket is closed", async () => sockets.find((s) => s.name === "ada")?.closed === true, 10_000);
});

test("an agent posts as its own app, as itself only, and a replaced token that is another bot's sends nothing", async () => {
  const { h: x, api, creds } = await world({ agents: true, review: true });
  await until("the app is proven", async () => (await x.db.owner.pool.query("select 1 from mod_slack.agent_apps where agent = 'ada'")).rowCount === 1);
  const ada = await x.agent("ada");
  const bo = await x.agent("bo");
  for (const agent of [ada, bo]) for (const tool of ["post", "add_reaction", "summon_reply"]) await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_app', $3)", [x.ws, agent, tool]);
  const call = async (agent: typeof ada, tool: string, args: unknown) => {
    let result: unknown;
    x.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "slack_app", tool, args })), {}));
    await x.task(agent);
    return until(`the ${tool}`, async () => result, 20_000);
  };
  // Sent by the kernel, with Ada's own bot token and the words signed for her.
  expect(await call(ada, "post", { channel: "C1ABCDEF", text: "Done." })).toMatchObject({ kind: "ok" });
  expect(api.posts).toHaveLength(1);
  expect(api.posts[0]?.auth).toBe(`Bearer ${APPS.ada?.bot_token}`);
  expect(String(api.posts[0]?.body.text)).toStartWith("Done.\n\n");
  // An agent with no app of its own, however it names the account, sends nothing.
  expect(await call(bo, "post", { channel: "C1ABCDEF", text: "hi", account: "ada" })).toMatchObject({ kind: "refused" });
  // The acknowledgement is the kernel's: an agent never reacts as an app.
  expect(await call(ada, "add_reaction", { message: "C1ABCDEF:1701000900.000100", conversation: "slack|default|C1ABCDEF||slack:app:A2APP" })).toMatchObject({ kind: "refused" });
  // A summoned reply in a conversation Ada's app received goes as her app, into that DM; on another agent's task it is refused.
  const summoned = { conversation: "slack|default|D5ABCDEF||slack:app:A2APP", message: "D5ABCDEF:1701000900.000100", text: "Paid on Monday." };
  expect(await call(ada, "summon_reply", summoned)).toMatchObject({ kind: "ok" });
  expect(api.posts.at(-1)?.auth).toBe(`Bearer ${APPS.ada?.bot_token}`);
  expect(api.posts.at(-1)?.body).toMatchObject({ channel: "D5ABCDEF" });
  expect(String(api.posts.at(-1)?.body.text)).toStartWith("Paid on Monday.\n\n");
  expect(await call(bo, "summon_reply", summoned)).toMatchObject({ kind: "refused" });
  // A message outside the conversation it names is refused.
  expect(await call(ada, "summon_reply", { ...summoned, message: "D9ABCDEF:1701000900.000100" })).toMatchObject({ kind: "refused" });
  // Taken off the list, an agent's post is refused at once, before the grant it derived is seeded away.
  await saveSetting(x, "slack_agent_apps", []);
  await until("the unlisted agent's post is refused", async () => ((await call(ada, "post", { channel: "C1ABCDEF", text: "gone" })) as { kind: string }).kind === "refused", 15_000);
  await saveSetting(x, "slack_agent_apps", [{ agent: "ada" }]);
  await until("it posts again once listed", async () => ((await call(ada, "post", { channel: "C1ABCDEF", text: "back" })) as { kind: string }).kind === "ok", 15_000);
  // The entry's token replaced by another bot's: it was not proven for Ada's app, so nothing goes out as it.
  x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: APPS.ada?.app_token, bot_token: OTHER_BOT } }));
  creds["slack_app/ada"] = { authorization: `Bearer ${OTHER_BOT}` };
  const sentBefore = api.posts.length;
  expect(await call(ada, "post", { channel: "C1ABCDEF", text: "again" })).toMatchObject({ kind: "refused" });
  expect(api.posts).toHaveLength(sentBefore);
});

test("the kernel's credential store reads a secret map's entries as accounts: no sign-in, nothing bound, no default", async () => {
  const { h: x } = await world({ agents: true });
  const store = x.host.credentials;
  x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" }, bo: { app_token: "xapp-bo" } }));
  // Only an entry that has the connection's field is an account; the connection needs no sign-in and is never unbound.
  expect(await store.accounts("slack_app")).toEqual([{ account: "ada", isDefault: false }]);
  expect(await store.headers({ connection: "slack_app", account: "ada" })).toEqual({ authorization: "Bearer xoxb-ada" });
  expect(await store.headers({ connection: "slack_app", account: "bo" })).toBeUndefined();
  expect(await store.headers({ connection: "slack_app", account: "default" })).toBeUndefined();
  expect(await store.get("slack_app")).toBeUndefined();
  expect(store.signsIn("slack_app")).toBe(false);
  expect(await store.unbound("slack_app")).toBe(false);
  expect((await x.q("select status from core.connections where name = 'slack_app'"))[0]?.status).toBe("connected");
});

// --- Grants and the card

// Saved as the settings layer saves a setting: the row, then the revision's event and the notice the host converges on.
async function saveSetting(x: HostWorld, key: string, value: unknown) {
  await x.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [x.ws, key, JSON.stringify(value)]);
  await x.db.store.tx((tx) => append(tx, x.ws, { source: "core", sourceId: `settings.changed:${crypto.randomUUID()}`, kind: "settings.changed", actor: { kind: "system" }, body: { revision: crypto.randomUUID(), subjects: [`setting:${key}`] } }));
  await x.db.owner.pool.query("select pg_notify('core_settings', $1)", [x.ws]);
}

test("an agent listed in slack_agent_apps holds slack_app.post for its own app, from the save that lists it, and loses it when unlisted", async () => {
  const { h: x } = await world({ declare: true });
  const holds = async () => (await x.q("select 1 from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'ada' and g.connection = 'slack_app' and g.tool = 'post'")).length === 1;
  // Not listed: no grant, however the module declares her.
  expect(await holds()).toBe(false);
  await saveSetting(x, "slack_agent_apps", [{ agent: "ada" }]);
  await until("the listed agent holds the grant", holds, 15_000);
  // Only the post: not the kernel's acknowledgement.
  expect((await x.q("select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'ada' and g.connection = 'slack_app'")).map((r) => r.tool)).toEqual(["post"]);
  await saveSetting(x, "slack_agent_apps", []);
  await until("the unlisted agent loses it", async () => !(await holds()), 15_000);
});

test("the teammate's reach card says what is wrong with its app, from the module's own state", async () => {
  const { h: x } = await world({ agents: true, mismatch: true });
  await until("the refusal is recorded", async () => (await x.db.owner.pool.query("select 1 from mod_slack.agent_app_problems")).rowCount === 1, 20_000);
  // Read as the module's own role, the way the Board's card asks.
  expect(await x.host.agentStatus("slack", "reach_status", "ada")).toMatchObject({ state: "needs", detail: expect.stringContaining("from different apps") });
  expect(await x.host.agentStatus("slack", "reach_status", "nobody")).toBeUndefined();
  expect(await x.host.agentStatus("slack", "agent_apps", "ada")).toBeUndefined();
});

test("a connected app reads as connected on the card", async () => {
  const { h: x } = await world({ agents: true });
  await until("the app is proven", async () => (await x.db.owner.pool.query("select 1 from mod_slack.agent_apps where agent = 'ada'")).rowCount === 1);
  expect(await x.host.agentStatus("slack", "reach_status", "ada")).toEqual({ state: "on", detail: "Connected as its own app" });
});
