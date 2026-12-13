import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { createECDH, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";
import { z } from "zod";
import { append, recordNotice, type OwnerNotice } from "../../src/events/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { netPolicy } from "../../src/modhost/index.ts";
import { fakeHttp } from "../fakes/http-vendor.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { boardPart } from "../../src/board/index.ts";
import { AttemptId } from "../../src/kinds/index.ts";
import { block, createTask } from "../../src/work/index.ts";

// Owner notices end to end: a `notice.owner` event becomes a `core.notices` row and is delivered through the channels'
// `send_notice` tools as system writes, against fake vendors. The real slack and channel-push modules run unchanged
// (their copies point the Slack API at the fake); three small channel modules test the order and fall-through.

// One world for the file (five modules in one worker take seconds to start): each test starts from a reset of the notices,
// the vendor's record and answers, the channels and the clock. The create-app test goes last: it replaces the owner.
let h: HostWorld | undefined;
let vendor: Awaited<ReturnType<typeof fakeHttp>> | undefined;
let shared: Awaited<ReturnType<typeof boot>>;
const DEFAULT_CHANNELS = ["ch-a", "ch-b", "ch-s"];
beforeAll(async () => {
  shared = await boot({ http: true, review: true, origin: "https://203.0.113.9" });
}, 120_000);
afterAll(async () => {
  await h?.close();
  await vendor?.close();
  h = undefined;
  vendor = undefined;
});
beforeEach(async () => {
  const { x, v } = shared;
  x.clock.offsetMs = 0;
  v.seen.length = 0;
  v.state.answer = () => ({ status: 200, body: {} });
  for (const sql of ["delete from core.notices", "update core.notice_cursor set last_channel = null, digest_date = null", "delete from core.push_subscriptions", "delete from core.connection_owners where connection = 'slack'"]) await x.db.owner.pool.query(`${sql}${sql.includes(" where ") ? " and" : " where"} workspace_id = $1`, [x.ws]);
  await x.db.owner.pool.query('delete from "mod_slack".owner_dm');
  await setChannels(x, DEFAULT_CHANNELS);
});

const MODULES = new URL("../../modules/", import.meta.url).pathname;
const CHANNEL_WORKER = `import { defineModule } from "@aidenhq/core-sdk";
export default defineModule({ plans: { CONN: { send_notice: (a) => ({ requests: [{ method: "POST", path: "/CONN", body: { text: a.text } }] }), send_typing: () => ({ requests: [{ method: "POST", path: "/CONN-typing", body: {} }] }) } } });
`;

// A channel module of the test's own: one http connection whose notice posts its text to /<name> on the fake.
function channelModule(root: string, name: string, base: string, silent = false, order?: number, typing = false) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  const conn = name.replace(/-/g, "_");
  writeFileSync(
    join(dir, "manifest.yaml"),
    `protocol: 2
version: 1.0.0
core: ^3.0.0
name: ${name}
title: Channel ${name}
description: A notice channel written by a test.
worker: { entry: src/main.ts }
connections:
  ${conn}:
    transport: { kind: http, base: "${base}", auth: { kind: none } }
    tools: { write: [send_notice${typing ? ", send_typing" : ""}] }
    sends:
      send_notice: { none: "notices to the owner's own test channel", verify: { format: json, content: { arg: text, at: /text } } }${typing ? `
      send_typing: { none: "typing in the owner's own test channel", verify: { format: json, routes: ["POST /${name}-typing"] } }` : ""}
    channel: { send: send_notice, silent: ${silent}${order === undefined ? "" : `, order: ${order}`}${typing ? ", typing: send_typing" : ""} }
`,
  );
  writeFileSync(join(dir, "src", "main.ts"), CHANNEL_WORKER.replaceAll("/CONN", `/${name}`).replaceAll("CONN", conn));
}

