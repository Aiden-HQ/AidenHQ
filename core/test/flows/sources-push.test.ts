import type { Envelope } from "@aidenhq/core-sdk";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { startHttp } from "../../src/http/index.ts";
import { startCore } from "../../src/runtime/index.ts";
import { mountWebhooks, observeListenEnds, type SourceCalls, type SourceWebhook } from "../../src/sources/index.ts";
import { world, type World } from "../fixture.ts";
import { dropModuleRoles } from "../harness.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { until } from "../until.ts";

const SECRET = "slack-signing-secret";
const HOOK_SECRET = "hook-signing-secret";
const TEAM = "T1";
const CMD_AT = "2026-01-01T00:00:00.000Z";
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

type Listen = { account: string; signal: AbortSignal; holds(): boolean };
type Answer = (env: Envelope) => unknown;

// Slack's three request kinds mapped as the Slack source maps them: messages to rows (an owner DM with an explicit
// event), `/aiden` to `slack.command`, buttons to `slack.action`; a team this instance does not hold is refused.
function slackMap(env: Envelope): unknown {
  const p = isMap(env.payload) ? env.payload : {};
  const team = env.type === "interactive" ? str(isMap(p.team) ? p.team.id : undefined) : str(p.team_id);
  if (team !== TEAM) return { reject: "foreign_installation" };
  if (env.type === "events_api") {
    const ev = isMap(p.event) ? p.event : {};
    const ts = str(ev.ts);
    const sentAt = new Date(Number(ts.split(".")[0]) * 1000).toISOString();
    const dm = ev.channel_type === "im";
    const row = { channel_id: str(ev.channel), ts, user_id: str(ev.user), text: str(ev.text), sent_at: sentAt };
    return { account: team, scope: row.channel_id, items: [{ at: sentAt, table: "message", row, ...(dm ? { events: [{ id: `dm:${ts}`, kind: "message.dm", author: row.user_id, text: row.text, from_owner: row.user_id === "UOWNER" }] } : {}) }] };
  }
  if (env.type === "slash_commands") {
    return { account: team, scope: str(p.channel_id), items: [{ at: CMD_AT, events: [{ id: `command:${str(p.trigger_id)}`, kind: "slack.command", author: str(p.user_id), text: str(p.text), data: { command: str(p.command) } }] }] };
  }
  const user = isMap(p.user) ? str(p.user.id) : "";
  const channel = isMap(p.channel) ? str(p.channel.id) : "";
  const action = Array.isArray(p.actions) && isMap(p.actions[0]) ? p.actions[0] : {};
  return { account: team, scope: channel, items: [{ at: CMD_AT, events: [{ id: `action:${str(p.trigger_id)}`, kind: "slack.action", author: user, data: { action: str(action.action_id), value: str(action.value) } }] }] };
}

function fakePusher() {
  const v = {
    webhooks: 0,
    listens: [] as Listen[],
    answer: undefined as Answer | undefined,
    scopes: [] as { scope: string; retire: "keep" | "purge"; requiredBy?: string[] }[],
    // A listen that ends by itself, as on a worker restart.
    ends: false,
    // A listen that fails at once, as the module host says it (`invoke`, runtime/sources.ts).
    fails: undefined as string | undefined,
    calls: undefined as unknown as SourceCalls,
  };
  const calls: SourceCalls = {
    summonCheck: async () => "ok",
    scopes: async () => v.scopes,
    start: async () => {
      throw new Error("a pushed source is not polled");
    },
    fetch: async () => {
      throw new Error("a pushed source is not polled");
    },
    async webhook(src, env) {
      v.webhooks++;
      if (v.answer) return v.answer(env);
      if (src.decl.name === "hooked") return { account: "A1", scope: "s", items: [{ at: CMD_AT, events: [{ id: `hook:${str(isMap(env.payload) ? env.payload.id : "")}`, kind: "hook.seen", data: { type: env.type, event: env.headers?.["x-event"] ?? "" } }] }] };
      return slackMap(env);
    },
    listen(_src, account, o) {
      v.listens.push({ account, signal: o.signal, holds: o.holds });
      if (v.fails) return Promise.reject(Object.assign(new Error("source test.listen: acme-private words"), { invoke: v.fails }));
      return v.ends ? Promise.resolve() : new Promise((resolve) => o.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    },
  };
  v.calls = calls;
  return v;
}

const slackHook: SourceWebhook = { path: "/slack/events", verify: { scheme: "slack-v0", header: "x-slack-signature", secret: "signing" }, challenge: "slack-url-verification" };
const hmacHook: SourceWebhook = { verify: { scheme: "hmac-sha256", header: "x-hub-signature-256", secret: "hook" } };

function sourcesOpts(pusher: ReturnType<typeof fakePusher>) {
  const vault = memVault();
  vault.put("secrets/test/signing", SECRET);
  vault.put("secrets/test/hook", HOOK_SECRET);
  return {
    loaded: [
      { module: "test", connection: "test", decl: testDecl(), listen: true, webhook: slackHook },
      { module: "test", connection: "test", decl: testDecl({ name: "hooked", views: [], reads: {} }), webhook: hmacHook },
    ],
    calls: pusher.calls,
    vault,
  };
}
const allNeeds = { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) };

