import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { append } from "../../../src/events/index.ts";
import { netPolicy } from "../../../src/modhost/index.ts";
import { accountsSynced, hostWorld, type HostWorld } from "../../../test/modhost-world.ts";
import { until } from "../../../test/until.ts";
import { CLAIM, RENEW } from "../src/socket.ts";
import envelopes from "./tapes/envelopes.json" with { type: "json" };

// Slack's Socket Mode through the real module host, the kernel's lease and push, and the real worker, against a fake Slack:
// its Web API (`apps.connections.open`, the checks and the reaction) and a websocket server speaking Slack's frames.
const TEAM = "T1";
const ACCOUNT = "default";
// An agent's own app, as Slack knows it: the app, its bot and its workspace. Tokens are built, never written whole: a literal of
// the shape is what the repo's secret scans look for.
// ada is a sound app; fox's bot is in another workspace; mia's two tokens are from different apps.
type App = { app_id: string; bot_id: string; bot_user: string; app_token: string; bot_token: string };
const appOf = (name: string, app_id: string, bot_id: string, bot_user: string): App => ({ app_id, bot_id, bot_user, app_token: ["xapp", "1", app_id, "1234567890", `${name}0123456789abcdef`].join("-"), bot_token: ["xoxb", "1111", "2222", `${name}0123456789abcdef0123`].join("-") });
const APPS: Record<string, App> = { ada: appOf("ada", "A2APP", "BADA", "UADABOT"), fox: appOf("fox", "A3FOX", "BFOX", "UFOXBOT"), mia: appOf("mia", "A4MIA", "BMIA", "UMIABOT") };
const OTHER_BOT = ["xoxb", "3333", "4444", "other0123456789abcdef0123"].join("-");
const APP_TOKEN = ["xapp", "1", "A0123456789", "1234567890", "abcdef0123456789abcdef"].join("-");

// The fake websocket: every socket gets Slack's hello; the acks the module sends are recorded with what the event log
// held when each arrived, so "acked after stored" is something the test can read. Each group's world owns one (its own server, sockets and
// acks): a closed world's reconnect, or a connection still being upgraded when it closed, can only land in its own, never in the
// next test's. `SLACK_SOCKET_TRACE=1` prints every frame, ack and connection with the time, so a failure in CI explains itself.
type Ack = { envelope_id: string; stored: string[] };
type Sock = { name: string; closed: boolean; send(data: string): void; close(code?: number): void };
const hello = (name: string) => ({ type: "hello", num_connections: 1, connection_info: { app_id: name === "instance" ? "A1" : (APPS[name]?.app_id ?? "A?") } });
const t0 = Date.now();
const trace = (world: number, what: string) => void (process.env.SLACK_SOCKET_TRACE && console.error(`[socket-test +${Date.now() - t0}ms world ${world}] ${what}`));
let worlds = 0;
function fakeVendor() {
  const id = ++worlds;
  const sockets: Sock[] = [];
  const acks: Ack[] = [];
  const state = { onAck: async (_id: string): Promise<string[]> => [] };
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
// The running group's: reassigned by every `world()`, so the tests read the current world's sockets and acks.
let sockets: Sock[] = [];
let acks: Ack[] = [];
let vendor: Vendor | undefined;

let h: HostWorld | undefined;
async function closeWorld() {
  await h?.close();
  h = undefined;
  // Stopped after the core: nothing of this world can open a connection to a server that is gone.
  vendor?.stop();
  vendor = undefined;
  sockets = [];
  acks = [];
}


type Api = { opened: { auth: string | undefined; method: string }[]; reactions: { auth: string | undefined; body: unknown }[]; posts: { auth: string | undefined; body: Record<string, unknown> }[]; files: { auth: string | undefined; path: string }[]; fileDelayMs?: number };
const reply = (v: unknown) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(v)) });

// What Slack answers for a conversation, by who asks: the owner's sign-in reads every channel but C9; the bot reads only its own DMs
// (D0 with the owner, D6 with a coworker the owner is not in, which the owner's sign-in is refused).
function conversation(auth: string | undefined, channel: string | null) {
  const bot = auth === "Bearer xoxb-bot-token";
  if (channel === "D0" && bot) return { ok: true, channel: { id: "D0", is_im: true, user: "UOWNER" } };
  if (channel === "D6" && bot) return { ok: true, channel: { id: "D6", is_im: true, user: "U7PERSON" } };
  if (bot || channel === "C9" || channel === "D6") return { ok: false, error: "channel_not_found" };
  // Slack names the other person of a DM: for the owner it is the bot.
  return channel === "D0" ? { ok: true, channel: { id: "D0", is_im: true, user: "UBOT" } } : { ok: true, channel: { id: channel } };
}