// The real slack and channel-push modules, the Slack API pointed at the fake.
function realModules(root: string, base: string, host: string) {
  for (const m of ["slack", "channel-push"]) {
    cpSync(join(MODULES, m), join(root, m), { recursive: true });
    const file = join(root, m, "manifest.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace(/\nrequires:\n(?: {2}- [a-z-]+\n)+/, "\n").replaceAll("base: https://slack.com/api", `base: "${base}/api"`).replaceAll("- slack.com", `- "${host}"`));
  }
}

async function boot(o: { http?: boolean; review?: boolean; origin?: string } = {}) {
  vendor = await fakeHttp();
  const host = `127.0.0.1:${vendor.port}`;
  const root = mkdtempSync(join(tmpdir(), "ahq-notify-"));
  realModules(root, vendor.url, host);
  channelModule(root, "ch-a", vendor.url, false, 2);
  channelModule(root, "ch-b", vendor.url, false, 1);
  channelModule(root, "ch-s", vendor.url, true, 3);
  channelModule(root, "ch-t", vendor.url, false, 4, true);
  const x = await hostWorld({
    dirs: { official: root },
    livenessMs: 10_000,
    ...(o.http ? { parts: { board: boardPart }, withBoard: o.origin ? { listen: { port: 0 }, origin: o.origin } : true } : {}),
    ...(o.review ? { review: async () => ({ decision: "approve" as const, reason: "test" }) } : {}),
    net: netPolicy({ allow: [host], allowHttp: true }),
    credentials: { "slack_bot/default": { authorization: "Bearer xoxb-test" }, "slack_config/default": { authorization: "Bearer xoxe.xoxp-test" } },
  });
  h = x;
  const loaded = await x.q("select name, state, why from core.modules where workspace_id = $1 and state <> 'loaded'", [x.ws]);
  if (loaded.length) throw new Error(`modules did not load: ${JSON.stringify(loaded)}`);
  await x.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('slack_bot', 'slack_config')", [x.ws]);
  await setChannels(x, DEFAULT_CHANNELS);
  return { x, v: vendor };
}

// The shared world with the channels a test names (a test that names none keeps the default three).
async function world(o: { modules?: string[] } = {}) {
  if (o.modules) await setChannels(shared.x, o.modules);
  return shared;
}

async function setChannels(x: HostWorld, modules: string[]) {
  await x.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'channels', $2) on conflict (workspace_id, key) do update set value = excluded.value", [x.ws, JSON.stringify(modules)]);
  await x.db.owner.pool.query("select pg_notify('core_settings', $1)", [x.ws]);
  await until("the channels setting", async () => JSON.stringify(x.core.view.get(x.ws, "channels")) === JSON.stringify(modules));
}

// Today's digest has gone (the owner's zone is UTC): routine notices now wait for tomorrow's.
const digestSent = async (x: HostWorld) => {
  await x.db.owner.pool.query("insert into core.settings (workspace_id, key, value) values ($1, 'timezone', '\"UTC\"') on conflict (workspace_id, key) do update set value = excluded.value", [x.ws]);
  await x.db.owner.pool.query("insert into core.notice_cursor (workspace_id, digest_date) values ($1, to_char(now() at time zone 'utc', 'YYYY-MM-DD')) on conflict (workspace_id) do update set digest_date = excluded.digest_date", [x.ws]);
};
// The next owner-local day's 9:00 has come.
const nextMorning = (x: HostWorld) => {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(10, 0, 0, 0);
  x.clock.offsetMs = tomorrow.getTime() - Date.now();
};

let n = 0;
const notice = (x: HostWorld, notice: OwnerNotice, task?: TaskId) =>
  x.db.store.tx((tx) => recordNotice(tx, x.ws, { source: "core", key: `n:${++n}`, actor: { kind: "system" }, ...(task ? { task } : {}), notice }));
const pass = async (x: HostWorld) => {
  const notices = x.core.notices;
  if (!notices) throw new Error("notices are not running");
  await notices.pass();
};
const notices = (x: HostWorld) => x.q("select * from core.notices where workspace_id = $1 order by created_at", [x.ws]);
const paths = () => (vendor?.seen ?? []).map((r) => r.path);

test("notify falls through on failure and stops on unknown", async () => {
  const { x, v } = await world();
  // ch-a refuses (403: nothing happened), ch-b takes the request and drops the connection (it may have posted).
  v.state.answer = (r) => (r.path === "/ch-a" ? { status: 403, body: { error: "no" } } : r.path === "/ch-b" ? { drop: true } : { status: 200, body: {} });
  await notice(x, { kind: "alert", text: "The build is red." });
  await pass(x);
  const [row] = await notices(x);
  expect([row?.state, row?.channel, paths()]).toEqual(["unknown", "ch-b", ["/ch-a", "/ch-b"]]);
  // A decision tries the silent channel last; nothing retries an unknown one.
  v.state.answer = (r) => (r.path === "/ch-s" ? { status: 200, body: {} } : { status: 403, body: {} });
  await notice(x, { kind: "decision", text: "Ship it?", questions: ["Yes", "Not yet"] });
  await pass(x);
  expect(paths()).toEqual(["/ch-a", "/ch-b", "/ch-a", "/ch-b", "/ch-s"]);
  expect((await notices(x)).map((r) => r.state)).toEqual(["unknown", "delivered"]);
});

