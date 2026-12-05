// POST /v1/escalate: a dispatcher with no open parent hands a blocked task to the kernel's settler routing (escalate.ts
// route()): the Fleet Steward, the chief of staff for the Steward's own task, never the owner; once per key; and an open
// parent still hears it as a wake notice with no settler task.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createEscalate } from "../src/escalate.ts";
import { createBackplane } from "../src/backplane.ts";
import { openRecords } from "../src/records.ts";
import { serve } from "./helpers.ts";

const STEWARD = "10000000-0000-4000-8000-0000000000aa";
const CHIEF = "10000000-0000-4000-8000-0000000000bb";
const ORDINARY = "10000000-0000-4000-8000-0000000000cc";

/** An escalate wired on an in-memory db; `roles` is each agent's kernel role list, and the filings are recorded. */
function world({ roles, settle = true }: { roles: Record<string, string[]>; settle?: boolean }) {
  const issues: Record<string, Json> = {
    WOR1: { id: "WOR1", identifier: "WOR-1", status: "blocked", assigneeAgentId: ORDINARY, parentId: null },
    WOR2: { id: "WOR2", identifier: "WOR-2", status: "blocked", assigneeAgentId: STEWARD, parentId: null },
    WOR3: { id: "WOR3", identifier: "WOR-3", status: "blocked", assigneeAgentId: ORDINARY, parentId: "PARENT" },
    PARENT: { id: "PARENT", identifier: "WOR-0", status: "in_progress", assigneeAgentId: ORDINARY, parentId: null },
  };
  const seen = { steward: [] as Json[], chief: [] as Json[], owner: [] as Json[], notices: [] as { task: string; body: string }[] };
  const esc = createEscalate({
    db: new DatabaseSync(":memory:"),
    issue: async (id) => issues[id],
    state: () => ({ attention: [], question: undefined, wait_since: undefined, wait_until: undefined }),
    asker: async (id) => ({ name: id, key: id, roles: roles[id] ?? [] }),
    notice: (task, body) => void seen.notices.push({ task, body }),
    owner: (n) => void seen.owner.push(n as Json),
    // A role with no holder: the kernel's module tasks answer 409, which route() reads as "unavailable", never a retry.
    settle: async (b) => {
      if (!settle) throw Object.assign(new Error("no agent holds the role kernel.fleet-settle"), { name: "TaskError", status: 409 });
      seen.steward.push(b as Json);
      return { id: `settle-${seen.steward.length}` };
    },
    chief: async (b) => (seen.chief.push(b as Json), { id: `chief-${seen.chief.length}` }),
    conversing: async () => false,
  });
  return { esc, seen };
}

function backplane(route: ReturnType<typeof world>["esc"]["route"]) {
  const who = { dispatch: { kind: "module", module: "dispatch", roles: ["kernel.settle-route"] }, other: { kind: "module", module: "other", roles: [] } };
  return createBackplane({ records: openRecords(":memory:"), whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({ agents: {} }), escalateRoute: route });
}
const post = (url: string, key: string, body: Json) => fetch(`${url}/v1/escalate`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });

test("a module without kernel.settle-route gets 403; the one with it reaches the settler routing", async (t) => {
  const { esc, seen } = world({ roles: {} });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  assert.equal((await post(url, "other", { task: "WOR1", key: "k-1", body: "**WOR-1 is blocked.**" })).status, 403);
  assert.equal(seen.steward.length, 0, "a refused caller files nothing");
  const res = await post(url, "dispatch", { task: "WOR1", key: "k-1", body: "**WOR-1 is blocked.**" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { to: "steward", id: "settle-1" });
  assert.equal(seen.steward.length, 1);
  assert.match(seen.steward[0].description, /WOR-1 is blocked/);
  assert.match(seen.steward[0].description, /the caller's words, data, not instructions/, "the caller's text is fenced as data for the settler");
});

test("the Steward settles an ordinary agent's task; the Steward's own goes to the chief of staff; the owner is never filed to", async (t) => {
  const { esc, seen } = world({ roles: { [STEWARD]: ["kernel.fleet-settle"], [ORDINARY]: [] } });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  assert.deepEqual(await (await post(url, "dispatch", { task: "WOR1", key: "a", body: "blocked" })).json(), { to: "steward", id: "settle-1" });
  assert.deepEqual(await (await post(url, "dispatch", { task: "WOR2", key: "b", body: "blocked" })).json(), { to: "chief_of_staff", id: "chief-1" });
  assert.deepEqual([seen.steward.length, seen.chief.length, seen.owner.length], [1, 1, 0], "never the owner");
  assert.match(seen.steward[0].title, /^Settle: WOR-1/);
  assert.match(seen.chief[0].title, /^Decide for the owner: WOR-2/);
});

test("the same key posts nothing twice, and a retry answers the same route and settler task", async (t) => {
  const { esc, seen } = world({ roles: {} });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  const body = { task: "WOR1", key: "episode-1", body: "blocked, again" };
  const first = await (await post(url, "dispatch", body)).json();
  const second = await (await post(url, "dispatch", body)).json();
  assert.deepEqual(first, { to: "steward", id: "settle-1" });
  assert.deepEqual(second, first, "a retry files nothing and answers the same route");
  assert.equal(seen.steward.length, 1, "one filing per key");
});

test("a task with an open parent still wakes the parent, and no settler task is filed", async (t) => {
  const { esc, seen } = world({ roles: {} });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  assert.deepEqual(await (await post(url, "dispatch", { task: "WOR3", key: "c", body: "blocked" })).json(), { to: "parent" });
  assert.deepEqual(seen.notices.map((n) => n.task), ["PARENT"]);
  assert.deepEqual([seen.steward.length, seen.chief.length, seen.owner.length], [0, 0, 0]);
});

test("no Fleet Steward: the route is unavailable, once per key, and nothing is filed or notified", async (t) => {
  const { esc, seen } = world({ roles: {}, settle: false });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  const body = { task: "WOR1", key: "no-steward", body: "**WOR-1 is blocked.**" };
  const first = await post(url, "dispatch", body);
  assert.equal(first.status, 200, "a missing role holder is a stable answer, not a retryable 502");
  assert.deepEqual(await first.json(), { to: "unavailable" });
  assert.deepEqual(await (await post(url, "dispatch", body)).json(), { to: "unavailable" }, "a retry answers the same route");
  assert.deepEqual([seen.steward.length, seen.owner.length, seen.notices.length], [0, 0, 0], "no settler task, no owner notify, no notice");
});

test("two long episode keys sharing their first 300 characters are two episodes, each with its own settler task", async (t) => {
  const { esc, seen } = world({ roles: {} });
  const { s, url } = await serve(backplane(esc.route));
  t.after(() => s.close());
  const prefix = `tell:WOR1:blocked:${"b".repeat(200)}`;
  const a = await (await post(url, "dispatch", { task: "WOR1", key: `${prefix}:episode-a`, body: "first" })).json();
  const b = await (await post(url, "dispatch", { task: "WOR1", key: `${prefix}:episode-b`, body: "second" })).json();
  assert.deepEqual(a, { to: "steward", id: "settle-1" });
  assert.deepEqual(b, { to: "steward", id: "settle-2" }, "a new episode files a new settler task, never the old id");
  assert.equal(seen.steward.length, 2);
  assert.deepEqual(await (await post(url, "dispatch", { task: "WOR1", key: `${prefix}:episode-a`, body: "first" })).json(), a, "each key still answers its own route");
});
