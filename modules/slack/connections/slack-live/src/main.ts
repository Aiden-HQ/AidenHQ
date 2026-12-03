// slack-live: the instance's Slack app. The ONE Socket Mode consumer for its app token (two consumers split the events):
// live events sent to the kernel's event log (batches from a durable outbox), every event teed to src_slack with a
// gap sync, and the owner's own messages in their command channel sent to the kernel as owner chat. It is a transport of the
// owner's router (owner-channel): the kernel sends it one owner message at a time as a Slack DM (POST /transport/send,
// send.ts). slack_post is the write kind slack.post (post.ts, the executor). No control-plane key.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import pino from "pino";
import { admit, bindings, binder, slashCommand } from "./bind.js";
import { healthBody } from "./health.js";
import { buildServer } from "./mcp.js";
import { memoryWriter } from "./memory.js";
import { BOT_ENTRY, type Route, type SourceEvent } from "./map.js";
import { once } from "./once.js";
import { ScopeUnproven, appIdOf, identity, namer, proveApp, readTokens, reach, slackWeb } from "./reach.js";
import { poster } from "./post.js";
import { handleEnvelope, startSocket, type Listener } from "./socket.js";
import { slackEvents } from "./events-http.js";
import { restartOnNewToken, savedBotToken } from "./bot-token.js";
import { createPairing, handlePairingDm } from "./pair.js";
import { openStore } from "./store.js";
import { postMessage, transportSend, type SlackConfig } from "./send.js";
import { pressHandler } from "./buttons.js";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";
import { serveExecutor } from "@aidenhq/sdk/executor";
import { drainLoop, flushEvents, kernelEvents } from "@aidenhq/sdk/event-send";
import { SourceStore } from "@aidenhq/sdk/source-store";
import { primaryTeam, reconcileSince, replayQueue, slackApi as relayApi, slackTee, startGapSync, type Workspaces } from "./sources.js";
import { attest, postedByAgent, relayWrites, summon, SummonError } from "./summon.js";
import { AppError, apps as appsOf, type Part } from "./apps.js";
import { adoptLegacy } from "./installs.js";
import { ownerReader, relayNotice, workspacesReader } from "./signin.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "slack-live" }, redact: ["authorization", "*.authorization", "token", "*.token", "config_token"] });
const jwks = kernelJwks();
const kernelUrl = (process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130").replace(/\/$/, "");
// Secrets come from NAME_FILE (a compose secret) or NAME.
const env = (name: string): string => {
  const file = process.env[`${name}_FILE`];
  return (file ? readFileSync(file, "utf8") : (process.env[name] ?? "")).trim();
};

const port = Number(process.env.PORT ?? 8089);
// The `slack` connection's own key: the kernel presents it on /reconcile (its gap replay), as it does on every call to a connection.
const connectionKey = env("SLACK_SERVICE_KEY");
const inboundToken = env("MCP_BEARER_TOKEN");
if (!inboundToken) throw new Error("MCP_BEARER_TOKEN(_FILE) is required");
// `token`: the channel routes (/v1/channel/*) take only the module's own token; everything else, the connection's key.
const kernel = async (path: string, body: unknown, token = inboundToken) => {
  const res = await fetch(`${kernelUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status}`);
  return res.json() as Promise<any>;
};
const kernelGet = async (path: string) => {
  const res = await fetch(`${kernelUrl}${path}`, { headers: { authorization: `Bearer ${inboundToken}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json() as Promise<any>;
};
const store = openStore(process.env.SLACK_LIVE_DB ?? "/data/slack-live.sqlite");
// The paired owner (the board mints the code, the owner DMs it) is the owner, and that DM is the command channel.
const pairing = createPairing(store.db);
const pairToken = env("PAIR_TOKEN");
// `slack_events: http` (hosted): Slack posts signed events to /slack/events, no Socket Mode and no app-level token; the bot token comes from
// the hosted Connect (bot-token.ts). `socket` (the default) is the self-hosted way.
const httpEvents = (process.env.SLACK_EVENTS ?? "socket") === "http";
const signingSecret = env("SLACK_SIGNING_SECRET");
// Hosted: the Connect's saved token wins (the watcher compares against the same source); Socket Mode keeps its configured one.
const startedBotToken = httpEvents ? savedBotToken() || env("SLACK_BOT_TOKEN") : env("SLACK_BOT_TOKEN") || savedBotToken();
const cfg: SlackConfig = { botToken: startedBotToken, ownerId: pairing.owner()?.user ?? "", boardUrl: env("BOARD_LAN_URL") };
// The kernel's bearer on /transport/send: this module's own token.
const channelToken = env("CHANNEL_TOKEN");
// slack.post's executor (executor@1): the kernel calls it with the service key; execute only for an approved record.
const post = poster(store, { botToken: cfg.botToken, allowed: new Set((process.env.SLACK_POST_CHANNELS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) });
// slack.bind (bind.ts) shares the executor: the kind says which one.
const bind = binder(store, { get ownerId() { return cfg.ownerId; }, agents: async () => (await kernelGet("/v1/agents")).agents ?? {} });
// The conversation a task was filed for (the kernel, GET /v1/conversations?task=): the link channel_memory is allowed by.
const conversationOf = async (task: string): Promise<{ resource: string; thread: string } | undefined> => {
  const c = await kernelGet(`/v1/conversations?task=${encodeURIComponent(task)}`).catch(() => undefined);
  return c && typeof c.resource === "string" ? { resource: c.resource, thread: String(c.thread ?? "") } : undefined;
};
const memory = memoryWriter(store, conversationOf);
const by = (kind: string) => (kind.endsWith(".bind") ? bind : kind.endsWith(".memory") ? memory : post);
const executor = serveExecutor({ plan: (r) => by(r.kind).plan(r), execute: (r) => by(r.kind).execute(r) }, { key: inboundToken, kernelUrl, log: (msg, f) => log.warn(f ?? {}, msg) });

function authorized(req: IncomingMessage): boolean {
  const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(inboundToken);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

const appToken = env("SLACK_APP_TOKEN");
// The owner's sign-in lives in slack-mcp: whose it is (slack_owner) and the gap sync's reads go through its relay.
const slackMcp = (process.env.SLACK_MCP_URL ?? "http://slack-mcp:8082").replace(/\/$/, "");
const relayKey = env("RELAY_KEY");
const owner = ownerReader(slackMcp, relayKey);
const notice = relayNotice(slackMcp, relayKey);
// The connected workspaces (slack-mcp's), asked fresh by each gap pass. The live tee reuses the last answer for up to 5 minutes,
// and keeps it while slack-mcp can't be asked (a restart), so live events aren't lost meanwhile.
const readWorkspaces = workspacesReader(slackMcp, relayKey);
let known: { at: number; ws: Workspaces } | undefined;
const workspaces = async (maxAgeMs = 0): Promise<Workspaces> => {
  if (known && Date.now() - known.at <= maxAgeMs) return known.ws;
  try {
    known = { at: Date.now(), ws: await readWorkspaces() };
  } catch (err) {
    if (!known || !maxAgeMs) throw err;
  }
  return known.ws;
};
// The instance bot's own identity, and every dedicated agent app (reach.ts): one Socket Mode worker per app, all feeding `forward`.
const botIdentity = identity(cfg.botToken);
// Once the bot's workspace is verified, slack-mcp binds the primary workspace to it (once per change; a failure is retried). With
// no bot, slack-mcp is told so too: it clears the bot flag, and the last workspace isn't held as the bot's forever.
let primarySent: string | undefined;
const retryIdentity = () => void botIdentity.load().then(async () => {
  if (!relayKey) return;
  const team = botIdentity.team;
  const wanted = cfg.botToken ? team : ""; // no bot: nothing to hold the primary for
  if (wanted === undefined || wanted === primarySent) return;
  // Bound only once that workspace's sign-in is there (nothing to wait for when it is no bot): until then it is told again on the
  // next identity check.
  if ((await notice("/internal/primary", wanted)).bound === true) primarySent = wanted;
}).catch((err: unknown) => log.warn({ err: String(err) }, "bot identity not known yet, or slack-mcp not told its workspace"));
// The setting is a list of `{ agent }`; the compiler renders it as JSON, or (bare names) as a comma list. Both read the same.
const settingList = (name: string): { agent?: unknown }[] => {
  const raw = (process.env[name] ?? "").trim();
  try {
    const v = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(v) ? v.map((e) => (typeof e === "string" ? { agent: e } : (e as { agent?: unknown }))) : [];
  } catch {
    return raw.split(",").map((a) => ({ agent: a.trim() })).filter((e) => e.agent);
  }
};
const agentApps = reach({
  store, log, owner: () => cfg.ownerId || undefined,
  agents: () => settingList("SLACK_AGENT_APPS").map((e) => String(e?.agent ?? "")),
  tokens: () => readTokens(process.env.SLACK_AGENT_APPS_FILE),
  instance: { app_id: appIdOf(appToken), identity: botIdentity },
  forward: (e) => forward(e),
});
/** The bot token an entry's calls use: the instance bot's (`slack:bot`), or a running agent app's. */
const botFor = (entry: string): string | undefined => (entry === BOT_ENTRY ? cfg.botToken || undefined : agentApps.token(entry));
/** Where a message is addressed (map.ts): the instance bot and every agent app's bot by user id, the channel bindings, the owner's command DM. */
const peers = new Map<string, string>();
/** Who the owner's DM `channel` is with (the relay reads as the owner), once; only while an agent has an app of its own. */
const learnDm = async (channel: string) => {
  if (!relayKey || peers.has(channel) || !Object.keys(agentApps.bots()).length) return;
  try {
    const user = ((await relayApi(slackMcp, relayKey)("conversations.info", { channel })).channel as { user?: string } | undefined)?.user;
    peers.set(channel, user ?? "");
  } catch (err) {
    // A refusal that will repeat (no scope, a conversation Slack won't describe) leaves the DM a plain one; anything else is retried.
    if (!/missing_scope|not_allowed_token_type|channel_not_found|access_denied|invalid_auth|token_revoked/.test(String(err))) throw err;
    peers.set(channel, "");
  }
};
const route = (): Route => ({
  peers,
  receiver: { to: "*", entry: BOT_ENTRY },
  bots: { ...(botIdentity.user ? { [botIdentity.user]: { to: "*", entry: BOT_ENTRY } } : {}), ...agentApps.bots() },
  bound: (channel) => bindings(store).get(channel)?.agent,
  ...(pairing.owner()?.channel ? { ownerChannel: pairing.owner()!.channel } : {}),
});
// Summoning (summon.ts): an owner chat reads and writes as the owner through slack-mcp's relay (off without the relay key); a
// conversation that came through a bot (its `entry`) uses that bot's token.
const summoning = summon({ ...(relayKey ? { relay: { read: relayApi(slackMcp, relayKey), write: relayWrites(slackMcp, relayKey) }, signedIn: async () => (await owner())?.user_id ?? null } : {}), store, owner: () => cfg.ownerId || undefined, bot: botFor });
// The Slack app made or updated from a pasted App Configuration Token (the board's setup page, with the pair token).
adoptLegacy(store);
const slackApps = appsOf(store);
// Whether the bot is set up (the board's Connections shows it): booleans only, never a token. Once the owner uses Slack (signed
// in) but has no bot, the connection needs them: Slack triage and 📌 tasks (Intake) come only from the bot's live events.
const bot = Boolean(cfg.botToken && (httpEvents || appToken));
// The socket's real state (socket.ts reports every connect and disconnect); "off" is no app token to listen with.
let socketState: "connected" | "disconnected" = "disconnected";
// Why the socket was not started: the two tokens failed the app check (proveTokens).
let listenError: string | undefined;
// An app made before users:read cannot be matched to its token (ScopeUnproven): it listens anyway and says to update the app.
let updateNote: string | undefined;

/** The distinct facts a misconfigured or half-working Slack shows: a token, a live socket, a paired owner. Only `channels.slack` is
 * "it is set up" (the board and the kernel read that boolean); `socket` and `paired` say whether it can actually carry a DM. `ok`
 * stays true for a token with a transient disconnect: an apply must not fail on a blip. */
const health = async () => {
  // Only a missing bot has to ask slack-mcp whether Slack is signed in at all: for a configured bot the answer cannot change
  // `ok`, so a stalled relay must not hold this health check past Docker's timeout.
  const ownerNow = bot ? undefined : await owner().catch(() => null);
  // The app made or updated for the bot lists the summon user scopes: slack-mcp's Connect pre-selects them then (and only then).
  // The dedicated agent apps, from their installation records and workers (reach.ts): the board's "How to reach" card reads this.
  const app = slackApps.status();
  return healthBody({
    bot, signedIn: Boolean(ownerNow), socket: httpEvents ? "http" : appToken ? socketState : "off", listenError, updateNote,
    paired: pairing.paired(), pairedAt: pairing.pairedAt(),
    // A redirect-only difference (`redirectStale`) doesn't touch the scopes the app lists: it still grants summon.
    summonScopes: Boolean(app.part === "advanced" && (app.current || app.redirectStale)), agentApps: agentApps.status(),
  });
};

// The pair of tokens proven one app, and the app made here (one Socket Mode consumer per token: a pair from another app is not ours to start).
const slackCall = slackWeb();
let proof: { at: number; ok: boolean; value: Awaited<ReturnType<typeof proveApp>> | Error } | undefined;
const proveTokens = async () => {
  if (proof && Date.now() - proof.at < (proof.ok ? 10 * 60_000 : 15_000)) {
    if (proof.value instanceof Error) throw proof.value;
    return proof.value;
  }
  try {
    const value = await proveApp(slackCall, { app_token: appToken, bot_token: cfg.botToken });
    const made = slackApps.status().app_id;
    if (made && made !== value.app_id) throw new Error(`the tokens are from app ${value.app_id}, but the app made here is ${made}: paste the two tokens of that app`);
    proof = { at: Date.now(), ok: true, value };
    return value;
  } catch (err) {
    // An app made before users:read: its app-level token still names its app, so a pair from another app is still refused.
    const made = slackApps.status().app_id;
    const e = err instanceof ScopeUnproven && made && made !== err.known.app_id ? new Error(`the app-level token is from app ${err.known.app_id}, but the app made here is ${made}: paste the two tokens of that app`) : err;
    proof = { at: Date.now(), ok: false, value: e as Error };
    throw e;
  }
};
// What reached the bot since the code was shown (counts only, from the socket's ingress lines).
let pairWatch: { at: number; events: number; dms: number; rejected: number } | undefined;
const STALL_MS = 60_000;
/** Shown only when pairing stalls: what we observe (apart from) what to check, since a missing event can't name its cause. */
const stalled = async (): Promise<{ stalled?: { observed: string[]; check: string[] } }> => {
  if (httpEvents || !pairWatch || pairing.paired() || Date.now() - pairWatch.at < STALL_MS) return {};
  const token = await proveTokens().then((p) => `Slack accepts the bot token (@${p.handle}, workspace ${p.team_id}) and it matches the app-level token`, (e: Error) => e.message);
  const seen = `${pairWatch.events} Slack event${pairWatch.events === 1 ? "" : "s"} (${pairWatch.dms} DM${pairWatch.dms === 1 ? "" : "s"}) reached the bot since the code was shown`;
  const events = pairWatch.rejected ? "The bot got a code that didn't work: make a new code and paste it alone, exactly as shown" : pairWatch.events ? seen : "No Slack event has reached the bot since the code was shown";
  return {
    stalled: {
      observed: [token, socketState === "connected" ? "The socket to Slack is connected" : "The socket to Slack is not connected", events],
      check: ["App Home: Messages Tab is on and \"Allow users to send Slash commands and messages from the messages tab\" is ticked", "Event Subscriptions lists message.im (an app made before this page needs \"Update my app\" and a reinstall)", "A workspace admin has approved the install"],
    },
  };
};

const http = createServer(async (req, res) => {
  let url: URL;
  try { url = new URL(req.url ?? "/", "http://localhost"); } catch { return void res.writeHead(400).end(); }
  if (url.pathname === "/slack/events") return httpEvents ? void (await eventsListener(req, res)) : void res.writeHead(404).end();
  if (url.pathname === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end(await health());
  if (url.pathname === "/pair") {
    // The board's pairing endpoint: only with the pair token (a signed-in admin with an authenticator reaches it there).
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(pairToken);
    if (!pairToken || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return void res.writeHead(401).end();
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    if (req.method === "POST") {
      // The two tokens are proven one app before a code is made: a pair from different apps never receives a DM, so say so now.
      // An app made before users:read can't be matched (ScopeUnproven): it listens, so it pairs too (health says to update it).
      const result = bot && !httpEvents ? await proveTokens().catch((err: Error) => err) : undefined;
      if (result instanceof Error && !(result instanceof ScopeUnproven)) return json(400, { error: result.message });
      // Legacy: the link opens the app-level token's app (the one listening); its bot's handle is unproven, so the label names none.
      const legacy = result instanceof ScopeUnproven;
      const proven = legacy ? result.known : result instanceof Error ? undefined : result;
      const code = pairing.mint();
      pairWatch = { at: Date.now(), events: 0, dms: 0, rejected: 0 };
      return json(200, { code, ...(proven ? { link: `https://slack.com/app_redirect?app=${proven.app_id}&team=${proven.team_id}&tab=messages`, link_label: legacy ? "Open the bot's DM" : `Open the DM with @${proven.handle}` } : {}) });
    }
    if (req.method === "GET") return json(200, { paired: pairing.paired(), ...(pairing.pairedAt() ? { paired_at: pairing.pairedAt() } : {}), ...(await stalled()) });
    return void res.writeHead(405).end();
  }
  if (url.pathname === "/setup/app") {
    // The board's Slack app endpoint (its setup page's "make the app"): only with the pair token, like pairing.
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(pairToken);
    if (!pairToken || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return void res.writeHead(401).end();
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    // ?agent=<key>: that agent's dedicated app (reach.ts); without it, the instance's own.
    const agentKey = url.searchParams.get("agent") ?? undefined;
    if (req.method === "GET") return json(200, slackApps.status(agentKey));
    if (req.method !== "POST") return void res.writeHead(405).end();
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { token?: unknown; part?: unknown; app_id?: unknown; agent?: unknown; workspace?: unknown };
      if (typeof b.token !== "string" || (b.part !== "basic" && b.part !== "advanced") || (b.app_id !== undefined && typeof b.app_id !== "string") || (b.agent !== undefined && typeof b.agent !== "string")) return json(400, { error: "token and part are required" });
      // `workspace: true`: a new sign-in app for another Slack workspace (made in the token's workspace), never the instance's own.
      if (b.workspace !== undefined && b.workspace !== true) return json(400, { error: "workspace is true or absent" });
      if (b.workspace) {
        if (b.part !== "basic" || b.app_id !== undefined || b.agent !== undefined) return json(400, { error: "a workspace's app is a new basic app: no app_id, no agent" });
        return json(200, await slackApps.workspaceApp(b.token));
      }
      // An agent's own app is named after the agent: the kernel knows its name.
      let agent: { key: string; name: string } | undefined;
      if (b.agent) {
        const found = Object.values((await kernelGet("/v1/agents").catch(() => ({}))).agents ?? {}).find((x: any) => x?.key === b.agent) as { key: string; name?: string } | undefined;
        if (!found) return json(404, { error: `no agent ${b.agent}` });
        agent = { key: found.key, name: found.name ?? found.key };
      }
      return json(200, await slackApps.apply({ token: b.token, part: b.part as Part, ...(b.app_id ? { app_id: b.app_id } : {}), ...(agent ? { agent } : {}) }));
    } catch (err) {
      // Never the request (it holds the token): only the words made for the owner.
      if (err instanceof AppError) return json(err.status, { error: err.message });
      log.error({ err: String((err as Error).message).slice(0, 200) }, "slack app setup failed");
      return json(500, { error: "slack-live couldn't make the app" });
    }
  }
  if (await executor(req, res)) return;
  if (url.pathname === "/transport/send") {
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(channelToken);
    if (!channelToken || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      const m = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (typeof m.text !== "string" || !m.text) return void res.writeHead(400).end();
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await transportSend(cfg, m)));
    } catch (err) {
      log.error({ err: (err as Error).message }, "transport send failed");
      return void res.writeHead(500).end();
    }
  }
  if (url.pathname === "/reconcile") {
    // The kernel's gap replay (POST /v1/events/reconcile forwards here): the messages since `since` of every connected workspace, replayed as run `run`.
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")), expected = Buffer.from(connectionKey);
    if (!connectionKey || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (!relayKey || !channelToken || !bot) return json(503, { error: "Slack's events are off here (no sign-in relay, module token or bot)" });
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { since?: unknown; run?: unknown };
      const since = typeof b.since === "string" ? Date.parse(b.since) : NaN;
      if (!Number.isFinite(since) || typeof b.run !== "string" || !b.run || b.run.length > 100) return json(400, { error: "since (an ISO time) and run are required" });
      return json(200, await reconcileSince((team) => relayApi(slackMcp, relayKey, team), await workspaces(), since, b.run, (e) => forward(e), { ...(botIdentity.team ? { bot: botIdentity.team } : {}), ...(cfg.ownerId ? { ownerId: cfg.ownerId } : {}), route: route(), log, ...(sources ? { active: async (team, channel, at) => (await sources.pool.query(`SELECT DISTINCT thread_ts FROM src_slack.message WHERE team_id = $1 AND channel_id = $2 AND thread_ts IS NOT NULL AND source_ts > $3`, [team, channel, new Date(at)])).rows.map((r: { thread_ts: unknown }) => String(r.thread_ts)) } : {}) }));
    } catch (err) {
      log.error({ err: String((err as Error).message).slice(0, 200) }, "reconcile failed");
      return json(500, { error: "reconcile failed" });
    }
  }
  if (url.pathname.startsWith("/summon/")) {
    // The kernel's summon calls (summon.ts), with the connection's key.
    if (!authorized(req)) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    const call = summoning[url.pathname.slice("/summon/".length) as "context" | "reply" | "react"];
    const json = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (!call) return json(404, { error: "unknown call" });
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return json(200, await call(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")));
    } catch (err) {
      if (err instanceof SummonError) return json(err.status, { error: err.message });
      log.error({ err: String((err as Error).message).slice(0, 200) }, "summon call failed");
      return json(500, { error: "slack-live couldn't do that" });
    }
  }
  if (url.pathname !== "/mcp") return void res.writeHead(404).end();
  if (!authorized(req)) return void res.writeHead(401).end();
  if (req.method !== "POST") return void res.writeHead(405).end();
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    // Every tools/call needs the kernel's assertion of who is calling; a refusal is a tool result the agent can read.
    const msgs = (Array.isArray(body) ? body : [body]) as { id?: unknown; method?: unknown }[];
    let caller: Awaited<ReturnType<typeof verifyCaller>> | undefined;
    if (msgs.some((m) => m?.method === "tools/call")) {
      try {
        caller = await verifyCaller(req, jwks, process.env.AIDENHQ_MODULE ?? "slack");
      } catch (err) {
        const reason = (err as Error).message;
        log.warn({ reason }, "tool call refused");
        const refusal = (m: { id?: unknown }) => ({ jsonrpc: "2.0", id: m?.id ?? null, result: { isError: true, content: [{ type: "text", text: `Refused: ${reason}` }] } });
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(body) ? msgs.map(refusal) : refusal(msgs[0]!)));
      }
    }
    const server = buildServer(store, cfg, owner, caller && { key: caller.key });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    log.error({ err: (err as Error).message }, "request failed");
    if (!res.headersSent) res.writeHead(500).end();
  }
});