test("with no channels saved, a notice tries every channel in the order the modules declare", async () => {
  const { x, v } = await world();
  await x.db.owner.pool.query("delete from core.settings where workspace_id = $1 and key = 'channels'", [x.ws]);
  await x.db.owner.pool.query("select pg_notify('core_settings', $1)", [x.ws]);
  await until("the channels setting is unsaved", async () => x.core.view.get(x.ws, "channels") === undefined);
  v.state.answer = (r) => (r.path === "/ch-b" ? { status: 403, body: { error: "no" } } : { status: 200, body: {} });
  await notice(x, { kind: "alert", text: "The build is red." });
  await pass(x);
  // ch-b declares 1 and ch-a 2: declared order, not the folder names'.
  expect(paths()).toEqual(["/ch-b", "/ch-a"]);
});

test("identical text on two tasks reaches the owner twice", async () => {
  const { x } = await world();
  const agent = await x.agent("mailer");
  const [t1, t2] = [await x.task(agent), await x.task(agent)];
  await notice(x, { kind: "alert", text: "Deploy finished." }, t1);
  await notice(x, { kind: "alert", text: "Deploy finished." }, t2);
  await notice(x, { kind: "alert", text: "Deploy finished." }, t1);
  // Only the notice recorder writes a notice: a module's own event of that kind is refused.
  await expect(x.db.store.tx((tx) => append(tx, x.ws, { source: "ch-a", sourceId: "forged", kind: "notice.owner", actor: { kind: "system" }, body: { kind: "alert", text: "Forged." } }))).rejects.toThrow("recordNotice");
  await pass(x);
  expect((await notices(x)).map((r) => r.state)).toEqual(["delivered", "delivered", "duplicate"]);
  expect(paths()).toEqual(["/ch-a", "/ch-a"]);
});

test("a queued notice is delivered once a channel recovers", async () => {
  const { x, v } = await world();
  v.state.answer = () => ({ status: 403, body: {} });
  await notice(x, { kind: "alert", text: "Backups are failing." });
  await pass(x);
  const [queued] = await notices(x);
  expect([queued?.state, queued?.attempts]).toEqual(["queued", 1]);
  // The backoff has passed and ch-b is back.
  v.state.answer = (r) => (r.path === "/ch-b" ? { status: 200, body: {} } : { status: 403, body: {} });
  await x.q("update core.notices set next_at = now() - interval '1 second' where workspace_id = $1", [x.ws]);
  await pass(x);
  await pass(x);
  const [done] = await notices(x);
  expect([done?.state, done?.channel]).toEqual(["delivered", "ch-b"]);
  expect(paths().filter((p) => p === "/ch-b")).toHaveLength(2);
  const recent = await x.db.store.tx(async (tx) => (await import("../../src/notify/index.ts")).recentNotices(tx, x.ws, new Date(), 50).then((rs) => rs.map((r) => r.notice)));
  expect(recent.map((r) => [r.text, r.state])).toEqual([["Backups are failing.", "delivered"]]);
});

test("a notice held past an outage is re-checked: a question still open goes, a settled one and old news do not", async () => {
  const { x, v } = await world();
  const agent = await x.agent("outage-sender");
  const [open, closed] = [await x.task(agent), await x.task(agent)];
  const ask = (task: TaskId, wait: string, text: string) => x.db.store.tx((tx) => recordNotice(tx, x.ws, { source: "core", key: `requester:${wait}`, actor: { kind: "system" }, task, notice: { kind: "decision", text } }));
  v.state.answer = () => ({ status: 403, body: {} });
  await x.q("update core.tasks set status = 'waiting_owner', waiting_on = jsonb_build_object('kind', 'reply', 'wait', 'w-open') where workspace_id = $1 and id = $2", [x.ws, open]);
  await ask(open, "w-open", "Still open?");
  await ask(closed, "w-gone", "Already settled?");
  await notice(x, { kind: "report", text: "Last night's report." });
  await notice(x, { kind: "reply", text: "The answer." });
  await pass(x);
  expect((await notices(x)).map((r) => r.state)).toEqual(["queued", "queued", "queued", "queued"]);
  // The channels are back a day later; the second question was answered meanwhile (its task no longer waits on it).
  v.state.answer = () => ({ status: 200, body: {} });
  v.seen.length = 0;
  x.clock.offsetMs = 26 * 3_600_000;
  await x.q("update core.notices set next_at = now() - interval '1 second' where workspace_id = $1", [x.ws]);
  await pass(x);
  const rows = await notices(x);
  expect(rows.map((r) => [r.text, r.state])).toEqual([["Still open?", "delivered"], ["Already settled?", "duplicate"], ["Last night's report.", "digest"], ["The answer.", "delivered"]]);
  expect(v.seen.map((r) => String(JSON.parse(r.body.toString("utf8")).text)).sort()).toEqual(["Still open?", "The answer."]);
});