// `declare` names a module agent (an agent is granted by its module's declarations); `agents` lists a sound app of its own for ada
// and two broken ones: fox's bot is in another workspace, mia's two tokens are from different apps.
async function world(o: { agents?: boolean; declare?: string; review?: boolean } = {}) {
  const fake = fakeVendor();
  vendor = fake;
  sockets = fake.sockets;
  acks = fake.acks;
  const official = mkdtempSync(join(tmpdir(), "ahq-slack-sock-"));
  cpSync(new URL("..", import.meta.url).pathname, join(official, "slack"), { recursive: true, filter: (from) => !from.includes("/slack/test") });
  if (o.declare) {
    const file = join(official, "slack", "manifest.yaml");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nagents:\n  ${o.declare}:\n    name: Dee\n    description: A test teammate with a Slack app of her own.\n    model: role:default\n`);
    mkdirSync(join(official, "slack", "agents", o.declare), { recursive: true });
    writeFileSync(join(official, "slack", "agents", o.declare, "AGENTS.md"), "You are Dee.\n");
  }
  const api: Api = { opened: [], reactions: [], posts: [], files: [] };
  const appByBot = (auth: string | undefined) => Object.entries(APPS).find(([, a]) => auth === `Bearer ${a.bot_token}`);
  const appByBotId = (id: string | null) => Object.values(APPS).find((a) => a.bot_id === id);
  const net = {
    ...netPolicy({ allow: [`127.0.0.1:${fake.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }),
    request: async (url: URL, r: { method: string; headers: Record<string, string>; body?: Buffer; timeoutMs?: number; signal?: AbortSignal }) => {
      const auth = r.headers["authorization"];
      if (url.hostname === "files.slack.com") {
        api.files.push({ auth, path: url.pathname });
        if (url.pathname.includes("/colleague.png") && auth !== `Bearer ${APPS.ada?.bot_token}`) return { status: 403, headers: {}, body: Buffer.from("forbidden") };
        if (url.pathname.includes("/denied.png")) return { status: 403, headers: {}, body: Buffer.from("forbidden") };
        if (api.fileDelayMs && url.pathname.includes("/slow.png")) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, api.fileDelayMs);
            let cut: ReturnType<typeof setTimeout> | undefined;
            if (r.timeoutMs !== undefined) {
              cut = setTimeout(() => {
                clearTimeout(timer);
                reject(new Error("the request ran past the call's deadline"));
              }, r.timeoutMs);
            }
            r.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              if (cut) clearTimeout(cut);
              reject(new Error("the call ended"));
            }, { once: true });
          });
        }
        return { status: 200, headers: {}, body: Buffer.from(`bytes of ${url.pathname}`) };
      }
      if (url.hostname !== "slack.com") throw new Error(`no fake for ${url.hostname}`);
      const app = appByBot(auth);
      if (url.pathname === "/api/auth.test" && auth === `Bearer ${OTHER_BOT}`) return reply({ ok: true, team_id: TEAM, user_id: "UOTHERBOT", user: "other", bot_id: "BOTHER" });
      if (url.pathname === "/api/auth.test" && app) return reply({ ok: true, team_id: app[0] === "fox" ? "T9" : TEAM, user_id: app[1].bot_user, user: app[0], bot_id: app[1].bot_id });
      if (url.pathname === "/api/bots.info") {
        const bot = appByBotId(url.searchParams.get("bot"));
        return reply({ ok: true, bot: { app_id: bot ? (bot === APPS.mia ? "A9MISMATCH" : bot.app_id) : "A1" } });
      }
      if (url.pathname === "/api/auth.test") return reply(["Bearer xoxb-bot-token", "Bearer user-token"].includes(auth ?? "") ? { ok: true, team_id: TEAM, url: "https://acme.slack.com/", user_id: auth === "Bearer xoxb-bot-token" ? "UBOT" : "UOWNER", bot_id: "BINST" } : { ok: false, error: "invalid_auth" });
      if (url.pathname === "/api/apps.connections.open") {
        api.opened.push({ auth, method: r.method });
        const link = auth === `Bearer ${APP_TOKEN}` ? "instance" : Object.entries(APPS).find(([, a]) => auth === `Bearer ${a.app_token}`)?.[0];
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
        if (app) return reply({ ok: true, channel: { id: channel, is_im: true, user: "UOWNER" } });
        return reply(conversation(auth, channel));
      }
      // The scope list an account's reconcile asks for: no conversations.
      return reply({ ok: true, channels: [], response_metadata: { next_cursor: "" } });
    },
  };
  // What the kernel's credential store answers for the connections (the test host answers from this map; the real store's reading of
  // the secret map has its own test below).
  const creds: Record<string, Record<string, string>> = { [`slack/${ACCOUNT}`]: { authorization: "Bearer user-token" }, "slack_bot/default": { authorization: "Bearer xoxb-bot-token" }, [`slack_user/${ACCOUNT}`]: { authorization: "Bearer user-token" } };
  if (o.agents) for (const [name, a] of Object.entries(APPS)) creds[`slack_app/${name}`] = { authorization: `Bearer ${a.bot_token}` };
  h = await hostWorld({ dirs: { official }, net, http: true, ...(o.review ? { review: async () => ({ decision: "approve" as const, reason: "test" }) } : {}), credentials: creds });
  h.vault.put("secrets/slack/slack_live_bot_token", "xoxb-bot-token");
  h.vault.put("secrets/slack/slack_live_app_token", APP_TOKEN);
  expect((await h.q("select state, why from core.modules where name = 'slack'"))[0]).toMatchObject({ state: "loaded" });
  await h.db.owner.pool.query("update core.connections set status = 'connected', bulk_ingest = (name = 'slack') where workspace_id = $1 and name in ('slack', 'slack_bot', 'slack_user')", [h.ws]);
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
  fake.state.onAck = async () => (await world.q("select source_id from events.log where source = 'slack' and kind in ('message', 'slack.command')")).map((e) => String(e.source_id));
  if (o.agents) {
    // The agents' own apps: listed in the setting, their two tokens in the secret of the same name.
    for (const name of Object.keys(APPS)) await world.agent(name);
    await world.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'slack_agent_apps', $2)", [world.ws, JSON.stringify(Object.keys(APPS).map((agent) => ({ agent })))]);
    world.vault.put("secrets/slack/slack_agent_apps", JSON.stringify(Object.fromEntries(Object.entries(APPS).map(([name, a]) => [name, { app_token: a.app_token, bot_token: a.bot_token }]))));
  }
  // The lease keeper takes the account's lease and starts its listen.
  await until("the socket is open", async () => (await world.core.sources?.keep(), sockets.some((s) => s.name === "instance") && (!o.agents || sockets.some((s) => s.name === "ada"))), 15_000);
  return { h: world, api, creds };
}