async function setup(o: { live?: boolean } = {}) {
  const pusher = fakePusher();
  const w = await world({ sources: sourcesOpts(pusher), sourceNeeds: allNeeds, http: { port: 0 } });
  await w.db.owner.tx(async (tx) => {
    await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'test', 'official', 'd', 'loaded')", [w.ws]);
    await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'test', 'test', '{}', 'connected')", [w.ws]);
    await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since, live) values ($1, 'test', $2, '2020-01-01', $3), ($1, 'hooked', 'A1', '2020-01-01', true)", [w.ws, TEAM, o.live ?? true]);
  });
  const api = w.core.sources;
  const http = w.core.http;
  if (!api || !http) throw new Error("the sources runner or the listener is not wired");
  return {
    w,
    pusher,
    api,
    url: http.url,
    rows: () => w.q("select channel_id, ts, user_id, text, sent_at, baseline from src_test.message order by channel_id, ts"),
    events: () => w.q("select source, source_id, kind, actor, body from events.log where source = 'test' order by source_id"),
    dispositions: () => w.q("select subject, outcome, why from core.dispositions order by at"),
    listenPush: (env: unknown, holder = api.holder) => api.push(w.ws, { source: "test", account: TEAM }, env, { via: "listen", holder }),
  };
}
type S = Awaited<ReturnType<typeof setup>>;
async function run(fn: (s: S) => Promise<void>, o?: { live?: boolean }) {
  const s = await setup(o);
  try {
    await fn(s);
  } finally {
    await s.w.close();
  }
}