test("typing is sent again while the chat run is live, and stops when it ends", async () => {
  const { x, v } = await world({ modules: ["ch-t"] });
  const agent = await x.agent("typist");
  const task = await x.task(agent);
  const id = `typing-${++n}`;
  await x.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [x.ws, id, agent, task]);
  await x.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority) select $1, $2, $3, $4, $2, $2, 'owner'", [x.ws, id, agent, task]);
  await x.db.store.tx((tx) => append(tx, x.ws, { source: "core", sourceId: `chat.working:${id}`, kind: "chat.working", actor: { kind: "system" }, taskId: task, body: { connection: "ch_t" } }));
  const typing = () => paths().filter((p) => p === "/ch-t-typing").length;
  await until("the first typing", async () => (await pass(x), typing() >= 1), 10_000);
  await until("typing again while the run is live", async () => typing() >= 3, 15_000);
  // The run ends: no more.
  await x.q("update core.attempts set state = 'done', ended_at = now() where workspace_id = $1 and id = $2", [x.ws, id]);
  // The sends in flight at the end land; after that the count holds for longer than one interval.
  let last = typing();
  let since = Date.now();
  await until("typing has stopped", async () => {
    if (typing() !== last) [last, since] = [typing(), Date.now()];
    return Date.now() - since > 6_000;
  }, 30_000);
}, 60_000);

test("a chat reply goes at once, to the channel it answers first, in every round", async () => {
  const { x, v } = await world();
  v.state.answer = () => ({ status: 403, body: {} });
  await notice(x, { kind: "reply", text: "Here is the answer.", via: "ch_b" });
  await pass(x);
  expect(paths()).toEqual(["/ch-b", "/ch-a", "/ch-s"]);
  // A retry round keeps the answered channel first.
  v.state.answer = (r) => (r.path === "/ch-b" ? { status: 200, body: {} } : { status: 403, body: {} });
  await x.q("update core.notices set next_at = now() - interval '1 second' where workspace_id = $1", [x.ws]);
  await pass(x);
  await pass(x);
  expect(paths().slice(3)).toEqual(["/ch-b"]);
  expect((await notices(x)).map((r) => [r.state, r.channel])).toEqual([["delivered", "ch-b"]]);
  // The owner asked on a channel their setting leaves out: the reply still goes there first.
  await setChannels(x, ["ch-a"]);
  await notice(x, { kind: "reply", text: "And this one.", via: "ch_b" });
  await pass(x);
  expect(paths().at(-1)).toBe("/ch-b");
});

test("routine notices wait for the digest, and the owner's last channel goes first", async () => {
  const { x } = await world();
  await digestSent(x);
  // The owner wrote on ch-b (an attested message on its connection): it goes first from now on.
  await x.db.store.tx((tx) => append(tx, x.ws, { source: "test", sourceId: "owner-msg", kind: "message", actor: { kind: "connector", connection: "ch_b", externalId: "u1", attestedOwner: true }, body: {} }));
  await notice(x, { kind: "done", text: "Report filed." });
  await notice(x, { kind: "info", text: "A new release is out." });
  await notice(x, { kind: "alert", text: "Disk is full." });
  await pass(x);
  expect((await notices(x)).map((r) => r.state)).toEqual(["digest", "digest", "delivered"]);
  expect(paths()).toEqual(["/ch-b"]);
  // The next owner-local day's 9:00 has come: one digest goes, and the routine rows are in it.
  nextMorning(x);
  await pass(x);
  const rows = await notices(x);
  expect(rows.map((r) => r.state)).toEqual(["digested", "digested", "delivered", "delivered"]);
  expect(String(rows[3]?.text)).toBe("Digest: 2 updates\n\n- Report filed.\n- A new release is out.");
  expect(paths()).toEqual(["/ch-b", "/ch-b"]);
});