// A connection by name, the newest first: a reconnect replaces it.
const sendTo = (name: string, frame: unknown) => sockets.findLast((s) => s.name === name)?.send(JSON.stringify(frame));
const message = (ts: string, text: string, user = "U2", channel = "C1") => ({ type: "event_callback", team_id: TEAM, event_id: `Ev${ts}`, event: { type: "message", channel, channel_type: "channel", user, ts, text: user === "UOWNER" ? text : `<@UOWNER> ${text}` } });
const logged = (x: HostWorld, kind: string, like = "%") => x.q("select source_id, kind, body from events.log where source = 'slack' and kind = $1 and source_id like $2 order by position", [kind, like]);
const claim = async (x: HostWorld, message: string) => (await x.q("select state, conversation, reacted_at is not null as reacted from core.summon_claims where message = $1", [message]))[0];
const pair = async (x: HostWorld, name: string) => {
  const minted = await x.host.pairing.mint("slack");
  if (!("expires_at" in minted)) throw new Error(minted.why);
  sendTo(name, { type: "events_api", envelope_id: "pair", payload: { type: "event_callback", team_id: TEAM, event_id: "EvPair", event: { type: "message", channel: "D0", channel_type: "im", user: "UOWNER", text: minted.code, ts: "1701000100.000100" } } });
  await until("the owner is paired", async () => (await x.q("select identity from core.connection_owners where connection = 'slack'"))[0]?.identity === "UOWNER");
  expect(JSON.stringify(await x.q("select body from events.log where source = 'slack'"))).not.toContain(minted.code);
};
// Saved as the settings layer saves a setting: the row, then the revision's event and the notice the host converges on.
async function saveSetting(x: HostWorld, key: string, value: unknown) {
  await x.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [x.ws, key, JSON.stringify(value)]);
  await x.db.store.tx((tx) => append(tx, x.ws, { source: "core", sourceId: `settings.changed:${crypto.randomUUID()}`, kind: "settings.changed", actor: { kind: "system" }, body: { revision: crypto.randomUUID(), subjects: [`setting:${key}`] } }));
  await x.db.owner.pool.query("select pg_notify('core_settings', $1)", [x.ws]);
}

