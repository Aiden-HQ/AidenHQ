// app-access.ts: the test user's role. It is a member of exactly the apps settings.edge.test_user names — resolved before any
// stored row — so an app admin's assignment could never take effect, and must be refused rather than logged as a block that
// does not. The gate resolves it through exportApps (accounts.json), which is what the listener reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AccessError, assertNamesApp, createAppAccess, type Asked } from "../../modules/apps-platform/src/app-access.ts";

const APP = "roadmap-keeper";
const ADMIN = "admin@example.com";
const TEST_USER = "canary@example.test";

function access(o: { otherDefault?: string; requested?: (app: string, id: string, kind: string) => void; asked?: (a: Asked) => Promise<void> } = {}) {
  const db = new DatabaseSync(":memory:");
  return createAppAccess({
    db,
    gate: () => ({ password: false, apps: {
      [APP]: { host: "roadmap.example.com", defaultRole: "member" },
      ...(o.otherDefault ? { "other-app": { host: "other.example.com", defaultRole: o.otherDefault } } : {}),
    } }),
    account: (email) => (email === ADMIN ? { role: "admin", disabled: false } : undefined),
    testMember: (app, email) => email === TEST_USER && app === APP,
    testAccount: (email) => email === TEST_USER,
    exported: async () => {},
    ...(o.requested ? { requested: o.requested } : {}),
    askable: () => true,
    actionOf: async (_app, name) => (name === "nudge_reviewer" ? { inputs: ["pr"], does: "Ping the requested reviewer about this PR" } : undefined),
    ...(o.asked ? { asked: o.asked } : {}),
    log: { info: () => {}, warn: () => {} },
  });
}

test("an app admin's row for the test user is refused, never logged as a block that does not take effect", async () => {
  const a = access();
  await assert.rejects(() => a.assign(ADMIN, APP, TEST_USER, "blocked"), (e: AccessError) => e.status === 400 && /settings\.edge\.test_user/.test(e.message));
  // No row was written, and the test account stays out of the gate's map (its role is resolved, never stored).
  const gates = a.exportApps();
  assert.equal(Object.values(gates[APP].roles).includes(TEST_USER), false);
});

test("an unrelated email's assignment still works", async () => {
  const a = access();
  await a.assign(ADMIN, APP, "person@example.com", "blocked");
  assert.equal(a.exportApps()[APP].roles["person@example.com"], "blocked");
});

// The test account is never an ordinary account: on an app settings.edge.test_user does not name it is blocked outright, so
// an app's default (or a stored row) cannot hand it access, and the feedback handler refuses it there too.
test("the test account is blocked on an app the setting does not name, whatever that app's default", async () => {
  const a = access({ otherDefault: "member" });
  assert.equal(a.effectiveRole("other-app", TEST_USER), "blocked");
  assert.equal(a.effectiveRole(APP, TEST_USER), "member");
  await assert.rejects(() => a.request("other-app", TEST_USER, { kind: "feedback" }), (e: AccessError) => e.status === 403);
  // An ordinary account on the same app still gets its default.
  assert.equal(a.effectiveRole("other-app", "person@example.com"), "member");
});

// An access request is handed to the event log hook (the `app.request` event that wakes the App builder's routine); feedback
// coalesces into one open item per app, whose one event wakes the owning agent; a new item opens once that one is answered.
test("an access request wakes the App builder; feedback signals coalesce into one item and one wake", async () => {
  const got: string[][] = [];
  const a = access({ requested: (app, id, kind) => void got.push([app, id, kind]) });
  const r = await a.request(APP, ADMIN, { kind: "access", text: "make me an editor" });
  const f1 = await a.request(APP, "ann@example.com", { kind: "feedback" });
  const f2 = await a.request(APP, "bob@example.com", { kind: "feedback" });
  assert.equal(f1.id, f2.id);
  // Each signal is its own event on the one item: the routine wakes whether or not its agent lists the item.
  assert.deepEqual(got.map(([app, id, kind]) => [app, id.split(":")[0], kind]), [[APP, r.id, "access"], [APP, f1.id, "feedback"], [APP, f1.id, "feedback"]]);
  assert.notEqual(got[1]![1], got[2]![1]);
  // The App builder (access only) neither sees nor closes it, and its listing leaves it unread.
  assert.deepEqual(a.open(APP, ["access"]).map((x) => x.kind), ["access"]);
  assert.throws(() => a.reply(APP, f1.id, "done", "x", ["access"]), (e: AccessError) => e.status === 409);
  assert.equal((await a.request(APP, "bob@example.com", { kind: "feedback" })).id, f1.id);
  assert.deepEqual(a.open(APP).map((x) => [x.kind, x.text]), [["access", "make me an editor"], ["feedback", "3"]]);
  // Once its agent has listed the item, what comes after opens a new one with its own wake.
  const f3 = await a.request(APP, "ann@example.com", { kind: "feedback" });
  assert.notEqual(f3.id, f1.id);
  assert.equal(got.at(-1)![1].split(":")[0], f3.id);
  a.reply(APP, f1.id, "done", "read both");
});