const sign = (secret: string, ts: string, body: string) => `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
type Body = { body: string; type: string };
const json = (v: unknown): Body => ({ body: JSON.stringify(v), type: "application/json" });
const form = (v: Record<string, string>): Body => ({ body: new URLSearchParams(v).toString(), type: "application/x-www-form-urlencoded" });

function slackPost(url: string, b: Body, o: { secret?: string | null; ageS?: number } = {}) {
  const ts = String(Math.floor(Date.now() / 1000) - (o.ageS ?? 0));
  const headers: Record<string, string> = { "content-type": b.type };
  if (o.secret !== null) {
    headers["x-slack-request-timestamp"] = ts;
    headers["x-slack-signature"] = sign(o.secret ?? SECRET, ts, b.body);
  }
  return fetch(`${url}/slack/events`, { method: "POST", headers, body: b.body });
}

// A channel message, an owner DM, an `/aiden` command and a button press, as Slack sends them over HTTP and as Socket
// Mode carries them.
function slackFixtures() {
  const base = 1_790_000_000;
  const channelMsg = { team_id: TEAM, type: "event_callback", event_id: "Ev1", event: { type: "message", channel: "C1", user: "U2", text: "hello channel", ts: `${base}.000100` } };
  const ownerDm = { team_id: TEAM, type: "event_callback", event_id: "Ev2", event: { type: "message", channel: "D1", channel_type: "im", user: "UOWNER", text: "hi aiden", ts: `${base + 1}.000200` } };
  const command = { team_id: TEAM, channel_id: "C1", user_id: "UOWNER", command: "/aiden", text: "status", trigger_id: "trig1" };
  const button = { type: "block_actions", team: { id: TEAM }, user: { id: "UOWNER" }, channel: { id: "C1" }, trigger_id: "trig2", actions: [{ action_id: "approve", value: "yes" }] };
  return {
    http: [json(channelMsg), json(ownerDm), form(command), form({ payload: JSON.stringify(button) })],
    socket: [
      { type: "events_api", payload: channelMsg },
      { type: "events_api", payload: ownerDm },
      { type: "slash_commands", payload: command },
      { type: "interactive", payload: button },
    ],
  };
}

const message = (ts: string, text = "hello") => ({ type: "events_api", payload: { team_id: TEAM, type: "event_callback", event: { type: "message", channel: "C1", user: "U2", text, ts } } });
const nowTs = (plusS = 0) => `${Math.floor(Date.now() / 1000) + plusS}.000100`;

test("listen never starts while the account is not live", () =>
  run(async (s) => {
    // The account is born not live, so the keeper's own first tick cannot start a listen before the check.
    await s.api.keep();
    await s.api.keep();
    expect(s.pusher.listens.length).toBe(0);
    expect((await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder).toBeNull();
    // The cutover turns it live: the next pass starts the one listen.
    await s.w.q("update core.source_accounts set live = true where source = 'test'");
    await s.api.keep();
    expect(s.pusher.listens.map((l) => l.account)).toEqual([TEAM]);
  }, { live: false }));

test("ack happens after commit", () =>
  run(async (s) => {
    await s.api.keep();
    expect(s.pusher.listens.length).toBe(1);
    // The module acks the vendor only on a committed answer; at that moment its event is already readable.
    const acks: number[] = [];
    const deliver = async (env: unknown) => {
      const r = await s.listenPush(env);
      if ("committed" in r) acks.push((await s.events()).length);
      return r;
    };
    await s.w.db.owner.tx((tx) =>
      tx.query(`create sequence public.fail_seq; grant usage on sequence public.fail_seq to aidenhq_app;
        create function public.fail_once() returns trigger language plpgsql as $$ begin if nextval('public.fail_seq') = 1 then raise exception 'forced commit failure'; end if; return new; end $$;
        create trigger fail_once before insert on src_test.message for each row execute function public.fail_once()`),
    );
    const env = message(nowTs());
    const first = await deliver(env);
    expect("kind" in first && first.code).toBe("failed");
    expect(acks).toEqual([]);
    expect(await s.events()).toEqual([]);
    // The vendor redelivers the unacked envelope: it commits once, then a further redelivery adds nothing.
    expect(await deliver(env)).toEqual({ committed: true });
    expect(await deliver(env)).toEqual({ committed: true });
    expect(acks).toEqual([1, 1]);
    expect((await s.events()).length).toBe(1);
    expect((await s.rows()).length).toBe(1);
  }));

test("duplicate webhook deliveries make one event", () =>
  run(async (s) => {
    const b = json(message(nowTs()).payload);
    expect((await slackPost(s.url, b)).status).toBe(200);
    expect((await slackPost(s.url, b)).status).toBe(200);
    expect((await s.events()).map((e) => e.kind)).toEqual(["message"]);
    expect((await s.rows()).length).toBe(1);
    expect(s.pusher.webhooks).toBe(2);
  }));

test("a deferred webhook owes the scope's gap and commits no event, even when the scope is new", () =>
  run(async (s) => {
    s.pusher.scopes = [{ scope: "C1", retire: "keep", requiredBy: ["intake"] }];
    const from = "2026-01-01T00:00:00.000Z";
    s.pusher.answer = () => ({ account: TEAM, scope: "C1", items: [], defer: { scopes: ["C1"], from } });
    const b = json(message(nowTs()).payload);
    expect((await slackPost(s.url, b)).status).toBe(200);
    expect(await s.events()).toEqual([]);
    const scopes = () => s.w.q("select state, owed_from from core.source_scopes where source = 'test' and account = $1 and scope = 'C1'", [TEAM]);
    expect(await scopes()).toHaveLength(1);
    expect(new Date((await scopes())[0]?.owed_from).toISOString()).toBe(from);
    // A redelivered webhook repeats the same debt, not a second scope or event.
    expect((await slackPost(s.url, b)).status).toBe(200);
    expect(await s.events()).toEqual([]);
    expect(await scopes()).toHaveLength(1);
    expect(new Date((await scopes())[0]?.owed_from).toISOString()).toBe(from);
    expect(s.pusher.webhooks).toBe(2);
  }));

test("unsigned webhook is refused before module code", () =>
  run(async (s) => {
    const b = json(message(nowTs()).payload);
    const none = await slackPost(s.url, b, { secret: null });
    expect(none.status).toBe(401);
    const forged = await slackPost(s.url, b, { secret: "not-the-secret" });
    expect(forged.status).toBe(401);
    // A signature over other bytes than the ones sent fails too.
    const ts = String(Math.floor(Date.now() / 1000));
    const swapped = await fetch(`${s.url}/slack/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sign(SECRET, ts, b.body) }, body: `${b.body} ` });
    expect(swapped.status).toBe(401);
    // The generic scheme: a hex HMAC of the raw body in the declared header.
    const hook = JSON.stringify({ id: "h1" });
    const hookSig = `sha256=${createHmac("sha256", HOOK_SECRET).update(hook).digest("hex")}`;
    const unsignedHook = await fetch(`${s.url}/hooks/hooked/A1`, { method: "POST", headers: { "content-type": "application/json" }, body: hook });
    expect(unsignedHook.status).toBe(401);
    expect(s.pusher.webhooks).toBe(0);
    expect(await s.rows()).toEqual([]);
    expect((await s.dispositions()).map((d) => `${d.subject} ${d.outcome} ${d.why}`)).toEqual(["test refused signature", "test refused signature", "test refused signature", "hooked refused signature"]);
    const signedHook = await fetch(`${s.url}/hooks/hooked/A1`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": hookSig, "x-event": "push", cookie: "c=1" }, body: hook });
    expect(signedHook.status).toBe(200);
    const seen = await s.w.q("select body from events.log where kind = 'hook.seen'");
    expect(seen.map((e) => e.body.data)).toEqual([{ type: "json", event: "push" }]);
    // A route that names an account takes only that account's deliveries.
    const elsewhere = await fetch(`${s.url}/hooks/hooked/A2`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": hookSig }, body: hook });
    expect(elsewhere.status).toBe(403);
    // Over the 1 MB cap is refused before anything is read.
    const big = await fetch(`${s.url}/hooks/hooked/A1`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(1024 * 1024 + 1) });
    expect(big.status).toBe(413);
  }));