// One world for the instance's own socket: every test owns its channel, message ids and envelope ids.
describe("the instance's socket", () => {
  let x: HostWorld;
  let api: Api;
  beforeAll(async () => {
    ({ h: x, api } = await world({ declare: "dee" }));
    const ada = await x.agent("ada");
    // Ada offers a conversation service to anyone, so a coworker who summons her is admitted to it.
    await x.q("insert into core.offers (workspace_id, agent_id, offer, version, module, when_, to_, brief, gate, context) values ($1, $2, 'help', 1, 'test', 'addressed', 'anyone', 'Help them.', 'none', 'conversation')", [x.ws, ada]);
    // With the owner paired, a channel message naming them is Intake's (nobody is the owner before: neither copy is attested).
    await pair(x, "instance");
  });
  afterAll(closeWorld);

  test("an envelope is stored, then acked; the same message redelivered under a new envelope is stored once", async () => {
    // The app-level token opens the socket (a POST), and its address never reaches the log.
    expect(api.opened[0]).toEqual({ auth: `Bearer ${APP_TOKEN}`, method: "POST" });
    sendTo("instance", { type: "events_api", envelope_id: "env-1", accepts_response_payload: false, payload: message("1701000300.000100", "hello team") });
    await until("the first envelope is acked", async () => acks.some((a) => a.envelope_id === "env-1"));
    // The row was in the event log when the ack arrived.
    expect(acks.find((a) => a.envelope_id === "env-1")?.stored).toContain("T1/C1:1701000300.000100/");
    expect((await logged(x, "message")).map((e) => e.source_id)).toEqual(["T1/C1:1701000300.000100/"]);
    // Slack redelivers an envelope it saw no ack for (a new envelope id, a retry): acked again, stored once.
    sendTo("instance", { type: "events_api", envelope_id: "env-2", retry_attempt: 1, retry_reason: "timeout", payload: message("1701000300.000100", "hello team") });
    sendTo("instance", { type: "events_api", envelope_id: "env-1", payload: message("1701000300.000100", "hello team") });
    await until("both redeliveries are acked", async () => acks.filter((a) => ["env-1", "env-2"].includes(a.envelope_id)).length === 3);
    expect(await logged(x, "message", "%C1:1701000300.000100/")).toHaveLength(1);
    expect(JSON.stringify(await x.q("select * from events.log where source = 'slack'"))).not.toContain("secret-ticket");
  });

  test("another workspace's payload is refused for good: nothing is stored, and it is acked so Slack stops retrying", async () => {
    sendTo("instance", { type: "events_api", envelope_id: "foreign", payload: { ...message("1701000600.000100", "not ours"), team_id: "T9" } });
    await until("the foreign payload is acked", async () => acks.some((a) => a.envelope_id === "foreign"));
    expect(await logged(x, "message", "%1701000600.000100")).toEqual([]);
  });

  test("a file_share message stages its files before the push, and one over 10 MB is omitted", async () => {
    const ts = "1701000650.000100";
    const files = [
      { id: "F1", name: "shot.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T1-F1/shot.png" },
      { id: "F2", name: "huge.mov", mimetype: "video/quicktime", size: 10 * 1024 * 1024 + 1, url_private: "https://files.slack.com/files-pri/T1-F2/huge.mov" },
    ];
    // A DM so the event is needed with bulk ingest off (and to prove an empty caption is not dropped).
    sendTo("instance", { type: "events_api", envelope_id: "file-share", payload: { type: "event_callback", team_id: TEAM, event_id: "EvFile", event: { type: "message", subtype: "file_share", channel: "D0", channel_type: "im", user: "U2", ts, text: "", files } } });
    await until("the file delivery is acked", async () => acks.some((a) => a.envelope_id === "file-share"));
    // The file was fetched with the signed-in account and staged under its deterministic key; the over-10 MB one was never fetched.
    expect(api.files).toEqual([{ auth: "Bearer user-token", path: "/files-pri/T1-F1/shot.png" }]);
    expect(await x.q("select key, name, mime, convert_from(bytes, 'UTF8') as text from core.staged_files order by key")).toEqual([
      { key: `slack:D0:${ts}:F1`, name: "shot.png", mime: "image/png", text: "bytes of /files-pri/T1-F1/shot.png" },
    ]);
    const [row] = await logged(x, "message", `%D0:${ts}/`);
    expect(row?.body).toMatchObject({
      id: `D0:${ts}`,
      text: "shot.png\nhuge.mov",
      data: { files: [{ key: `slack:D0:${ts}:F1`, name: "shot.png" }, { name: "huge.mov", why: "over 10 MB, the most a task can hold" }] },
    });
  });

  test("a slow file download is bounded and does not hold later socket messages", async () => {
    api.fileDelayMs = 10_000;
    try {
      const ts = "1701000660.000100";
      sendTo("instance", {
        type: "events_api",
        envelope_id: "slow-file",
        payload: {
          type: "event_callback",
          team_id: TEAM,
          event_id: "EvSlowFile",
          event: { type: "message", subtype: "file_share", channel: "D1", channel_type: "im", user: "U2", ts, text: "", files: [{ id: "F9", name: "slow.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T1-F9/slow.png" }] },
        },
      });
      sendTo("instance", { type: "events_api", envelope_id: "after-slow", payload: message("1701000661.000100", "after the slow file") });
      await until("both envelopes are acked", async () => acks.some((a) => a.envelope_id === "slow-file") && acks.some((a) => a.envelope_id === "after-slow"), 10_000);
      const [row] = await logged(x, "message", `%D1:${ts}/`);
      expect(row?.body).toMatchObject({ data: { files: [{ name: "slow.png", why: "couldn't be downloaded from Slack in time" }] } });
      expect(acks.find((a) => a.envelope_id === "slow-file")?.stored).toContain(`T1/D1:${ts}/`);
      expect((await logged(x, "message", "%1701000661.000100%")).length).toBe(1);
    } finally {
      api.fileDelayMs = 0;
    }
  });

  test("summons: the owner's cc is reacted to as the owner, a conversation the source cannot read is released, and the bot reacts in a DM the owner is not in", async () => {
    await pair(x, "instance");
    // The owner's cc: reacted to with 👀 as the owner's own sign-in (a kernel receipt), and the summons is filed.
    sendTo("instance", { type: "events_api", envelope_id: "cc", payload: message("1701000700.000100", "cc Ada can you check the invoice", "UOWNER") });
    await until("the reaction is sent", async () => api.reactions.length === 1, 20_000);
    expect(api.reactions[0]).toEqual({ auth: "Bearer user-token", body: { channel: "C1", timestamp: "1701000700.000100", name: "eyes" } });
    await until("the summons is filed", async () => (await claim(x, "C1:1701000700.000100"))?.state === "filed", 20_000);
    expect(await claim(x, "C1:1701000700.000100")).toMatchObject({ reacted: true });
    // A conversation the source cannot read is excluded: no reaction, no task.
    sendTo("instance", { type: "events_api", envelope_id: "cc-hidden", payload: message("1701000710.000100", "cc Ada can you check the invoice", "UOWNER", "C9") });
    await until("the summons is released", async () => (await claim(x, "C9:1701000710.000100"))?.state === "released", 20_000);
    expect(api.reactions).toHaveLength(1);
    // Only the bot sees this DM: the owner's sign-in is refused it, as for a coworker's own chat with the bot.
    sendTo("instance", { type: "events_api", envelope_id: "dm", payload: { type: "event_callback", team_id: TEAM, event_id: "EvDm", authorizations: [{ is_bot: true, user_id: "UBOT" }], event: { type: "message", channel: "D6", channel_type: "im", user: "U7PERSON", ts: "1701000800.000100", text: "cc Ada can you look at this" } } });
    await until("the bot reacts", async () => api.reactions.length === 2, 20_000);
    expect(api.reactions[1]).toEqual({ auth: "Bearer xoxb-bot-token", body: { channel: "D6", timestamp: "1701000800.000100", name: "eyes" } });
    await until("the summons is filed", async () => (await claim(x, "D6:1701000800.000100"))?.state === "filed", 20_000);
  });

  test("an agent listed in slack_agent_apps holds slack_app.post for its own app, from the save that lists it, and loses it when unlisted", async () => {
    const holds = async () => (await x.q("select 1 from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'dee' and g.connection = 'slack_app' and g.tool = 'post'")).length === 1;
    // Not listed: no grant, however the module declares her.
    expect(await holds()).toBe(false);
    await saveSetting(x, "slack_agent_apps", [{ agent: "dee" }]);
    await until("the listed agent holds the grant", holds, 15_000);
    // Only the post: not the kernel's acknowledgement.
    expect((await x.q("select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'dee' and g.connection = 'slack_app'")).map((r) => r.tool)).toEqual(["post"]);
    await saveSetting(x, "slack_agent_apps", []);
    await until("the unlisted agent loses it", async () => !(await holds()), 15_000);
  });

  test("Slack's disconnect and a dropped socket each open a new connection with a new address", async () => {
    const before = api.opened.length;
    const first = sockets.filter((s) => s.name === "instance").length;
    // A routine refresh: Slack says so, then closes.
    sendTo("instance", { type: "disconnect", reason: "refresh_requested" });
    sockets.findLast((s) => s.name === "instance")?.close(1000);
    await until("a second connection is opened", async () => sockets.filter((s) => s.name === "instance").length === first + 1 && api.opened.length === before + 1, 15_000);
    sendTo("instance", { type: "events_api", envelope_id: "after-refresh", payload: message("1701000400.000100", "after the refresh") });
    await until("the new connection delivers", async () => acks.some((a) => a.envelope_id === "after-refresh"));
    // An error: the socket drops with no word from Slack.
    sockets.findLast((s) => s.name === "instance")?.close(1011);
    await until("a third connection is opened", async () => sockets.filter((s) => s.name === "instance").length === first + 2 && api.opened.length === before + 2, 15_000);
    sendTo("instance", { type: "events_api", envelope_id: "after-drop", payload: message("1701000500.000100", "after the drop") });
    await until("the third connection delivers", async () => acks.some((a) => a.envelope_id === "after-drop"));
    expect((await logged(x, "message", "%17010004%")).map((e) => e.source_id)).toEqual(["T1/C1:1701000400.000100/"]);
    expect((await logged(x, "message", "%17010005%")).map((e) => e.source_id)).toEqual(["T1/C1:1701000500.000100/"]);
  });

  // Last: it ages the holder's beat, so the account's own listen can no longer renew its claim.
  test("only one sign-in holds the app's socket: a second claims nothing until the holder's beat is old, and deliveries bind to the holder", async () => {
    const q = (sql: string, params: unknown[] = []) => x.db.owner.pool.query(sql, params);
    // The listen of the first account holds the claim; a second account of the same workspace gets none.
    expect((await q("select account from mod_slack.socket_holder")).rows).toEqual([{ account: ACCOUNT }]);
    await q("insert into mod_slack.teams (account, team) values ('second', $1), ('elsewhere', 'T2')", [TEAM]);
    expect((await q(CLAIM, [TEAM, "second"])).rowCount).toBe(0);
    expect((await q(CLAIM, [TEAM, ACCOUNT])).rowCount).toBe(1);
    // A renewal is a compare-and-swap on the beat this listen wrote: a later claim of the same account (a restarted listen) fences the stale one.
    const first = (await q(CLAIM, [TEAM, ACCOUNT])).rows[0]?.beat as string;
    const renewed = (await q(RENEW, [TEAM, ACCOUNT, first])).rows[0]?.beat as string;
    expect(renewed).toBeTruthy();
    const restarted = (await q(CLAIM, [TEAM, ACCOUNT])).rows[0]?.beat as string;
    expect((await q(RENEW, [TEAM, ACCOUNT, renewed])).rowCount).toBe(0);
    expect((await q(RENEW, [TEAM, ACCOUNT, restarted])).rowCount).toBe(1);
    await q("update mod_slack.socket_holder set beat_at = now() - interval '5 minutes'");
    // A sign-in to another workspace never takes the bot workspace's socket, however stale the holder.
    expect((await q(CLAIM, [TEAM, "elsewhere"])).rowCount).toBe(0);
    expect((await q(CLAIM, [TEAM, "unknown"])).rowCount).toBe(0);
    await q("update mod_slack.socket_holder set beat_at = now()");
    // A holder that stopped beating is replaced, and the old one no longer holds.
    await q("update mod_slack.socket_holder set beat_at = now() - interval '5 minutes'");
    expect((await q(CLAIM, [TEAM, "second"])).rowCount).toBe(1);
    expect((await q(CLAIM, [TEAM, ACCOUNT])).rowCount).toBe(0);
  });
});

