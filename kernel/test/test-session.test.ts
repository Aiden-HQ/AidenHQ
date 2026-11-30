// Test-user sessions' kernel side (test-session.ts): one non-owner test account, a real Better Auth session for the own open
// task of an agent holding app-tester, at exactly the apps the owner named, for 15 to 60 minutes in one live-app mode, reached
// only through a one-time handoff code. Every refusal and every audit row is here; the gate's listener test covers the browser's side.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createTestSessions, TEST_HANDOFF_TTL_MS, TEST_SESSION_TTL_MS, TestSessionError } from "../src/test-session.ts";

const APP = "roadmap-keeper";
const HOST = "roadmap-keeper.example.com";
const EMAIL = "canary@aidenhq.test";
const TASK = "00000000-0000-4000-8000-0000000000a1";
const AGENT = "00000000-0000-4000-8000-00000000red1";

/** A store with a fake Better Auth session table: createSession writes `session`, deleteSession removes it. */
function store(o: { now?: () => number; testUser?: () => { email: string; apps: string[] } | undefined; tasks?: Record<string, any>; task?: (id: string) => Promise<any>; logs?: any[] } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT NOT NULL)");
  const made = new Map<string, string>(), deleted: string[] = [];
  const tasks = o.tasks ?? { [TASK]: { id: TASK, identifier: "WOR-11495", status: "in_progress", assigneeAgentId: AGENT } };
  const logs = o.logs ?? [];
  const log = { info: (x: object) => logs.push(x), warn: (x: object) => logs.push(x) };
  const s = createTestSessions({
    db,
    createSession: async (_userId, ttlMs, userAgent) => {
      const id = `sess_${randomBytes(6).toString("hex")}`, token = randomBytes(24).toString("base64url");
      db.prepare("INSERT INTO session (id, token) VALUES (?, ?)").run(id, token);
      made.set(id, token);
      return { id, token, expiresAt: new Date((o.now ?? Date.now)() + ttlMs).toISOString() };
    },
    deleteSession: async (id) => { deleted.push(id); db.prepare("DELETE FROM session WHERE id = ?").run(id); },
    cookie: (token) => `${token}.sig`,
    // The store's stand-in for Better Auth's signature: `<token>.sig` is the only signed form, any other suffix isn't.
    verifyCookie: (value) => { const p = String(value ?? "").split("."); return p.length === 2 && p[0] && p[1] === "sig" ? p[0] : undefined; },
    sessionLive: async (id) => db.prepare("SELECT 1 FROM session WHERE id = ?").get(id) !== undefined,
    testAccount: async (email) => ({ id: "user_test", email }),
    testUser: o.testUser ?? (() => ({ email: EMAIL, apps: [APP] })),
    appHost: (app) => (app === APP ? HOST : undefined),
    task: o.task ?? (async (id) => tasks[id]),
    log,
    ...(o.now ? { now: o.now } : {}),
  });
  return { s, db, deleted, made, logs, tasks };
}
const refused = async (p: Promise<unknown>, status: number, re: RegExp) => {
  try { await p; } catch (e) {
    assert.ok(e instanceof TestSessionError, String(e));
    assert.equal((e as TestSessionError).status, status, (e as Error).message);
    if (re) assert.match((e as Error).message, re);
    return;
  }
  assert.fail(`expected a ${status} refusal`);
};

test("with no settings.edge.test_user the route refuses, and so does every mint", async () => {
  const { s } = store({ testUser: () => undefined });
  await refused(s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP }), 403, /test user is off/);
  // The capability is inert: no session, no account, no audit row.
  assert.deepEqual(s.auditRows(), []);
  assert.equal(s.isTestAccount(EMAIL), false);
});

test("an app-tester's own open task mints a 15-minute session and a 60-second handoff for a named app", async () => {
  let clock = Date.parse("2026-11-24T08:00:00Z");
  const { s } = store({ now: () => clock });
  const m = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  assert.equal(m.app, APP);
  assert.equal(m.host, HOST);
  assert.equal(m.email, EMAIL);
  assert.equal(Date.parse(m.expires), clock + 15 * 60_000);
  assert.equal(TEST_SESSION_TTL_MS, 15 * 60_000);
  assert.equal(TEST_HANDOFF_TTL_MS, 60_000);
  assert.match(m.code, /^[A-Za-z0-9_-]{40,}$/);
  assert.match(m.state, /^[0-9a-f]{32}$/);
  // The account is a test account, made once and never the owner's.
  assert.equal(s.isTestAccount(EMAIL), true);
  // The one audit row names who, what, where, the session and its expiry; the log line does too.
  const [row] = s.auditRows();
  assert.deepEqual(
    { event: row.event, agent_key: row.agent_key, task: row.task, app: row.app, session_id: row.session_id, expires: row.expires },
    { event: "test_session_minted", agent_key: "red-teamer", task: "WOR-11495", app: APP, session_id: m.id, expires: m.expires },
  );
});