test("slack url check is answered only after the signature", () =>
  run(async (s) => {
    const check = json({ type: "url_verification", challenge: "chal-123", token: "t" });
    const unsigned = await slackPost(s.url, check, { secret: null });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.text()).not.toContain("chal-123");
    const signed = await slackPost(s.url, check);
    expect(signed.status).toBe(200);
    expect(await signed.text()).toBe("chal-123");
    const stale = await slackPost(s.url, check, { ageS: 301 });
    expect(stale.status).toBe(401);
    expect(s.pusher.webhooks).toBe(0);
  }));

test("foreign slack installation is refused", () =>
  run(async (s) => {
    const r = await slackPost(s.url, json({ ...message(nowTs()).payload, team_id: "TX" }));
    expect(r.status).toBe(403);
    expect((await s.dispositions()).map((d) => `${d.subject} ${d.outcome} ${d.why}`)).toEqual(["test refused installation"]);
    expect(await s.rows()).toEqual([]);
    expect(await s.events()).toEqual([]);
  }));

test("a webhook cannot name another account", () =>
  run(async (s) => {
    await s.w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'other', 'other', 'src_other', now())", [s.w.ws]);
      await tx.query("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, 'other', 'T9', '2020-01-01')", [s.w.ws]);
    });
    const env = message(nowTs());
    const item = { at: new Date().toISOString(), table: "message", row: { channel_id: "C1", ts: "1.1", text: "x" } };
    for (const account of ["T9", "T404"]) {
      s.pusher.answer = () => ({ account, scope: "C1", items: [item] });
      expect((await slackPost(s.url, json(env.payload))).status).toBe(403);
    }
    // A held connection's push is bound to the lease's account whatever the module names.
    await s.api.keep();
    s.pusher.answer = () => ({ account: "T9", scope: "C1", items: [item] });
    const r = await s.listenPush(env);
    expect("kind" in r && r.code).toBe("account");
    expect((await s.dispositions()).map((d) => `${d.outcome} ${d.why}`)).toEqual(["refused account", "refused account", "refused account"]);
    expect(await s.rows()).toEqual([]);
    expect(await s.w.q("select 1 from events.log where source = 'test'")).toEqual([]);
  }));