// An agent's own Slack app: one more connection on the same account's listen, under the same claim.
describe("an agent's own Slack app", () => {
  let x: HostWorld;
  let api: Api;
  let creds: Record<string, Record<string, string>>;
  beforeAll(async () => {
    ({ h: x, api, creds } = await world({ agents: true, review: true }));
    // The summons Ada's DMs file run a body that does nothing; the test that scripts her replaces it between settled runs.
    const ada = (await x.q("select id from core.agents where key = 'ada'"))[0]?.id as Awaited<ReturnType<typeof x.agent>>;
    x.bodies.set(ada, async () => ({}));
  });
  afterAll(closeWorld);
  const app = (agent: string) => x.db.owner.pool.query("select app_id, bot_user, state from mod_slack.agent_apps where agent = $1", [agent]).then((r) => r.rows[0]);
  const problem = (agent: string) => x.db.owner.pool.query("select detail from mod_slack.agent_app_problems where agent = $1", [agent]).then((r) => r.rows[0]?.detail as string | undefined);

  test("a sound app is a second connection, proven before anything is routed to it, and reads as connected on the card", async () => {
    expect(sockets.filter((s) => ["ada", "instance"].includes(s.name)).map((s) => s.name).sort()).toEqual(["ada", "instance"]);
    expect(api.opened.map((o) => o.auth)).toEqual(expect.arrayContaining([`Bearer ${APPS.ada?.app_token}`, `Bearer ${APP_TOKEN}`]));
    await until("the app is proven", async () => (await app("ada"))?.state === "connected");
    expect(await app("ada")).toMatchObject({ app_id: "A2APP", bot_user: "UADABOT" });
    expect(await x.host.agentStatus("slack", "reach_status", "ada")).toEqual({ state: "on", detail: "Connected as its own app" });
    expect(await x.host.agentStatus("slack", "reach_status", "nobody")).toBeUndefined();
    expect(await x.host.agentStatus("slack", "agent_apps", "ada")).toBeUndefined();
  });

  test("an app of another workspace, or whose two tokens are from different apps, is never routed to, and the card says why", async () => {
    // Another workspace's bot: refused before anything is routed to it.
    await until("the foreign refusal is recorded", async () => (await problem("fox")) !== undefined, 20_000);
    expect(await problem("fox")).toContain("another Slack workspace");
    expect(await app("fox")).toBeUndefined();
    // Two tokens from different apps: refused at hello, and its socket is closed, not left open to receive (and split) Slack's events.
    await until("the mismatch refusal is recorded", async () => (await problem("mia")) !== undefined, 20_000);
    expect(await problem("mia")).toContain("from different apps");
    expect(await app("mia")).toBeUndefined();
    await until("the refused socket is closed", async () => sockets.find((s) => s.name === "mia")?.closed === true, 10_000);
    // Read as the module's own role, the way the Board's card asks.
    expect(await x.host.agentStatus("slack", "reach_status", "mia")).toMatchObject({ state: "needs", detail: expect.stringContaining("from different apps") });
  });

  test("DMs to an agent's app are that agent's: 👀 and the summons come from its own bot", async () => {
    await pair(x, "instance");
    const dm = { type: "event_callback", team_id: TEAM, event_id: "EvAda", authorizations: [{ is_bot: true, user_id: "UADABOT" }], event: { type: "message", channel: "D5", channel_type: "im", user: "UOWNER", ts: "1701000900.000100", text: "look at the invoice" } };
    sendTo("ada", { type: "events_api", envelope_id: "ada-1", payload: dm });
    await until("Ada's app reacts", async () => api.reactions.length === 1, 20_000);
    expect(api.reactions[0]).toEqual({ auth: `Bearer ${APPS.ada?.bot_token}`, body: { channel: "D5", timestamp: "1701000900.000100", name: "eyes" } });
    await until("the summons is filed", async () => (await claim(x, "D5:1701000900.000100"))?.state === "filed", 20_000);
    expect((await claim(x, "D5:1701000900.000100"))?.conversation).toBe("slack|T1|D5||slack:app:A2APP");
    expect(acks.some((a) => a.envelope_id === "ada-1")).toBe(true);
    // The same message as the owner's own stream sees it (their user event) is the same event, whichever came first.
    sendTo("instance", { type: "events_api", envelope_id: "own-1", payload: { type: "event_callback", team_id: TEAM, event_id: "EvOwn", authorizations: [{ is_bot: false, user_id: "UOWNER" }], event: dm.event } });
    await until("both are acked", async () => acks.some((a) => a.envelope_id === "own-1"));
    expect((await x.q("select source_id from events.log where source = 'slack' and kind = 'message' and source_id like '%D5:%'")).length).toBe(1);
  });

  test("an agent-app DM stages files with the app's own bot identity, and a denied file is an actionable omission", async () => {
    const ts = "1701000950.000100";
    const files = [
      { id: "F7", name: "colleague.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T1-F7/colleague.png" },
      { id: "F8", name: "denied.png", mimetype: "image/png", size: 12, url_private: "https://files.slack.com/files-pri/T1-F8/denied.png" },
    ];
    sendTo("ada", {
      type: "events_api",
      envelope_id: "ada-files",
      payload: { type: "event_callback", team_id: TEAM, event_id: "EvAdaFiles", authorizations: [{ is_bot: true, user_id: "UADABOT" }], event: { type: "message", subtype: "file_share", channel: "D8ABCDEF", channel_type: "im", user: "U7PERSON", ts, text: "", files } },
    });
    await until("the app's file delivery is acked", async () => acks.some((a) => a.envelope_id === "ada-files"), 20_000);
    const asked = api.files.filter((f) => f.path.includes("/T1-F7/") || f.path.includes("/T1-F8/"));
    expect(asked.some((f) => f.path.includes("colleague.png") && f.auth === `Bearer ${APPS.ada?.bot_token}`)).toBe(true);
    expect(asked.some((f) => f.path.includes("colleague.png") && f.auth === "Bearer user-token")).toBe(false);
    const [row] = await logged(x, "message", `%D8ABCDEF:${ts}/`);
    expect(row?.body).toMatchObject({
      data: {
        files: [
          { key: `slack:D8ABCDEF:${ts}:F7`, name: "colleague.png" },
          { name: "denied.png", why: "the app's bot couldn't read it: update the app to grant files:read" },
        ],
      },
    });
  });

  test("an agent posts as its own app, as itself only, and a replaced token that is another bot's sends nothing", async () => {
    const ada = (await x.q("select id from core.agents where key = 'ada'"))[0]?.id as Awaited<ReturnType<typeof x.agent>>;
    const bo = await x.agent("bo");
    for (const agent of [ada, bo]) for (const tool of ["post", "add_reaction", "summon_reply"]) await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_app', $3)", [x.ws, agent, tool]);
    const call = async (agent: typeof ada, tool: string, args: unknown) => {
      let result: unknown;
      x.bodies.set(agent, async (a) => ((result = await a.tool(tool, { connection: "slack_app", tool, args })), {}));
      await x.task(agent);
      return until(`the ${tool}`, async () => result, 20_000);
    };
    // Sent by the kernel, with Ada's own bot token and the words signed for her.
    const posts = api.posts.length;
    expect(await call(ada, "post", { channel: "C1ABCDEF", text: "Done." })).toMatchObject({ kind: "ok" });
    expect(api.posts).toHaveLength(posts + 1);
    expect(api.posts[posts]?.auth).toBe(`Bearer ${APPS.ada?.bot_token}`);
    expect(String(api.posts[posts]?.body.markdown_text)).toStartWith("Done.\n\n");
    // An agent with no app of its own, however it names the account, sends nothing.
    expect(await call(bo, "post", { channel: "C1ABCDEF", text: "hi", account: "ada" })).toMatchObject({ kind: "refused" });
    // The acknowledgement is the kernel's: an agent never reacts as an app.
    expect(await call(ada, "add_reaction", { message: "C1ABCDEF:1701000900.000100", conversation: "slack|default|C1ABCDEF||slack:app:A2APP" })).toMatchObject({ kind: "refused" });
    // A summoned reply in a conversation Ada's app received goes as her app, into that DM; on another agent's task it is refused.
    const summoned = { conversation: "slack|default|D5ABCDEF||slack:app:A2APP", message: "D5ABCDEF:1701000900.000100", text: "Paid on Monday." };
    expect(await call(ada, "summon_reply", summoned)).toMatchObject({ kind: "ok" });
    expect(api.posts.at(-1)?.auth).toBe(`Bearer ${APPS.ada?.bot_token}`);
    expect(api.posts.at(-1)?.body).toMatchObject({ channel: "D5ABCDEF" });
    expect(String(api.posts.at(-1)?.body.markdown_text)).toStartWith("Paid on Monday.\n\n");
    expect(await call(bo, "summon_reply", summoned)).toMatchObject({ kind: "refused" });
    // A message outside the conversation it names is refused.
    expect(await call(ada, "summon_reply", { ...summoned, message: "D9ABCDEF:1701000900.000100" })).toMatchObject({ kind: "refused" });
    // Taken off the list, an agent's post is refused at once, before the grant it derived is seeded away.
    const listed = Object.keys(APPS).map((agent) => ({ agent }));
    await saveSetting(x, "slack_agent_apps", []);
    await until("the unlisted agent's post is refused", async () => ((await call(ada, "post", { channel: "C1ABCDEF", text: "gone" })) as { kind: string }).kind === "refused", 15_000);
    await saveSetting(x, "slack_agent_apps", listed);
    await until("it posts again once listed", async () => ((await call(ada, "post", { channel: "C1ABCDEF", text: "back" })) as { kind: string }).kind === "ok", 15_000);
    // The entry's token replaced by another bot's: it was not proven for Ada's app, so nothing goes out as it.
    x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: APPS.ada?.app_token, bot_token: OTHER_BOT } }));
    creds["slack_app/ada"] = { authorization: `Bearer ${OTHER_BOT}` };
    const sentBefore = api.posts.length;
    expect(await call(ada, "post", { channel: "C1ABCDEF", text: "again" })).toMatchObject({ kind: "refused" });
    expect(api.posts).toHaveLength(sentBefore);
  });

  // Last: it rewrites the secret map the other tests' apps are read from.
  test("the kernel's credential store reads a secret map's entries as accounts: no sign-in, nothing bound, no default", async () => {
    const store = x.host.credentials;
    x.vault.put("secrets/slack/slack_agent_apps", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" }, bo: { app_token: "xapp-bo" } }));
    // Only an entry that has the connection's field is an account; the connection needs no sign-in and is never unbound.
    expect(await store.accounts("slack_app")).toEqual([{ account: "ada", isDefault: false }]);
    expect((await store.headers({ connection: "slack_app", account: "ada" }))?.headers).toEqual({ authorization: "Bearer xoxb-ada" });
    expect(await store.headers({ connection: "slack_app", account: "bo" })).toBeUndefined();
    expect(await store.headers({ connection: "slack_app", account: "default" })).toBeUndefined();
    expect(await store.get("slack_app")).toBeUndefined();
    expect(store.signsIn("slack_app")).toBe(false);
    expect(await store.unbound("slack_app")).toBe(false);
    expect((await x.q("select status from core.connections where name = 'slack_app'"))[0]?.status).toBe("connected");
  });
});