test("a session lives at most 60 minutes, in read or test-write, and its check carries the mode", async () => {
  const clock = Date.parse("2026-11-24T08:00:00Z");
  const { s } = store({ now: () => clock });
  const who = { agentKey: "ui-reviewer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP };
  const hour = await s.mint({ ...who, minutes: 60 });
  assert.equal(Date.parse(hour.expires), clock + 60 * 60_000);
  assert.equal(hour.mode, "read");
  await refused(s.mint({ ...who, minutes: 61 }), 400, /minutes/);
  await refused(s.mint({ ...who, minutes: 0 }), 400, /minutes/);
  // There is no `any`: an AidenHQ app's session never carries more than test-write.
  await refused(s.mint({ ...who, mode: "any" as never }), 400, /bad mode/);
  const w = await s.mint({ ...who, mode: "test-write" });
  const { token } = await s.redeem({ code: w.code, host: HOST, state: w.state });
  assert.equal((await s.check({ cookie: token, host: HOST }))?.mode, "test-write");
  const r = await s.redeem({ code: hour.code, host: HOST, state: hour.state });
  assert.equal((await s.check({ cookie: r.token, host: HOST }))?.mode, "read");
});

test("only an app-tester, a listed app and the agent's own task mint", async () => {
  const { s } = store();
  // The role decides, never the key: red-teamer without app-tester is refused, and any agent holding it may mint.
  await refused(s.mint({ agentKey: "red-teamer", roles: [], agentId: AGENT, task: TASK, app: APP }), 403, /may not sign in.*app-tester/);
  await refused(s.mint({ agentKey: "app-maintainer", roles: ["app-requests"], agentId: AGENT, task: TASK, app: APP }), 403, /may not sign in/);
  assert.equal((await store().s.mint({ agentKey: "ui-reviewer", roles: ["ui-login", "kernel.app-tester"], agentId: AGENT, task: TASK, app: APP })).mode, "read");
  await refused(s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: "other-app" }), 403, /isn't in settings/);
  await refused(s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: "../etc" }), 400, /bad app/);
  // An app the gate doesn't serve as a shared app has no host.
  const noHost = store();
  await refused(noHost.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: "notes" }), 403, /isn't in settings/);
  // A task assigned to someone else's control-plane id, or closed, or unknown.
  const mine = store({ tasks: { [TASK]: { id: TASK, identifier: "WOR-1", status: "in_progress", assigneeAgentId: "00000000-0000-4000-8000-00000000oth1" } } });
  await refused(mine.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP }), 403, /isn't assigned to this agent/);
  const closed = store({ tasks: { [TASK]: { id: TASK, identifier: "WOR-1", status: "done", assigneeAgentId: AGENT } } });
  await refused(closed.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP }), 409, /task is closed/);
  const none = store({ tasks: {} });
  await refused(none.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP }), 404, /no such task/);
  // None of those minted anything.
  for (const x of [s, noHost.s, mine.s, closed.s, none.s]) assert.deepEqual(x.auditRows().filter((r) => r.event === "test_session_minted"), []);
});

test("the handoff redeems once, for its host and state only", async () => {
  const { s } = store();
  // A wrong state (or another host) is refused, and spends the code: no oracle to guess with.
  const wrong = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  await refused(s.redeem({ code: wrong.code, host: HOST, state: "0".repeat(32) }), 400, /invalid or expired handoff/);
  await refused(s.redeem({ code: wrong.code, host: HOST, state: wrong.state }), 400, /invalid or expired handoff/);
  const away = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  await refused(s.redeem({ code: away.code, host: "other.example.com", state: away.state }), 400, /invalid or expired handoff/);
  // A right code, once.
  const m = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const ok = await s.redeem({ code: m.code, host: HOST, state: m.state });
  assert.equal(ok.app, APP);
  assert.match(ok.token, /^[^.]+\.[A-Za-z0-9+/=]+$/); // the signed Better Auth cookie value, never the raw token
  await refused(s.redeem({ code: m.code, host: HOST, state: m.state }), 400, /invalid or expired handoff/);
  // Codes are independent: a second session's code works for its own host and state.
  const other = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  assert.equal((await s.redeem({ code: other.code, host: HOST, state: other.state })).app, APP);
});