// A wait on the owner: their task that agent work is blocked on. It pages once, when it first blocks, and the daily digest says what
// is still owed; an agent's own reply wait is not the owner's.
test("an owner task that first blocks agent work pages once, and the digest says what is still waiting on the owner", async () => {
  const { x } = await world();
  await digestSent(x);
  const agent = await x.agent("planner");
  const by = { kind: "agent" as const, agent, attempt: AttemptId.parse(crypto.randomUUID()) };
  const parent = await x.task(agent, { title: "Plan the launch" });
  await x.settled(parent);
  // Filed under the agent's open task: it pushes nothing (the digest counts it).
  const ask = await x.tx((t) => createTask(t, { title: "Approve the budget", assignee: { user: x.ownerId }, parent, by, authority: "owner" }));
  const pages = async () => (await x.events("notice.owner")).filter((e) => String(e.body.text).startsWith("Waiting on you"));
  expect(await pages()).toHaveLength(0);
  // The agent's task blocks on it: that is when the wait starts, and the owner is paged once, however often it is blocked again.
  await x.tx((t) => block(t, parent, [ask], { actor: by, authority: "owner" }));
  expect(await pages()).toHaveLength(1);
  await x.tx((t) => block(t, parent, [ask], { actor: by, authority: "owner" }));
  expect(await pages()).toHaveLength(1);
  // An agent's own reply wait is not the owner's.
  const other = await x.agent("other");
  await x.tx((t) => createTask(t, { title: "Child waits on parent", assignee: { agent: other }, by: x.owner, authority: "owner", waiting: { kind: "reply", run: "r2", wait: "o:reply:p", requester: { kind: "agent", agent, task: parent } } }));
  nextMorning(x);
  await pass(x);
  const digest = (await notices(x)).find((r) => String(r.source).startsWith("digest:"));
  expect(String(digest?.text)).toMatch(/Still waiting on you: 1 item, the oldest for \d+ days?/);
  // The world is shared: what this test left waiting goes with it.
  await x.db.owner.pool.query("delete from core.task_blockers where workspace_id = $1", [x.ws]);
  await x.db.owner.pool.query("update core.tasks set assignee_user_id = null, assignee_agent_id = $2, status = 'cancelled', waiting_on = null where workspace_id = $1 and assignee_user_id is not null", [x.ws, agent]);
});