http.listen(port, "0.0.0.0", () => log.info({ port }, "slack-live listening"));
// Both sockets close before the process ends: a replacement started after this one must be the only consumer of the token.
let socket: Listener | undefined;
if (httpEvents) restartOnNewToken(startedBotToken, () => { log.info("a new bot token was saved; restarting to hold it"); process.exit(0); });
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void Promise.race([Promise.all([socket?.stop(), agentApps.stop()]), new Promise((r) => setTimeout(r, 5_000))]).finally(() => process.exit(0)));

// The owner's own messages in their command channel: chat with Aiden, posted by the kernel as the owner, stamped [slack].
const chat = { owner: pairing.owner, deliver: async (text: string) => void (await kernel("/v1/channel/owner-message", { sender: "owner", text }, channelToken)) };
const answerCall = (path: string, task: string, since: string, delivery: string) => fetch(`${kernelUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${channelToken}`, "content-type": "application/json" }, body: JSON.stringify({ task, wait_since: since, delivery }), signal: AbortSignal.timeout(30_000) });
// A press on a one-tap answer: Telegram's semantics (the claim, the owner's own message), by the owner's own user only.
const press = pressHandler({
  owner: () => pairing.owner()?.user,
  store,
  claim: async (task, since, delivery) => {
    const r = await answerCall("/v1/answers/claim", task, since, delivery);
    if (r.status === 200) return "ok";
    if (r.status === 409) return ((await r.json().catch(() => ({}))) as { error?: unknown }).error === "taken" ? "taken" : "stale";
    throw new Error(`POST /v1/answers/claim -> ${r.status}`);
  },
  release: async (task, since, delivery) => void (await answerCall("/v1/answers/release", task, since, delivery)),
  deliver: async (m) => void (await kernel("/v1/channel/owner-message", { sender: "owner", ...m }, channelToken)),
  respond: async (url, body) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }); if (!r.ok) throw new Error(`response_url -> ${r.status}`); },
});
const pair = (body: unknown, ack?: () => Promise<void>) =>
  handlePairingDm(pairing, body, (channel, text) => postMessage(cfg, { channel, text }), (o) => void (cfg.ownerId = o.user), { botToken: cfg.botToken, onRejected: () => { if (pairWatch) pairWatch.rejected++; }, ...(ack ? { ack } : {}) });