// Two runs on fresh databases: one fed over HTTP, one over a held connection (or replay); rows and events must match.
async function compare(feed: (s: S, f: ReturnType<typeof slackFixtures>) => Promise<void>) {
  const f = slackFixtures();
  const out: { rows: unknown[]; events: unknown[]; routes: unknown[] }[] = [];
  for (const how of [async (s: S) => {
    for (const b of f.http) expect((await slackPost(s.url, b)).status).toBe(200);
  }, (s: S) => feed(s, f)]) {
    await run(async (s) => {
      await how(s);
      await s.w.core.pass();
      const routes = await s.w.q("select l.source_id, r.route from core.event_routes r join events.log l on l.workspace_id = r.workspace_id and l.position = r.position order by l.position");
      out.push({ rows: await s.rows(), events: await s.events(), routes });
    });
  }
  return out;
}

test("http and socket envelopes produce identical rows and events", async () => {
  const [http, socket] = await compare(async (s, f) => {
    await s.api.keep();
    for (const env of f.socket) expect(await s.listenPush(env)).toEqual({ committed: true });
  });
  expect(http?.events.length).toBe(4);
  expect(socket).toEqual(http);
}, 30_000);

test("replayed envelopes equal live ones", async () => {
  const [, live] = await compare(async (s, f) => {
    await s.api.keep();
    for (const env of f.socket) expect(await s.listenPush(env)).toEqual({ committed: true });
  });
  const [, replayed] = await compare(async (s, f) => {
    // The shadow week replays while the account is not live.
    await s.w.q("update core.source_accounts set live = false where source = 'test'");
    expect(await s.api.replay(s.w.ws, "test", TEAM, f.socket)).toEqual(f.socket.map(() => ({ committed: true })));
  });
  expect(live?.events.length).toBe(4);
  expect(replayed).toEqual(live);
}, 60_000);