test("slack and push deliver notices", async () => {
  const { x, v } = await world({ modules: ["slack"] });
  v.state.answer = () => ({ status: 200, body: { ok: true, ts: "1.2" } });
  // Not paired yet: Slack refuses the notice, so it waits.
  await notice(x, { kind: "alert", text: "Prod is *down*." });
  await pass(x);
  expect((await notices(x))[0]?.state).toBe("queued");
  // The owner pairs: the kernel records who, and the module the DM they paired in.
  await x.db.owner.pool.query("insert into core.connection_owners (workspace_id, connection, identity) values ($1, 'slack', 'U0OWNER1')", [x.ws]);
  await x.db.owner.pool.query('insert into "mod_slack".owner_dm (owner, channel) values ($1, $2)', ["U0OWNER1", "D0OWNER1"]);
  await x.q("update core.notices set next_at = now() - interval '1 second' where workspace_id = $1", [x.ws]);
  await pass(x);
  await pass(x);
  expect((await notices(x))[0]?.state).toBe("delivered");
  const sent = v.seen.at(-1);
  const body: unknown = JSON.parse(sent?.body.toString() ?? "{}");
  expect([sent?.path, sent?.headers.authorization]).toEqual(["/api/chat.postMessage", "Bearer xoxb-test"]);
  expect(body).toMatchObject({ channel: "D0OWNER1", text: "Prod is *down*.", blocks: [{ type: "header" }, { type: "section" }] });
  expect(body).not.toHaveProperty("thread_ts");
  // A reply the owner asked for in a thread goes to that thread, on that channel, not the DM's timeline.
  await notice(x, { kind: "reply", text: "Here it is.", via: "slack", channel: "C0TEAM123", thread: "1712345678.123456" });
  await pass(x);
  const threaded = JSON.parse(v.seen.at(-1)?.body.toString() ?? "{}");
  expect(threaded).toMatchObject({ channel: "C0TEAM123", thread_ts: "1712345678.123456", text: "Here it is." });
  expect((await notices(x))[1]?.state).toBe("delivered");
  // Slack's 200 with `"ok": false` is a refusal: nothing was posted, so the next channel gets it.
  await setChannels(x, ["slack", "ch-a"]);
  v.state.answer = (r) => (r.path === "/api/chat.postMessage" ? { status: 200, body: { ok: false, error: "channel_not_found" } } : { status: 200, body: {} });
  await notice(x, { kind: "alert", text: "Still down." });
  await pass(x);
  expect([(await notices(x))[2]?.state, (await notices(x))[2]?.channel]).toEqual(["delivered", "ch-a"]);
  // An `ok: false` Slack may have acted on (internal_error) is unknown: no second channel.
  v.state.answer = (r) => (r.path === "/api/chat.postMessage" ? { status: 200, body: { error: "internal_error", ok: false } } : { status: 200, body: {} });
  await notice(x, { kind: "alert", text: "Down again." });
  await pass(x);
  expect([(await notices(x))[3]?.state, (await notices(x))[3]?.channel]).toEqual(["unknown", "slack"]);

  // Push: the plan names every device; the kernel encrypts each and signs VAPID, so the worker never holds a key.
  await setChannels(x, ["channel-push"]);
  const vapid = generateVAPIDKeys();
  x.vault.put("vapid.json", JSON.stringify({ ...vapid, subject: "mailto:owner@example.test" }));
  for (const id of ["phone", "laptop"]) {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    await x.q("insert into core.push_subscriptions (workspace_id, id, endpoint, p256dh, auth) values ($1, $2, $3, $4, $5)", [x.ws, id, `${v.url}/push/${id}`, ua.getPublicKey().toString("base64url"), randomBytes(16).toString("base64url")]);
  }
  v.state.answer = (r) => (r.path === "/push/laptop" ? { status: 410, body: {} } : { status: 201, body: {} });
  await notice(x, { kind: "decision", text: "Approve the deploy?" });
  await pass(x);
  expect((await notices(x))[4]?.state).toBe("delivered");
  const pushes = v.seen.filter((r) => r.path.startsWith("/push/"));
  expect(pushes.map((r) => r.path).sort()).toEqual(["/push/laptop", "/push/phone"]);
  expect(pushes.every((r) => /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/.test(String(r.headers.authorization)) && r.headers["content-encoding"] === "aes128gcm")).toBe(true);
  // The stored write holds no key, only the subscription ids (a 410 forgets its device: push-approvals asserts that).
  // The device that took it records its last good delivery.
  expect((await x.q("select last_ok from core.push_subscriptions where id = 'phone'"))[0]?.last_ok).toBeInstanceOf(Date);
  const [write] = await x.q("select rendered from core.writes where workspace_id = $1 and connection = 'push'", [x.ws]);
  expect(JSON.stringify(write?.rendered)).not.toContain(vapid.privateKey);
  // A notice longer than a push payload holds goes clipped, and verify accepts exactly that clip.
  await notice(x, { kind: "alert", text: `Long report: ${'é"\\\n'.repeat(700)}` });
  await pass(x);
  expect((await notices(x))[5]?.state).toBe("delivered");
  const [long] = await x.q("select rendered from core.writes where workspace_id = $1 and connection = 'push' order by created_at desc limit 1", [x.ws]);
  const clipped = z.object({ requests: z.array(z.object({ webpush: z.object({ payload: z.object({ body: z.string() }) }) })) }).parse(long?.rendered).requests[0]?.webpush.payload.body ?? "";
  expect([Buffer.byteLength(JSON.stringify(clipped)) <= 2_402, clipped.endsWith("…")]).toEqual([true, true]);
});

test("a test goes through one channel alone and reports what it answered", async () => {
  const { x, v } = await world({ modules: ["ch-a", "ch-b"] });
  const notices = x.core.notices;
  if (!notices) throw new Error("notices are not running");
  v.state.answer = (r) => (r.path === "/ch-b" ? { status: 403, body: { error: "no" } } : { status: 200, body: {} });
  expect(await notices.test("ch-b")).toEqual({ sent: false, reason: expect.any(String) });
  expect(await notices.test("ch-a")).toEqual({ sent: true });
  expect(await notices.test("nothing")).toEqual({ sent: false, off: true, reason: "that channel isn't installed" });
  // Not a notice: nothing is recorded or queued.
  expect(await x.q("select 1 from core.notices where workspace_id = $1", [x.ws])).toEqual([]);
  expect(paths()).toEqual(["/ch-b", "/ch-a"]);
});

