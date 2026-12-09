import { expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppStatus } from "../../launcher/protocol.ts";
import { GATE_HEADER, gateSecret } from "../../src/modhost/index.ts";
import type { AppImages } from "../../src/runtime/index.ts";
import type { JobOutcome, JobPort, JobRun } from "../../src/sandbox/index.ts";
import { until } from "../until.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { eventsMark, moduleTables, sharedWorld, snapshotTables } from "../shared-flow-world.ts";

// app_page_canary (legacy apps-mcp canary.ts, kernel test-session.ts): the kernel mints a test-user session for the calling
// agent's own open task, runs its own renderer on the canary's network with the one-time handoff code only in the job's
// input, and revokes the session after, whatever happened. The fake job plays the browser against the kernel's own gate
// routes, as the gate's test door would: the handoff, the session check and the page's feedback signal.

const MODULES = join(import.meta.dir, "../../modules");
const RUN = join(fixtures, "apps-run");
const RENDER = join(fixtures, "apps-render");
const IMAGE = "example.test/computer@sha256:" + "c".repeat(64);
const HOST = "site.apps.example.test";
const EMAIL = "canary@aidenhq.test";

function fakePort(): AppPort {
  const now = new Map<string, AppStatus>();
  return {
    async start(name, gen, spec) {
      const s: AppStatus = { gen, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: `10.232.0.8:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    async stop() {},
    async status(name) {
      return now.get(name) ?? null;
    },
    async logs() {
      return "";
    },
  };
}

type Browser = (job: JobRun, input: Record<string, unknown>) => Promise<{ output: unknown; log?: string }>;
function fakeJobs() {
  const runs: JobRun[] = [];
  // Until a test says otherwise: a page check (the deploy's own) finds the app refusing every probe, any other job has no browser.
  const idle: Browser = async (_job, input) => ({ output: Array.isArray(input.probes) ? { probes: input.probes.map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] } : { error: "no browser" } });
  let browser = idle;
  const jobs: JobPort = {
    async run(job): Promise<JobOutcome> {
      runs.push(job);
      const r = await browser(job, JSON.parse(job.input));
      return { exitCode: 0, timedOut: false, output: r.output === undefined ? null : JSON.stringify(r.output), log: r.log ?? "" };
    },
  };
  return { jobs, runs, browser: (f: Browser) => (browser = f), reset: () => ((browser = idle), (runs.length = 0)) };
}

async function makeWorld() {
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-canary-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const fake = fakeJobs();
  const images: AppImages = { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), image: async (_app, sha) => ({ image: `example.test/site@sha256:${"1".repeat(64)}`, sha: sha ?? "a".repeat(40) }) };
  const w = await hostWorld({ http: true, livenessMs: 30_000, dirs: { official, local: join(RENDER, "local") }, apps: { port: fakePort(), images, toolsUrl: "http://gate:3131/apps/v1", jobs: fake.jobs, renderImage: IMAGE } });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  const deployed = await w.core.writes.moduleWrite(w.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "deploy-site", connection: "apps", tool: "app_deploy", args: { name: "site" } });
  if (deployed.kind !== "ok" || !JSON.stringify(deployed.result).includes('"ok":true')) throw new Error(`deploy: ${JSON.stringify(deployed)}`);
  // The deploy's own page check is not a canary run.
  fake.runs.length = 0;
  await w.q("insert into core.app_access (workspace_id, app, host) values ($1, 'site', $2)", [w.ws, HOST]);
  const http = w.core.http;
  if (!http) throw new Error("no listener");
  const secret = gateSecret(w.vault.vault);
  // The gate's calls to the kernel, as the test door makes them.
  const gate = async (path: string, body: unknown) => {
    const r = await fetch(`${http.url}${path}`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: secret }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => undefined) };
  };
  const setting = async (key: string, value: unknown) => {
    const subject = { kind: "setting" as const, key };
    const rev = (await w.core.settings.read(w.ws, [subject]))[0]?.rev ?? 0;
    return w.core.settings.ownerSave(w.ws, w.ownerId, [{ subject, value, base: rev }], "board");
  };
  const agentId = async (key: string) => String((await w.q("select id from core.agents where workspace_id = $1 and key = $2", [w.ws, key]))[0]?.id);
  // A task held by a live attempt of `agent`, as the loop runs one.
  const held = async (key: string) => {
    const agent = await agentId(key);
    const task = String((await w.q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 'canary', $2, '{\"kind\":\"system\"}', 'owner') returning id", [w.ws, agent]))[0]?.id);
    const item = `w-${task}`, attempt = `run-${task}`;
    await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [w.ws, item, agent, task]);
    await w.q("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, $4, $5)", [w.ws, agent, task, item, attempt]);
    await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, $2, $5, 'owner', 1)", [w.ws, attempt, agent, task, item]);
    return { ws: w.ws, agent, task, attempt, fence: 1, authority: "owner" };
  };
  // The agent's app_page_canary call, inside its attempt (the loop checked the grant before it got here).
  const canary = async (ref: unknown, args: Record<string, unknown>) =>
    w.host.workers.invoke("apps-platform", "tool:apps.app_page_canary", args, 60_000, { ref: ref as never, bound: { connection: "apps", account: "default" } });
  const sessions = () => w.q("select app, host, email, mode, revoked_at is not null as revoked, revoke_reason, token_hash is not null as redeemed, code_hash is null as spent from core.test_sessions where workspace_id = $1 order by created_at", [w.ws]);
  // The file's one world: each test starts from the deployed, shared app with no test user, no sessions and no signals before it.
  const tables = [...(await moduleTables(w.db.owner.pool, "apps-platform")), "core.app_access", "core.test_sessions"];
  const restore = await snapshotTables(w.db.owner.pool, tables);
  const setting0 = JSON.stringify(w.core.view.get(w.ws, "test_user"));
  const mark = await eventsMark(w.db.owner.pool);
  const reset = async () => {
    fake.reset();
    await restore();
    await w.db.owner.pool.query("delete from core.settings where workspace_id = $1 and key = 'test_user'", [w.ws]);
    await w.db.owner.pool.query("select pg_notify('core_settings', $1)", [w.ws]);
    await until("the test user setting is gone", async () => JSON.stringify(w.core.view.get(w.ws, "test_user")) === setting0);
    await mark.rewind();
  };
  // Events since the test began (the world is shared, so earlier tests' are not this one's).
  const events = (kind: string) => w.q("select * from events.log where kind = $1 and position > $2 order by position", [kind, mark.base]);
  return { ...w, fake, gate, setting, held, canary, sessions, events, reset };
}
const world = sharedWorld(makeWorld, (w) => w.reset());

// The browser as the test door drives it: the handoff (spent once), a session check per request, and the page's feedback signal.
const honestBrowser = (w: Awaited<ReturnType<typeof makeWorld>>, seen: { token?: string; code?: string; state?: string } = {}): Browser => async (_job, input) => {
  const code = String(input.code), state = String(input.state);
  Object.assign(seen, { code, state });
  const redeemed = await w.gate("/v1/gate/test-session/redeem", { code, app: "site", state });
  if (redeemed.status !== 200) return { output: { error: `handoff ${redeemed.status}` } };
  const token = String(redeemed.body.token);
  seen.token = token;
  // A spent code signs nobody in again.
  expect((await w.gate("/v1/gate/test-session/redeem", { code, app: "site", state })).status).toBe(401);
  expect(await w.gate("/v1/gate/test-session/check", { token, app: "site" })).toMatchObject({ status: 200, body: { email: EMAIL, app: "site", mode: "test-write" } });
  const fb = await w.gate("/v1/gate/app-request/new", { host: "site.canary.localhost:3132", test: token, kind: "feedback" });
  return {
    // A page that quotes its own sign-in link and the token in what it shows.
    output: { status: 201, intake: true, notify: fb.status === 200 ? "fired" : "not-fired", notifyStatus: fb.status, reference: "FB-17", finalUrl: `${input.listener}/.auth/handoff?code=${code}&state=${state}&next=/`, pageTitle: `thanks ${token}`, submittedAt: new Date().toISOString() },
    log: `opened ${input.listener}/.auth/handoff?code=${code}&state=${state} as ${token}`,
  };
};

test("a canary signs in for its own task, submits through the page, proves the save and is revoked; nothing secret comes back", async () => {
  const w = await world();
  expect(await w.setting("test_user", { email: EMAIL, apps: ["site"] })).not.toMatchObject({ kind: "refused" });
  const seen: { token?: string; code?: string; state?: string } = {};
  w.fake.browser(honestBrowser(w, seen));
  const logs: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  let r;
  try {
    r = await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "The roadmap is out of date", path: "/?intake=feedback" });
  } finally {
    console.log = log;
  }
  if (!("ok" in r)) throw new Error(JSON.stringify(r));
  const run = w.fake.runs[0];
  // The kernel's own renderer, on the canary's own network; the code and state are only in the job's input.
  expect(run).toMatchObject({ image: IMAGE, network: { canary: "site" }, command: ["node", "-e", expect.stringContaining("--host-resolver-rules=MAP *.canary.localhost")] });
  expect(JSON.parse(run?.input ?? "{}")).toMatchObject({ listener: "http://site.canary.localhost:3132", path: "/?intake=feedback", text: "The roadmap is out of date", width: 1280 });
  expect(r.value).toMatchObject({ app: "site", ok: true, status: 201, notify: "fired", notifyStatus: 200, reference: "FB-17", session: { revoked: true } });
  const text = JSON.stringify(r.value);
  for (const s of [seen.code, seen.state, seen.token]) expect(text).not.toContain(String(s));
  expect(text).toContain("code=***");
  // The session is over, and its row is the audit: no code or token kept, only hashes and how it ended.
  expect(await w.gate("/v1/gate/test-session/check", { token: seen.token, app: "site" })).toMatchObject({ status: 401 });
  expect(await w.sessions()).toEqual([{ app: "site", host: HOST, email: EMAIL, mode: "test-write", revoked: true, revoke_reason: "run-finished", redeemed: true, spent: true }]);
  const all = logs.join("\n");
  expect(all).toContain("test session minted");
  for (const s of [seen.code, seen.state, seen.token]) expect(all).not.toContain(String(s));
  // The feedback reached the real intake as the test user, a member of that one app.
  expect((await w.db.owner.pool.query(`select kind, email, role from "mod_apps-platform".requests where app = 'site'`)).rows).toEqual([{ kind: "feedback", email: EMAIL, role: "member" }]);
}, 60_000);

test("a canary is refused without the setting, outside its apps, on an unshared app, or off the agent's own open task; no browser starts", async () => {
  const w = await world();
  const ref = await w.held("scout");
  expect(await w.canary(ref, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ error: expect.any(String), why: expect.stringContaining("test user is off") });
  expect(await w.setting("test_user", { email: EMAIL, apps: ["other"] })).not.toMatchObject({ kind: "refused" });
  expect(await w.canary(ref, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ why: expect.stringContaining("isn't in setting test_user's apps") });
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  // Not as a module's own read (no attempt, so no task of the agent's own).
  expect(await w.host.readAs({ module: "viewer", agent: "scout" }, { connection: "apps", tool: "app_page_canary", args: { name: "site", action: "send-feedback", text: "hi" } }, "external")).toMatchObject({ kind: "failed" });
  // A task that is closed, or another agent's.
  await w.q("update core.tasks set status = 'done' where id = $1", [ref.task]);
  expect(await w.canary(ref, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ why: expect.stringContaining("own open task") });
  const other = await w.held("scout");
  await w.q("update core.tasks set assignee_agent_id = (select id from core.agents where workspace_id = $1 and key = 'site-bot') where id = $2", [w.ws, other.task]);
  expect(await w.canary(other, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ why: expect.stringContaining("own open task") });
  // An app shared at no host has no page to sign in to.
  await w.q("delete from core.app_access where app = 'site'");
  expect(await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ why: expect.stringContaining("isn't a shared app") });
  // Another tool's call never mints, even inside an attempt.
  expect(await w.host.workers.invoke("apps-platform", "tool:apps.app_view", { name: "site" }, 10_000, { ref: (await w.held("scout")) as never })).toBeDefined();
  expect(w.fake.runs.filter((r) => r.network !== "boxes" && "canary" in r.network)).toHaveLength(0);
  expect(await w.sessions()).toEqual([]);
}, 60_000);

test("the test user's email is never an account's, and the visitor door, My apps and Access refuse it", async () => {
  const w = await world();
  expect(await w.setting("test_user", { email: "o@x.test", apps: ["site"] })).toMatchObject({ kind: "refused", why: expect.stringContaining("an account's") });
  expect(await w.setting("test_user", { email: "not-an-email", apps: ["site"] })).toMatchObject({ kind: "refused" });
  expect(await w.setting("test_user", { email: EMAIL, apps: ["site", "site"] })).toMatchObject({ kind: "refused" });
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  await w.q("update core.app_access set default_role = 'member' where app = 'site'");
  // Even where everyone verified by the front door is a member by default, the test user's verified email is nobody.
  // The setting reaches the gate's view a moment after its save: asked until it does.
  await until("the gate reads the test user", async () => (await w.gate("/v1/gate/who", { host: HOST, email: EMAIL })).status === 403);
  expect(await w.gate("/v1/gate/who", { host: HOST, email: EMAIL })).toMatchObject({ status: 403, body: { why: expect.stringContaining("app_page_canary") } });
  expect(await w.gate("/v1/gate/who", { host: HOST, email: "someone@example.test" })).toMatchObject({ status: 200, body: { role: "member" } });
}, 60_000);

test("a handoff is spent once, bound to its app and state; a check ends the session when its task closes or the setting or host changes", async () => {
  const w = await world();
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  const tokens: string[] = [];
  const ref = await w.held("scout");
  // A browser that signs in, then the run is checked from outside while the session is live.
  w.fake.browser(async (_job, input) => {
    const code = String(input.code), state = String(input.state);
    // The wrong state spends the code too: the right one afterwards signs nobody in.
    expect((await w.gate("/v1/gate/test-session/redeem", { code, app: "site", state: "0".repeat(32) })).status).toBe(401);
    expect((await w.gate("/v1/gate/test-session/redeem", { code, app: "site", state })).status).toBe(401);
    return { output: { error: "the handoff didn't land on the test listener" } };
  });
  const r = await w.canary(ref, { name: "site", action: "send-feedback", text: "hi" });
  expect(r).toMatchObject({ ok: true, value: { ok: false, error: expect.stringContaining("handoff"), session: { revoked: true } } });
  // A code for another app is no sign-in either.
  w.fake.browser(async (_job, input) => {
    expect((await w.gate("/v1/gate/test-session/redeem", { code: input.code, app: "other", state: input.state })).status).toBe(401);
    return { output: { error: "refused" } };
  });
  // The browser's own checks failing would fail the job, and the call: it returns the browser's deliberate answer.
  expect(await w.canary(ref, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ ok: true, value: { error: "refused" } });
  // A live session: refused for another app (409), ended by a closed task, a removed setting or a new host.
  const live = async (end: () => Promise<unknown>, reason: string) => {
    w.fake.browser(async (_job, input) => {
      const t = await w.gate("/v1/gate/test-session/redeem", { code: input.code, app: "site", state: input.state });
      const token = String(t.body.token);
      tokens.push(token);
      expect((await w.gate("/v1/gate/test-session/check", { token, app: "other" })).status).toBe(409);
      await end();
      expect((await w.gate("/v1/gate/test-session/check", { token, app: "site" })).status).toBe(401);
      // A test user's session that ended sends no feedback.
      expect((await w.gate("/v1/gate/app-request/new", { host: "site.canary.localhost:3132", test: token, kind: "feedback" })).status).toBe(401);
      return { output: { error: "ended" } };
    });
    const task = await w.held("scout");
    expect(await w.canary(task, { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ ok: true, value: { error: "ended" } });
    const [row] = await w.q("select revoke_reason from core.test_sessions where workspace_id = $1 order by created_at desc limit 1", [w.ws]);
    expect(row?.revoke_reason).toBe(reason);
    return task;
  };
  await live(async () => w.q("update core.tasks set status = 'done' where workspace_id = $1 and status = 'open' and title = 'canary'", [w.ws]), "task-closed");
  await live(async () => w.setting("test_user", { email: "other@aidenhq.test", apps: ["site"] }), "setting-removed");
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  // An account made later with the test user's email ends its session: the test user is never a real person.
  await live(async () => w.q("insert into core.users (workspace_id, email, name, role) values ($1, $2, 'Later', 'member')", [w.ws, EMAIL]), "setting-removed");
  await w.q("delete from core.users where workspace_id = $1 and email = $2", [w.ws, EMAIL]);
  await live(async () => w.q("update core.app_access set host = 'moved.apps.example.test' where app = 'site'"), "setting-removed");
}, 60_000);

test("the test user only signals feedback: one unread item per app, counted, an event per signal, never limited", async () => {
  const w = await world();
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  w.fake.browser(async (_job, input) => {
    const t = await w.gate("/v1/gate/test-session/redeem", { code: input.code, app: "site", state: input.state });
    const token = String(t.body.token);
    const at = "site.canary.localhost:3132";
    // An ask would wake the app's agent: refused; a read of requests is not the test user's either.
    expect(await w.gate("/v1/gate/app-request/new", { host: at, test: token, text: "hello" })).toMatchObject({ status: 403 });
    expect((await w.gate("/v1/gate/app-request/mine", { host: at, test: token })).status).toBe(400);
    // Another app's canary host is not this session's.
    expect((await w.gate("/v1/gate/app-request/new", { host: "other.canary.localhost:3132", test: token, kind: "feedback" })).status).toBe(401);
    const ids = [];
    for (let i = 0; i < 25; i++) {
      const r = await w.gate("/v1/gate/app-request/new", { host: at, test: token, kind: "feedback" });
      expect(r.status).toBe(200);
      ids.push(r.body.id);
    }
    expect(new Set(ids).size).toBe(1);
    return { output: { error: "done" } };
  });
  expect(await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ ok: true, value: { error: "done" } });
  const rows = (await w.db.owner.pool.query(`select kind, email, role, text, context from "mod_apps-platform".requests where app = 'site'`)).rows;
  expect(rows).toEqual([{ kind: "feedback", email: EMAIL, role: "member", text: "25", context: null }]);
  expect(await w.events("app.feedback")).toHaveLength(25);
  // Once its agent lists it, the item is read: the next signal opens a new one, and the visitor never sees anyone's count.
  const listed = await w.host.readAs({ module: "apps-platform", agent: "app-maintainer" }, { connection: "apps", tool: "app_requests", args: {} }, "external");
  expect(JSON.stringify(listed)).toContain("feedback");
  await w.q("update core.app_access set default_role = 'member' where app = 'site'");
  const next = await w.gate("/v1/gate/app-request/new", { host: HOST, email: "v@example.test", kind: "feedback" });
  expect(next.status).toBe(200);
  const after = (await w.db.owner.pool.query(`select text, context from "mod_apps-platform".requests where app = 'site' order by at`)).rows;
  expect(after).toEqual([{ text: "25", context: "read" }, { text: "1", context: null }]);
  expect(await w.gate("/v1/gate/app-request/mine", { host: HOST, email: "v@example.test" })).toMatchObject({ status: 200, body: { requests: [] } });
  // A feedback row an earlier intake stored with words of its own is left as it is: the signal opens a count item beside it.
  await w.db.owner.pool.query(`update "mod_apps-platform".requests set text = 'Please add CSV export' where app = 'site' and context is null`);
  expect((await w.gate("/v1/gate/app-request/new", { host: HOST, email: "v@example.test", kind: "feedback" })).status).toBe(200);
  expect((await w.db.owner.pool.query(`select text from "mod_apps-platform".requests where app = 'site' and context is null order by at`)).rows).toEqual([{ text: "Please add CSV export" }, { text: "1" }]);
}, 60_000);

test("ok is a save the page proved: notify fired, the intake answered 2xx and the page showed the reference its answer carried", async () => {
  const w = await world();
  await w.setting("test_user", { email: EMAIL, apps: ["site"] });
  const proved = { status: 200, intake: true, notify: "fired", notifyStatus: 200, reference: "FB-1", finalUrl: "http://site.canary.localhost:3132/", pageTitle: "T", submittedAt: new Date().toISOString() };
  const cases: [Record<string, unknown>, boolean][] = [
    [proved, true],
    // Notify fired but no reference on the page: nothing proves the feedback was saved.
    [{ ...proved, reference: null }, false],
    // A reference the page printed itself, not one an intake answer carried (or one already shown before the click).
    [{ ...proved, intake: false }, false],
    // The intake refused, though the page still fired its notify.
    [{ ...proved, status: 500 }, false],
    // The page never posted its notify, or a service worker answered it.
    [{ ...proved, notify: "not-fired", notifyStatus: null }, false],
    [{ ...proved, notify: "unknown" }, false],
  ];
  for (const [output, ok] of cases) {
    w.fake.browser(async () => ({ output }));
    const r = await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "hi" });
    expect(r, JSON.stringify(output)).toMatchObject({ ok: true, value: { ok, session: { revoked: true } } });
  }
  // A browser that failed outright still revokes, and says why without quoting the code.
  w.fake.browser(async (_job, input) => {
    throw new Error(`the launcher refused the job: code=${String(input.code)} ${String(input.code)}`);
  });
  const failed = await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "hi" });
  expect(failed).toMatchObject({ error: expect.any(String) });
  expect(JSON.stringify(failed)).toContain("code=***");
  const rows = await w.sessions();
  expect(rows).toHaveLength(cases.length + 1);
  expect(rows.every((r) => r.revoked === true && r.revoke_reason === "run-finished")).toBe(true);
  // A width outside the renderer's range is refused before any session.
  expect(await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "hi", width: 100 })).toMatchObject({ error: expect.any(String) });
  expect(await w.canary(await w.held("scout"), { name: "site", text: "hi", action: "delete" })).toMatchObject({ error: expect.any(String) });
  expect(await w.canary(await w.held("scout"), { name: "site", text: "hi" })).toMatchObject({ error: expect.any(String) });
  expect(await w.canary(await w.held("scout"), { name: "site", action: "send-feedback", text: "x".repeat(4001) })).toMatchObject({ error: expect.any(String) });
  expect(await w.sessions()).toHaveLength(cases.length + 1);
}, 60_000);