// Role changes for a request still need its requester to be an admin of the app now.
test("an access request changes a role only when its requester is a current app admin", async () => {
  const a = access();
  const member = await a.request(APP, "ann@example.com", { kind: "access", text: "make me an admin" });
  await assert.rejects(() => a.agentAssign("app-maintainer", APP, member.id, "ann@example.com", "admin"), (e: AccessError) => e.status === 403 && /not an admin/.test(e.message));
  const admin = await a.request(APP, ADMIN, { kind: "access", text: "make ann an editor" });
  assert.equal((await a.agentAssign("app-maintainer", APP, admin.id, "ann@example.com", "blocked")).after, "blocked");
});

// An action reaches the agent structured, with the app's own `does` and exactly its declared inputs; one reply route per viewer.
test("an action is checked against the app's declaration; a viewer reads only their own items", async () => {
  const handed: Asked[] = [];
  const a = access({ asked: async (x) => void handed.push(x) });
  await assert.rejects(() => a.request(APP, ADMIN, { kind: "action", action: "nudge_reviewer", inputs: { pr: "7", extra: "x" } }), (e: AccessError) => e.status === 400);
  await assert.rejects(() => a.request(APP, ADMIN, { kind: "action", action: "drop_tables", inputs: {} }), (e: AccessError) => e.status === 400);
  const r = await a.request(APP, ADMIN, { kind: "action", action: "nudge_reviewer", inputs: { pr: "7" } });
  assert.deepEqual(handed[0]!.action, { name: "nudge_reviewer", does: "Ping the requested reviewer about this PR", inputs: { pr: "7" } });
  assert.equal(a.one(APP, ADMIN, r.id).status, "open");
  assert.throws(() => a.one(APP, "ann@example.com", r.id), (e: AccessError) => e.status === 404);
  // An ask its agent couldn't be handed is closed, not deleted: its line may have reached the thread (the post landed, its
  // answer didn't), and a later reply naming it with the next ask still answers that one.
  const lines: Asked[] = [];
  let up = false;
  const flaky = access({ asked: async (x: Asked) => { lines.push(x); if (!up) throw new Error("timed out after posting"); } });
  await assert.rejects(() => flaky.request(APP, ADMIN, { kind: "ask", text: "hi" }), (e: AccessError) => e.status === 503);
  assert.deepEqual(flaky.threads(), []);
  assert.deepEqual([flaky.one(APP, ADMIN, lines[0]!.id).status, flaky.one(APP, ADMIN, lines[0]!.id).reply], ["declined", "The app's agent couldn't be reached: ask again."]);
  up = true;
  const next = await flaky.request(APP, ADMIN, { kind: "ask", text: "hi again" });
  assert.deepEqual(flaky.answer(APP, lines[0]!.viewer, [lines[0]!.id, next.id], "Hello."), { answered: 1 });
  assert.equal(flaky.one(APP, ADMIN, next.id).status, "answered");
});

test("refreshManifests never asks apps-mcp about a shared module service", async () => {
  const asked: string[] = [];
  const a = createAppAccess({
    db: new DatabaseSync(":memory:"),
    gate: () => ({ password: false, apps: { [APP]: { host: "roadmap.example.com" }, primer: { host: "primer.example.com", service: true } } }),
    account: () => undefined, testMember: () => false, testAccount: () => false, exported: async () => {},
    manifest: async (app) => (asked.push(app), { roles: [] }),
    log: { info: () => {}, warn: () => {} },
  });
  await a.refreshManifests();
  assert.deepEqual(asked, [APP]);
});

// A door app has no host: the owner's words must name the app itself, and an empty host never matches.
test("a door app's owner request needs its name", () => {
  assert.throws(() => assertNamesApp("Please make Pat an editor.", "tracker", ""), /don't name tracker/);
  assertNamesApp("tracker: make Pat an editor.", "tracker", "");
});