test("slack_post goes out exactly as signed, and a user id opens the DM when it is sent", async () => {
  const { x, v } = await world();
  v.state.answer = (r) => (r.path === "/api/conversations.open" ? { status: 200, body: { ok: true, channel: { id: "D0DM0001" } } } : { status: 200, body: { ok: true, ts: "1.2" } });
  const agent = await x.agent("chaser");
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_bot', 'slack_post')", [x.ws, agent]);
  const post = async (args: unknown) => {
    let result: unknown;
    x.bodies.set(agent, async (a) => ((result = await a.tool("slack_post", { connection: "slack_bot", tool: "slack_post", args })), {}));
    await x.task(agent);
    return until("the post", async () => result, 20_000);
  };
  expect(await post({ channel: "C0CHAN001", text: "Build is green." })).toMatchObject({ kind: "ok" });
  expect(await post({ channel: "U0PERSON1", text: "Can you review #12?" })).toMatchObject({ kind: "ok" });
  expect(await post({ channel: "C0CHAN001", text: "Heads up <!here>" })).toMatchObject({ kind: "refused" });
  const bodies = v.seen.map((r) => [r.path, JSON.parse(r.body.toString()) as Record<string, unknown>] as const);
  expect(bodies.map(([p, b]) => [p, b.channel ?? b.users])).toEqual([
    ["/api/chat.postMessage", "C0CHAN001"],
    ["/api/conversations.open", "U0PERSON1"],
    ["/api/chat.postMessage", "D0DM0001"],
  ]);
  // The agent's words, then the kernel's signature, exactly as recorded.
  expect(String(bodies[2]?.[1].text)).toStartWith("Can you review #12?\n\n");
  const signed = await x.q("select args->>'text' as text from core.writes where workspace_id = $1 and tool = 'slack_post' and args->>'channel' = 'U0PERSON1'", [x.ws]);
  expect(signed[0]?.text).toBe(bodies[2]?.[1].text);
});

test("the digest lists a notice once, and not at all when the owner was already told it as an alert (by dedupe key or by the connection it is about)", async () => {
  const { x } = await world();
  await digestSent(x);
  // Each notice is recorded, then every row is aged an hour, so the next is past the 10 minutes a repeat is refused within.
  const tell = async (n: OwnerNotice) => {
    await notice(x, n);
    await pass(x);
    await x.q("update core.notices set created_at = created_at - interval '1 hour' where workspace_id = $1", [x.ws]);
  };
  // The same line twice, past the 10 minutes a repeat is refused within: one line of the digest. The same key worded anew
  // replaces the earlier line.
  await tell({ kind: "info", text: "GitHub org agglayer needs SSO." });
  await tell({ kind: "info", text: "GitHub org agglayer needs SSO." });
  await tell({ kind: "info", text: "Brief ready.", dedupe_key: "brief" });
  await tell({ kind: "info", text: "Brief updated: two items settled.", dedupe_key: "brief" });
  await tell({ kind: "info", text: "Nothing else repeats." });
  // The owner was told this one as an alert, whatever its words.
  await tell({ kind: "info", text: "Disk is nearly full.", dedupe_key: "disk" });
  await tell({ kind: "alert", text: "Disk is full: free some space.", dedupe_key: "disk" });
  // News after an alert of the same key is still news.
  await tell({ kind: "info", text: "Disk space is back.", dedupe_key: "disk" });
  // A connection's need raised as news, then told as an alert about the same connection: the alert covers it.
  await tell({ kind: "info", text: "Slack needs connecting again.", subject: "connection:slack" });
  await tell({ kind: "alert", text: "Slack lost its credential: reconnect it in Settings.", subject: "connection:slack" });
  nextMorning(x);
  await pass(x);
  const rows = await notices(x);
  const digest = rows.find((r) => r.kind === "report");
  expect(String(digest?.text)).toBe("Digest: 4 updates\n\n- GitHub org agglayer needs SSO.\n- Brief updated: two items settled.\n- Nothing else repeats.\n- Disk space is back.");
  expect(rows.filter((r) => r.state === "duplicate").length).toBe(4);
});