test("check: only a live session for this host and app; expiry, revocation, a closed task and a removed setting end it", async () => {
  let clock = Date.parse("2026-11-24T08:00:00Z");
  const st = store({ now: () => clock });
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  assert.deepEqual((await st.s.check({ cookie, host: HOST }))?.role, "member");
  // The wrong host is its own refusal (the listener answers 404 for another app's session), never "no session".
  await refused(st.s.check({ cookie, host: "other.example.com" }), 409, /another app/);
  // A changed character, never the same one it already had (a random token holds an x now and then).
  const at = cookie.indexOf(".") > 5 ? 5 : 2;
  const tampered = `${cookie.slice(0, at)}${cookie[at] === "x" ? "y" : "x"}${cookie.slice(at + 1)}`;
  assert.equal(await st.s.check({ cookie: tampered, host: HOST }), null); // not this session
  assert.equal(await st.s.check({ cookie: "", host: HOST }), null);
  // Expired: 15 minutes later it's over, and the sweep ends it with an audit row.
  clock += 15 * 60_000 + 1;
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  assert.equal(await st.s.sweep(), 1);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.reason === "expired"));
  assert.ok(st.deleted.includes(m.id));
});

test("check reads the cookie Better Auth would: an unsigned value, or a session row that is gone, is no session", async () => {
  const st = store();
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  assert.equal((await st.s.check({ cookie, host: HOST }))?.app, APP);
  // The token half is a real minted token, but the cookie's signature is not: an unsigned or forged cookie never counts.
  const token = cookie.split(".")[0]!;
  for (const forged of [token, `${token}.other`, `${token}.sig.evil`]) assert.equal(await st.s.check({ cookie: forged, host: HOST }), null, forged);
  // Better Auth's own row disappearing (a revoke outside this store) ends it here too, with an audit row.
  assert.equal(st.db.prepare("SELECT 1 FROM session WHERE id = ?").get(m.id) !== undefined, true);
  st.db.prepare("DELETE FROM session WHERE id = ?").run(m.id);
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.session_id === m.id && r.reason === "session-gone"));
});

test("revoke ends the session now (the tool's after-run call), and the sweep ends every session on a closed task", async () => {
  const st = store();
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  assert.equal((await st.s.revoke({ sessionId: m.id, reason: "canary finished" })).revoked, 1);
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.session_id === m.id && r.reason === "canary finished"));
  // A second session on the task, then the task closes: the sweep ends it by task.
  const m2 = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie2 = (await st.s.redeem({ code: m2.code, host: HOST, state: m2.state })).token;
  assert.equal(await st.s.check({ cookie: cookie2, host: HOST }) !== null, true);
  st.tasks[TASK] = { ...st.tasks[TASK], status: "done" };
  assert.equal(await st.s.sweep(), 1);
  assert.equal(await st.s.check({ cookie: cookie2, host: HOST }), null);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.session_id === m2.id && r.reason === "task-closed"));
  // The task reopened: a new session mints; the setting going away is the other test's.
  st.tasks[TASK] = { ...st.tasks[TASK], status: "in_progress" };
  assert.equal((await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP })).app, APP);
});

test("a session id is only revoked for the task that owns it, so one canary never ends another's", async () => {
  const OTHER_TASK = "00000000-0000-4000-8000-0000000000b2";
  const st = store({ tasks: {
    [TASK]: { id: TASK, identifier: "WOR-11495", status: "in_progress", assigneeAgentId: AGENT },
    [OTHER_TASK]: { id: OTHER_TASK, identifier: "WOR-11496", status: "in_progress", assigneeAgentId: AGENT },
  } });
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  // Another task's id, or its identifier, is refused and the session stays live.
  await refused(st.s.revoke({ sessionId: m.id, task: OTHER_TASK }), 403, /isn't this task's/);
  await refused(st.s.revoke({ sessionId: m.id, task: "WOR-11496" }), 403, /isn't this task's/);
  assert.equal((await st.s.check({ cookie, host: HOST }))?.email, EMAIL);
  // The owning task, named by its id or its identifier, ends it.
  assert.equal((await st.s.revoke({ sessionId: m.id, task: TASK })).revoked, 1);
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  const m2 = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  assert.equal((await st.s.revoke({ sessionId: m2.id, task: "WOR-11495" })).revoked, 1);
});

test("a session signs in as the account it was minted for: a changed setting email ends it, and a failed task read does not", async () => {
  let setting: { email: string; apps: string[] } | undefined = { email: EMAIL, apps: [APP] };
  let read: "ok" | "down" = "ok";
  const st = store({
    testUser: () => setting,
    task: async (id) => {
      if (read === "down") throw Object.assign(new Error("control plane GET task → 503"), { status: 503 });
      return { id, identifier: "WOR-11495", status: "in_progress", assigneeAgentId: AGENT };
    },
  });
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  // A brief control-plane failure refuses this check with a retryable 503 but must not end the session: the page's next
  // asset gets in.
  read = "down";
  await assert.rejects(() => st.s.check({ cookie, host: HOST }), (e: { status?: number }) => e.status === 503);
  assert.equal(st.s.auditRows().some((r) => r.event === "test_session_revoked"), false);
  assert.equal(await st.s.sweep(), 0);
  read = "ok";
  assert.equal((await st.s.check({ cookie, host: HOST }))?.email, EMAIL);
  // The setting's email changing never hands the old cookie to the new address.
  setting = { email: "someone-else@aidenhq.test", apps: [APP] };
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.reason === "setting-removed"));
});