test("a lost lease cancels listen", () =>
  run(async (s) => {
    await s.api.keep();
    const [l] = s.pusher.listens;
    if (!l) throw new Error("listen did not start");
    expect(l.holds()).toBe(true);
    expect(await s.listenPush(message(nowTs()))).toEqual({ committed: true });
    // A module whose listener reported itself degraded does not outlive the listener: a cancelled call can make no host calls.
    await s.w.q("insert into core.module_health (workspace_id, module, detail) values ($1, 'test', 'an app stopped connecting')", [s.w.ws]);
    // Another runtime takes the lease over.
    await s.w.q("update core.source_accounts set lease_holder = 'elsewhere', lease_until = now() + interval '1 hour' where source = 'test'");
    await s.api.keep();
    expect(l.signal.aborted).toBe(true);
    expect(l.holds()).toBe(false);
    expect(await s.w.q("select 1 from core.module_health where module = 'test'")).toHaveLength(0);
    const late = await s.listenPush(message(nowTs(5), "late"));
    expect("kind" in late && late.code).toBe("superseded");
    expect((await s.rows()).map((r) => r.text)).toEqual(["hello"]);
    expect(s.pusher.listens.length).toBe(1);
    expect((await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder).toBe("elsewhere");
  }));

test("a listener that ends unasked is counted by how it ended; a lease another runtime took is a loss, a stop or a disconnect is not", () => {
  const ends: string[] = [];
  observeListenEnds((source, reason) => ends.push(`${source}:${reason}`));
  return run(async (s) => {
    const released = () => until("the lease is given back", async () => (await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder === null);
    await s.api.keep();
    for (const [invoke, reason] of [["worker_restarted", "worker_restarted"], ["timeout", "timeout"], ["cancelled", "replaced"], ["failed", "failed"]]) {
      // A listener already running is let go first (a disconnect: no loss), so the next pass starts one that fails.
      await s.w.q("update core.source_accounts set disconnected_at = now() where source = 'test'");
      await s.api.keep();
      await released();
      await s.w.q("update core.source_accounts set disconnected_at = null where source = 'test'");
      ends.length = 0;
      s.pusher.fails = invoke;
      await s.api.keep();
      await released();
      expect(ends).toEqual([`test:${reason}`]);
      s.pusher.fails = undefined;
    }
    await s.api.keep();
    ends.length = 0;
    await s.w.q("update core.source_accounts set lease_holder = 'elsewhere', lease_until = now() + interval '1 hour' where source = 'test'");
    await s.api.keep();
    expect(ends).toEqual(["test:lease"]);
  }).finally(() => observeListenEnds(undefined));
});

// A second runtime on the same database, its clock moved by `clock.offsetMs`.
async function secondRuntime(s: S) {
  const pusher = fakePusher();
  const clock = { offsetMs: 0 };
  const core = await startCore(s.w.db.url, {
    parts: {},
    body: async () => ({}),
    secret: () => "test-secret-0123456789-0123456789-0123456789",
    now: () => new Date(Date.now() + clock.offsetMs),
    limits: () => ({ dayUsd: 100, monthUsd: 1000 }),
    sources: { ...sourcesOpts(pusher), ws: s.w.ws },
    sourceNeeds: allNeeds,
  });
  if (!core.sources) throw new Error("the second runtime runs no sources");
  return { core, api: core.sources, pusher, clock };
}

test("a lease that expired under a slow keeper is its holder's until another runtime takes it", () =>
  run(async (s) => {
    await s.api.keep();
    const [l] = s.pusher.listens;
    if (!l) throw new Error("listen did not start");
    // The keeper's renewal has not landed for longer than the lease, and nobody else has taken it.
    await s.w.q("update core.source_accounts set lease_until = now() - interval '1 second' where source = 'test'");
    s.w.clock.offsetMs += 61_000;
    expect(l.holds()).toBe(true);
    expect(await s.listenPush(message(nowTs()))).toEqual({ committed: true });
    // Started only now: a runtime's keeper takes an expired lease as soon as it boots.
    const other = await secondRuntime(s);
    try {
      // Now the other runtime takes it: the first one's pushes are refused at once, and its next pass ends the listen.
      other.clock.offsetMs += 61_000;
      await other.api.keep();
      expect(other.pusher.listens.length).toBe(1);
      const late = await s.listenPush(message(nowTs(5), "late"));
      expect("kind" in late && late.code).toBe("superseded");
      await s.api.keep();
      expect(l.signal.aborted).toBe(true);
      expect(l.holds()).toBe(false);
      expect((await s.rows()).map((r) => r.text)).toEqual(["hello"]);
      expect((await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder).toBe(other.api.holder);
    } finally {
      await other.core.close();
    }
  }), 30_000);

test("a listen that ends gives its lease back and the next pass restarts it", () =>
  run(async (s) => {
    s.pusher.ends = true;
    await s.api.keep();
    await until("the lease is given back", async () => (await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder === null);
    // The keeper's own first pass at start may have run a listen too: count from here.
    const ended = s.pusher.listens.length;
    expect(ended).toBeGreaterThanOrEqual(1);
    s.pusher.ends = false;
    await s.api.keep();
    expect(s.pusher.listens.length).toBe(ended + 1);
    expect((await s.w.q("select lease_holder from core.source_accounts where source = 'test'"))[0]?.lease_holder).toBe(s.api.holder);
  }));

test("a route's body cap holds whether or not the length is declared", async () => {
  const http = startHttp({ port: 0 });
  const got: number[] = [];
  http.route("POST", "/small", async (req) => {
    got.push((await req.arrayBuffer()).byteLength);
    return new Response("ok");
  });
  try {
    const over = "x".repeat(64 * 1024 + 1);
    expect((await fetch(`${http.url}/small`, { method: "POST", body: over })).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(over));
        c.close();
      },
    });
    expect((await fetch(`${http.url}/small`, { method: "POST", body: stream })).status).toBe(413);
    expect((await fetch(`${http.url}/small`, { method: "POST", body: "hello" })).status).toBe(200);
    expect(got).toEqual([5]);
  } finally {
    await http.stop();
  }
});

test("one lease holder", async () => {
  const s = await setup();
  // The first runtime holds the lease before there is another to take it: each keeper passes as its runtime starts.
  await s.api.keep();
  const { core: second, api: api2, pusher: other, clock } = await secondRuntime(s);
  try {
    await s.api.keep();
    await api2.keep();
    await s.api.keep();
    expect(s.pusher.listens.length + other.listens.length).toBe(1);
    expect(s.pusher.listens.length).toBe(1);
    // The first runtime dies without giving its lease back.
    const lease = (await s.w.q("select lease_holder, lease_until from core.source_accounts where source = 'test'"))[0];
    await s.w.core.close();
    await s.w.db.owner.tx((tx) => tx.query("update core.source_accounts set lease_holder = $1, lease_until = $2 where source = 'test'", [lease?.lease_holder, lease?.lease_until]));
    await api2.keep();
    expect(other.listens.length).toBe(0);
    clock.offsetMs += 61_000;
    await api2.keep();
    expect(other.listens.length).toBe(1);
    expect((await second.store.pool.query("select lease_holder from core.source_accounts where source = 'test'")).rows[0]?.lease_holder).toBe(api2.holder);
  } finally {
    await second.close();
    await s.w.db.drop();
    await dropModuleRoles(s.w.db.url);
  }
}, 30_000);

test("a module's listen pushes through the kernel, bound to its lease", async () => {
  const h = await hostWorld({ dirs: { official: join(fixtures, "sources") } });
  try {
    const api = h.core.sources;
    if (!api) throw new Error("the module's source did not load");
    // The fixture's connection is its own worker: the kernel connected its source under `local` when it loaded.
    expect(await h.q("select account from core.source_accounts where source = 'pushed'")).toEqual([{ account: "local" }]);
    await api.keep();
    const rows = () => h.q("select channel_id, ts, text from src_pushed.message order by ts");
    await until("the listen's first push commits", async () => (await rows()).length === 1 && (await h.q("select 1 from core.dispositions where why = 'account'")).length === 1);
    expect(await rows()).toEqual([{ channel_id: "c1", ts: "1", text: "message 1" }]);
    expect((await h.q("select kind, source from events.log where source = 'pusher'")).map((e) => `${e.source} ${e.kind}`)).toEqual(["pusher message"]);
    // The lease moves elsewhere: the call is cancelled and its last push lands nothing.
    await h.q("update core.source_accounts set lease_holder = 'elsewhere', lease_until = now() + interval '1 hour' where source = 'pushed'");
    await api.keep();
    await Bun.sleep(500);
    expect((await rows()).map((r) => r.ts)).toEqual(["1"]);
  } finally {
    await h.close();
  }
}, 30_000);

test("a webhook on a path the listener already serves is turned off: the route answers, other webhooks stay", async () => {
  const http = startHttp({ port: 0 });
  try {
    http.route("POST", "/v1/kernel", () => new Response("kernel"));
    const src = (name: string, path: string) => ({ module: "test", connection: "test", decl: testDecl({ name, views: [], reads: {} }), webhook: { path, verify: hmacHook.verify } });
    mountWebhooks(http, { loaded: () => [src("clash", "/v1/kernel"), src("fine", "/fine/hook")], secret: () => undefined } as never);
    expect(await (await fetch(`${http.url}/v1/kernel`, { method: "POST", body: "{}" })).text()).toBe("kernel");
    expect((await fetch(`${http.url}/fine/hook`, { method: "POST", body: "{}" })).status).not.toBe(404);
  } finally {
    await http.stop();
  }
});