test("slack create-app is an owner write, and the new app's credentials are saved for the sign-in, never recorded", async () => {
  // On a board at an https IPv4 address: Slack refuses an IP as a redirect host, so the app is made with the sign-in name.
  const { x, v } = await world();
  const SIGNING = "0123456789abcdef0123456789abcdef";
  v.state.answer = () => ({ status: 200, body: { ok: true, app_id: "A0APP123", credentials: { client_id: "1.2", client_secret: "app-secret-value", verification_token: "verify-value", signing_secret: SIGNING } } });
  const http = x.core.http;
  if (!http) throw new Error("no http listener");
  const id = x.core.identity;
  await x.db.owner.tx((tx) => tx.query("delete from core.users where id = $1", [x.ownerId]));
  const owner = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
  const user = await id.signUp(x.ws, owner, "owner");
  if (typeof user !== "string") throw new Error(user.why);
  const enrolled = await id.enrollTotp(owner);
  if (!("uri" in enrolled)) throw new Error(enrolled.why);
  const signedIn = await id.signIn({ ...owner, totp: await createOTP(base32.decode(new URL(enrolled.uri).searchParams.get("secret") ?? "")).totp() });
  if (!("cookie" in signedIn)) throw new Error(signedIn.why);
  const press = (cookie: string, request = "press-0001") =>
    fetch(`${http.url}/api/connections/setup/slack`, { method: "POST", headers: { cookie, origin: "https://203.0.113.9", "content-type": "application/json" }, body: JSON.stringify({ flow: "slack", step: "create_app", request, input: { name: "Acme" } }) });

  // No owner session: refused, and nothing reaches Slack.
  expect((await press("")).status).toBe(401);
  expect(v.seen).toEqual([]);
  // An agent may not press it either, even with a grant.
  const agent = await x.agent("presser");
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack_config', 'create_app')", [x.ws, agent]);
  let refused: unknown;
  x.bodies.set(agent, async (a) => ((refused = await a.tool("create_app", { connection: "slack_config", tool: "create_app", args: { part: "basic" } })), {}));
  await x.task(agent);
  expect(await until("the agent's call", async () => refused)).toMatchObject({ kind: "refused", code: "owner_only" });
  expect(v.seen).toEqual([]);

  // The owner's press: one owner write, sent once; a retried press answers with the same write.
  const r = await press(signedIn.cookie);
  expect(r.status).toBe(200);
  expect(await press(signedIn.cookie)).toMatchObject({ status: 200 });
  expect(v.seen.map((s) => s.path)).toEqual(["/api/apps.manifest.create"]);
  const manifest: unknown = JSON.parse(String((JSON.parse(v.seen[0]?.body.toString() ?? "{}") as { manifest?: string }).manifest));
  expect(manifest).toMatchObject({ display_information: { name: "AidenHQ (acme)" } });
  expect(manifest).toMatchObject({ oauth_config: { redirect_urls: ["http://localhost:3121/slack/callback", "https://0-signin.203-0-113-9.sslip.io/slack/callback"] } });
  // The app's new secrets are never recorded: only the kept fields of Slack's answer.
  const writes = await x.q("select origin, state, outcome from core.writes where workspace_id = $1 and tool = 'create_app'", [x.ws]);
  expect(writes).toEqual([{ origin: { kind: "owner", user }, state: "delivered", outcome: { ok: true, app_id: "A0APP123" } }]);
  // The client id and signing secret are the sign-in's and the webhook's now: nothing to copy by hand. The app's id is remembered,
  // so the sign-in installs its bot and the setup links open the app.
  expect([x.vault.vault.get("secrets/slack/slack_client_id"), x.vault.vault.get("secrets/slack/slack_signing_secret")]).toEqual(["1.2", SIGNING]);
  await until("the app id remembered", async () => x.core.view.get(x.ws, "slack_app_id") === "A0APP123");
  // An agent's own app (the Slack page) never touches the instance's sign-in.
  v.state.answer = () => ({ status: 200, body: { ok: true, app_id: "A0AGENT", credentials: { client_id: "9.9", client_secret: "other", verification_token: "v", signing_secret: "f".repeat(32) } } });
  const page = await fetch(`${http.url}/api/pages/slack/tools/create_agent_app`, { method: "POST", headers: { cookie: signedIn.cookie, origin: "https://203.0.113.9", "content-type": "application/json" }, body: JSON.stringify({ arguments: { agent: { key: "aria", name: "Aria" } }, request: "page-press-0001" }) });
  expect(page.status).toBe(200);
  expect([x.vault.vault.get("secrets/slack/slack_client_id"), x.vault.vault.get("secrets/slack/slack_signing_secret"), x.core.view.get(x.ws, "slack_app_id")]).toEqual(["1.2", SIGNING, "A0APP123"]);
  // A credential Slack answered but that can't be saved never fails the delivered write: the press reports it for the owner to paste.
  v.state.answer = () => ({ status: 200, body: { ok: true, app_id: "A0APP124", credentials: { client_id: "2.3", client_secret: "app-secret-value", verification_token: "verify-value", signing_secret: "not-a-signing-secret" } } });
  const late = await press(signedIn.cookie, "press-0002");
  expect(late.status).toBe(200);
  expect(await late.json()).toMatchObject({ result: { app_id: "A0APP124", unsaved: [{ secret: "slack_signing_secret" }] } });
  expect([x.vault.vault.get("secrets/slack/slack_client_id"), x.vault.vault.get("secrets/slack/slack_signing_secret")]).toEqual(["2.3", SIGNING]);
});