test("a revoke or expiry that lands while the task lookup is awaited ends the session before the request is served", async () => {
  let revokeDuringRead: (() => Promise<unknown>) | undefined;
  const st = store({
    testUser: () => ({ email: EMAIL, apps: [APP] }),
    // The task read is the check's one awaited call: a revoke landing then must be seen, not outrun by the answer.
    task: async (id) => {
      await revokeDuringRead?.();
      return { id, identifier: "WOR-11495", status: "in_progress", assigneeAgentId: AGENT };
    },
  });
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  revokeDuringRead = () => st.s.revoke({ sessionId: m.id, reason: "canary finished" });
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
});

test("a removed setting ends live sessions, and nothing logs a cookie, token or handoff code", async () => {
  let setting: { email: string; apps: string[] } | undefined = { email: EMAIL, apps: [APP] };
  const logs: any[] = [];
  const st = store({ testUser: () => setting, logs });
  const m = await st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  const cookie = (await st.s.redeem({ code: m.code, host: HOST, state: m.state })).token;
  assert.ok(await st.s.check({ cookie, host: HOST }));
  setting = undefined;
  assert.equal(await st.s.check({ cookie, host: HOST }), null);
  assert.ok(st.s.auditRows().some((r) => r.event === "test_session_revoked" && r.reason === "setting-removed"));
  // The secrets never appear in an audit row or a log line: not the cookie value, its token, nor the handoff code.
  const text = JSON.stringify(st.s.auditRows()) + JSON.stringify(logs);
  const raw = cookie.split(".")[0]!;
  for (const secret of [cookie, raw, m.code, m.state]) assert.equal(text.includes(secret), false, "a secret reached the audit/log");
  assert.match(text, /red-teamer/); // the agent key is there, as it must be
});

test("a task's assignee is the control plane's agent id, never the grants key", async () => {
  // The same agent's key but a task assigned to another agent id: refused.
  const st = store();
  await refused(st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: "00000000-0000-4000-8000-00000000oth1", task: TASK, app: APP }), 403, /isn't assigned to this agent/);
  // A job with no control-plane id mints nothing.
  await refused(st.s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: "", task: TASK, app: APP }), 403, /no control-plane agent id/);
});

test("a test account is never adopted: an existing account's email is refused", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT NOT NULL)");
  const s = createTestSessions({
    db,
    createSession: async () => ({ id: "x", token: "t", expiresAt: new Date().toISOString() }),
    deleteSession: async () => {},
    cookie: (t) => t,
    verifyCookie: (v) => String(v ?? ""),
    sessionLive: async () => true,
    testAccount: async () => { throw new Error("that email is already an account"); },
    testUser: () => ({ email: "owner@example.com", apps: [APP] }),
    appHost: () => HOST,
    task: async (id) => ({ id, status: "in_progress", assigneeAgentId: AGENT }),
    log: { info: () => {}, warn: () => {} },
  });
  await assert.rejects(s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP }), /already an account/);
  assert.deepEqual(s.auditRows(), []);
});

// A code minted while the app was allowed may outlive the setting: redeeming it then must fail, not hand the browser a cookie
// for a page the listener would refuse on its next request.
test("a handoff redeems after the setting removed its app or changed its email: no cookie, and the session ends", async () => {
  let setting: { email: string; apps: string[] } | undefined = { email: EMAIL, apps: [APP] };
  const { s, deleted } = store({ testUser: () => setting });
  const m = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  setting = { email: EMAIL, apps: [] };
  await refused(s.redeem({ code: m.code, host: HOST, state: m.state }), 401, /invalid or expired handoff/);
  assert.equal(deleted.length, 1, "the session ends rather than staying live for a page the listener refuses");

  setting = { email: EMAIL, apps: [APP] };
  const e = await s.mint({ agentKey: "red-teamer", roles: ["kernel.app-tester"], agentId: AGENT, task: TASK, app: APP });
  setting = { email: "someone-else@aidenhq.test", apps: [APP] };
  await refused(s.redeem({ code: e.code, host: HOST, state: e.state }), 401, /invalid or expired handoff/);
});