// src_slack (shared sources): every event teed to the warehouse, and a gap sync read as the owner through slack-mcp's relay.
// Off until the warehouse password (WAREHOUSE_PASSWORD_FILE) is there.
const sources = SourceStore.fromEnv("slack");
// The bot's own workspace (auth.test with its token: team and domain), for its live rows and for rows from before workspaces.
const botTeam = async () => {
  await botIdentity.load().catch(() => undefined);
  return botIdentity.team && botIdentity.domain ? { team: botIdentity.team, domain: botIdentity.domain } : undefined;
};
// Rows from before several workspaces are the workspace the old sign-in read (slack-mcp's primary, the sign-in it adopted), and
// only without one the bot's (then its live events were all there was).
const legacyTeam = async () => {
  let ws: Workspaces;
  try {
    if (!relayKey) return await botTeam();
    ws = await workspaces(5 * 60_000);
  } catch {
    return undefined; // slack-mcp can't say yet: nothing is migrated under a guess
  }
  if (!ws.primary) return botTeam();
  try {
    return primaryTeam(ws);
  } catch {
    return undefined; // its address isn't known yet
  }
};
const tee = sources && cfg.botToken ? slackTee(sources, log, botTeam, legacyTeam) : undefined;
const retry = replayQueue(store);
// Missed messages of every connected workspace go on to the event log only with the bot: without it, triage is off, as the
// setup page says.
if (sources && relayKey)
  startGapSync(sources, (team) => relayApi(slackMcp, relayKey, team), () => workspaces(), log,
    () => ({ ...(botIdentity.team ? { bot: botIdentity.team } : {}), ...(channelToken && bot ? { forward: (e) => forward(e), unverified: (e) => retry.keepUnverified(e) } : {}), ...(cfg.ownerId ? { ownerId: cfg.ownerId } : {}), route: route() }),
    async (team) => void (await notice("/internal/workspaces/purged", team)));
else log.warn(sources ? "RELAY_KEY not set; src_slack gets the bot's live events only (the gap sync reads through slack-mcp)" : "warehouse not configured; src_slack is off");

// Channel binding: the owner's /aiden commands (a kernel record each).
const binding = cfg.botToken ? {
  command: (b: any) => slashCommand(b, { store, ownerId: cfg.ownerId, // read at the call: pairing sets it after start
    file: async (args) => {
    const res = await fetch(`${kernelUrl}/v1/writes`, { method: "POST", headers: { authorization: `Bearer ${inboundToken}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "slack.bind", args }), signal: AbortSignal.timeout(20_000) });
    const r = (await res.json().catch(() => ({}))) as { state?: string; error?: { message?: string } | string };
    if (!res.ok) throw new Error(String(typeof r.error === "object" ? r.error?.message : r.error ?? res.status));
    return { state: String(r.state) };
  } }),
} : undefined;

// Routines' events, and every message addressed to an agent (`to_agent`, whichever entry it came through: the instance bot, a bound
// channel, an agent's own app): each kept event is stored in the outbox (retry, in this module's sqlite) first, which is what lets
// Slack's envelope be acked or a gap replay move on; the drain posts the outbox to the kernel's event log in batches with this
// module's own token (role kernel.events), and removes an event only once the kernel answered for it (a refusal is logged).
// An addressed message is one event: its `message` and `app_mention` envelopes, and a gap replay, share the id and the seen mark.
const agentPosted = postedByAgent(slackMcp, relayKey);
const nameOf = namer();
const NAME_MS = 1500;
/** A channel's name as `#name`, read once through the owner's sign-in (conversations.info); a failed lookup names nothing. */
const channelNames = new Map<string, string>();
const channelName = async (channel: string): Promise<string | undefined> => {
  if (!relayKey) return undefined;
  if (!channelNames.has(channel)) {
    const name = await relayApi(slackMcp, relayKey)("conversations.info", { channel }).then((r) => (r.channel as { name?: string } | undefined)?.name, () => undefined);
    if (!name) return undefined;
    channelNames.set(channel, `#${name.slice(0, 80)}`);
  }
  return channelNames.get(channel);
};
const slackApi = (method: string, body: unknown) => fetch(`https://slack.com/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${cfg.botToken}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
const seen = once(store);
const forward = (event: SourceEvent): Promise<void> => (event.to_agent ? seen(event.id, () => deliver(event)) : deliver(event));
const deliver = async (event: SourceEvent) => {
  // A bound channel's mentions are rate limited: over it, a reaction and no task.
  const bound = event.to_agent && event.entry === BOT_ENTRY && event.to_agent !== "*" && bindings(store).get(event.resource)?.agent === event.to_agent;
  if (bound && !admit(event.resource)) {
    await slackApi("reactions.add", { channel: event.resource, timestamp: event.id.slice(event.id.lastIndexOf(":") + 1), name: "hourglass_flowing_sand" }).catch(() => undefined);
    return;
  }
  // Names, never ids, for readers (Intake's rules and page): the sender's and, in a channel, the channel's (each looked up once).
  // Best effort and bounded: a slow lookup never holds the event back from its durable outbox.
  const quick = <T,>(p: Promise<T>) => Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => { setTimeout(r, NAME_MS); })]);
  // An extra workspace's event (data.team) was named by its own pass: the bot and the primary's sign-in know nothing of its ids.
  const own = !event.data?.team;
  const author = own ? await quick(nameOf(botFor(event.entry ?? BOT_ENTRY), event.author)) : undefined;
  const channel = own && /^[CG]/.test(event.resource) ? await quick(channelName(event.resource)) : undefined;
  const named = { ...event, ...(author ? { author_name: author } : {}), ...(channel ? { data: { ...event.data, resource_name: channel } } : {}) };
  retry.keep(await attest(named, agentPosted));
  outbox?.kick();
};
const kernelLog = channelToken ? kernelEvents(kernelUrl, channelToken, "slack") : undefined;
/**
 * Events not attested yet (a gap replay whose attest failed, or what an older release queued) are attested into the outbox:
 * only the attest, never `forward` again, so the seen mark and the bound channel's admission they already passed don't drop
 * them. One whose attest fails again waits for the next pass.
 */
const verify = async () => { for (const e of retry.unverified()) { try { retry.keep(await attest(e, agentPosted)); retry.doneUnverified(e.id); } catch { /* next pass */ } } };
const outbox = kernelLog && drainLoop(async () => (await verify(), flushEvents({ load: retry.pending, save: (rest) => { const left = new Set(rest.map((e) => e.id)); for (const e of retry.pending()) if (!left.has(e.id)) retry.done(e.id); } }, kernelLog.post, (r) => log.warn({ id: r.id, why: r.why.slice(0, 200) }, "the kernel's log refused an event; dropped"))), { log: (m, f) => log.warn(f ?? {}, m) });

/** What one Slack envelope needs, the same for Socket Mode and the HTTP receiver. */
const envelopeDeps = () => ({ store, onIngress: (l: Record<string, string>) => { if (pairWatch) (pairWatch.events++, l.type === "message" && l.channel_type === "im" && pairWatch.dms++); }, chat, pair, press, route, learnDm, ...(binding ? { bind: binding } : {}), ...(tee ? { tee } : {}), ...(channelToken ? { forward } : {}), log });
// Hosted: the payload must be this app's (api_app_id) and from a workspace this instance knows (the bot's, or one the owner connected).
let ownApp: Promise<string> | undefined;
const appId = () => (ownApp ??= slackCall("auth.test", cfg.botToken).then((a) => slackCall("bots.info", cfg.botToken, { bot: String(a.bot_id ?? "") })).then((r) => String((r.bot as { app_id?: string } | undefined)?.app_id ?? "") || Promise.reject(new Error("Slack didn't name the bot's app"))).catch((e: unknown) => { ownApp = undefined; throw e; }));
const accept = async (b: Record<string, any>): Promise<boolean> => {
  if (!cfg.botToken) return false;
  if (b.api_app_id !== (await appId())) return false;
  const team = String(b.team_id ?? b.team?.id ?? b.authorizations?.[0]?.team_id ?? "");
  if (!team) return true;
  await botIdentity.load();
  return botIdentity.team === team || (await workspaces(5 * 60_000)).workspaces.some((w) => w.team_id === team);
};
const eventsListener = slackEvents({ signingSecret: () => signingSecret, handle: handleEnvelope(envelopeDeps()), accept, log: (m, f) => log.warn(f ?? {}, m) });

// Socket Mode starts only once the bot and app-level tokens are proven one app (a token from another running app would split its events).
const listen = async () => {
  if (socket) return;
  try {
    await proveTokens();
  } catch (err) {
    if (err instanceof ScopeUnproven) updateNote = err.message;
    else {
      listenError = (err as Error).message;
      log.warn({ err: listenError }, "not listening to Slack: the tokens aren't proven one app; retrying");
      return;
    }
  }
  listenError = undefined;
  clearInterval(listenRetry);
  socket = startSocket({ appToken, ...envelopeDeps(), onState: (s) => void (socketState = s) });
};
let listenRetry: ReturnType<typeof setInterval> | undefined;
if (httpEvents) log.info("Slack events arrive over signed HTTP at /slack/events");
else if (appToken && cfg.botToken) { void listen(); listenRetry = setInterval(() => void listen(), 30_000).unref(); }
else log.warn("SLACK_APP_TOKEN or SLACK_BOT_TOKEN not set; not listening to Slack");
// The bot's own user id (so a mention of it is known) and the agents' own apps, checked and started on a timer. Without the bot the
// whole instance may still hold a sign-in (basic mode), so its workspace's bot flag is cleared by the same check.
// The identity load (auth.test) runs whether or not slack-mcp can be told: the reach and app checks that read botIdentity need it
// even with no relay key (basic mode), so the timer is the bot's, and only telling slack-mcp waits for the key.
if (cfg.botToken) { retryIdentity(); setInterval(retryIdentity, 30_000).unref(); }
agentApps.run();
