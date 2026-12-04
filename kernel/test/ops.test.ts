// The platform kill switch and offboarding (ops.ts): the routes need the ops key, a pause reaches everything the kernel owns and a
// resume restores exactly that, and an offboarding persists and can be run again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createOps, offboardedAllows, type RuntimeOps, type Workload } from "../src/ops.ts";
import { openAccounts } from "../src/accounts.ts";
import { opsSink } from "../src/ops-events.ts";

/** A control plane with one company, two routines (one already paused by someone), and agents. */
function plane() {
  const calls: string[] = [];
  const routines: Record<string, string> = { r1: "active", r2: "paused", r3: "active" };
  const agents: Record<string, { status: string; lifecycleHolds?: string[] }> = { a1: { status: "idle" }, a2: { status: "paused", lifecycleHolds: ["manual"] } };
  const owner = async (method: string, path: string, body?: any) => {
    calls.push(`${method} ${path}${body?.status ? ` ${body.status}` : ""}`);
    if (path === "/api/companies") return { status: 200, json: [{ id: "c1" }] };
    if (path === "/api/companies/c1/routines") return { status: 200, json: Object.entries(routines).map(([id, status]) => ({ id, status })) };
    const r = /^\/api\/routines\/(\w+)$/.exec(path);
    if (r && method === "GET") return { status: 200, json: { id: r[1], status: routines[r[1]!], triggers: [{ id: `t-${r[1]}`, kind: "schedule", enabled: true, cronExpression: "0 9 * * *" }] } };
    if (r && method === "PATCH") { routines[r[1]!] = body.status; return { status: 200, json: {} }; }
    if (/^\/api\/routine-triggers\//.test(path)) return { status: 200, json: {} };
    const a = /^\/api\/agents\/(\w+)(?:\/(pause|resume))?$/.exec(path);
    if (a && method === "GET") return agents[a[1]!] ? { status: 200, json: { id: a[1], ...agents[a[1]!] } } : { status: 404, json: {} };
    if (a && a[2]) { agents[a[1]!] = a[2] === "pause" ? { status: "paused", lifecycleHolds: ["manual"] } : { status: "idle" }; return { status: 200, json: {} }; }
    return { status: 404, json: {} };
  };
  return { owner, calls, routines, agents };
}

function rig(o: { db?: DatabaseSync; key?: string; live?: string[]; accounts?: { revokeEverything(): unknown }; disconnect?: (m: string) => Promise<{ status: number }> } = {}) {
  const db = o.db ?? new DatabaseSync(":memory:");
  const cp = plane();
  const stopped: string[] = [], scaled: string[] = [];
  const live = o.live ?? ["j-1", "j-2"];
  const runtime: RuntimeOps = {
    stopWorkloads: async (): Promise<Workload[]> => { scaled.push("stop"); return [{ kind: "deployment", name: "slack-live", replicas: 1, module: "google" }, { kind: "deployment", name: "other-svc", replicas: 1, module: "grafana" }, { kind: "cronjob", name: "digest" }]; },
    startWorkloads: async (w, opts) => void scaled.push(`start${opts?.ready ? " ready" : ""} ${w.map((x) => `${x.kind}:${x.name}:${x.replicas ?? "-"}`).join(",")}`),
  };
  const ops = createOps({
    db, key: () => o.key ?? "ops-key", owner: cp.owner, live: () => live.filter((j) => !stopped.includes(j)), stop: (j) => void stopped.push(j), runtime,
    ...(o.accounts ? { accounts: o.accounts } : {}), signins: () => ["google", "github"], disconnect: o.disconnect ?? (async (m) => ({ status: m === "google" ? 200 : 404 })),
    agents: () => [{ id: "a1", name: "cos" }], warmupMs: 1, today: () => ({ day: "2026-12-01", month: "2026-12", start: Date.now() - 864e5 }),
  });
  return { db, ops, cp, stopped, scaled };
}

async function serveOps(t, ops) {
  const server = createServer((req, res) => void ops.handle(req, res).then((done) => { if (!done) res.writeHead(404).end(); }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  return (method: string, path: string, body?: unknown, key = "ops-key") => fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${key}` }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, json: await r.json() }));
}

test("ops routes need the ops key", async (t) => {
  const lines: string[] = [];
  opsSink((l) => lines.push(l));
  const { ops, stopped } = rig();
  const call = await serveOps(t, ops);
  for (const key of ["", "wrong-key!", "ops-key-longer"]) assert.equal((await call("POST", "/v1/ops/pause", {}, key)).status, 401, key);
  assert.equal((await call("GET", "/v1/ops/agents", undefined, "wrong")).status, 401);
  assert.equal(ops.paused(), false);
  assert.deepEqual(stopped, []);
  // No key configured (a self-hosted install): nothing is served, whatever the bearer.
  const off = rig({ key: "" });
  const callOff = await serveOps(t, off.ops);
  assert.equal((await callOff("POST", "/v1/ops/pause", {}, "")).status, 401);
  assert.equal((await callOff("POST", "/v1/ops/pause", {}, "anything")).status, 401);
  assert.equal(lines.length, 0, "a refused call is not an audited action");
});

test("a route answers only its own method, and the key is the Bearer credential", async (t) => {
  const { ops } = rig();
  const call = await serveOps(t, ops);
  for (const [m, p] of [["PUT", "/v1/ops/pause"], ["GET", "/v1/ops/pause"], ["DELETE", "/v1/ops/resume"], ["GET", "/v1/ops/revoke-all"], ["POST", "/v1/ops/agents"]]) assert.equal((await call(m!, p!)).status, 405, `${m} ${p}`);
  assert.equal(ops.paused(), false);
  // The bare key, another scheme and a Bearer with extra words all refuse; only `Bearer <key>` passes.
  const server = createServer((req, res) => void ops.handle(req, res).then(() => undefined));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const at = (authorization: string) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/ops/resume`, { method: "POST", headers: { authorization } }).then((r) => r.status);
  assert.equal(await at("ops-key"), 401);
  assert.equal(await at("Basic ops-key"), 401);
  assert.equal(await at("Bearer  ops-key extra"), 401);
  assert.equal(await at("Bearer ops-key"), 200);
});

test("an instance pause stops the jobs, the routines and the workloads, and resume restores exactly those", async (t) => {
  const lines: string[] = [];
  opsSink((l) => lines.push(l));
  const { ops, cp, stopped, scaled, db } = rig();
  const call = await serveOps(t, ops);
  const r = await call("POST", "/v1/ops/pause", {});
  assert.deepEqual(r, { status: 200, json: { paused: true, jobs_stopped: 2, workloads_stopped: 3 } });
  assert.equal(ops.paused(), true);
  assert.deepEqual(stopped, ["j-1", "j-2"]);
  assert.deepEqual([cp.routines.r1, cp.routines.r2, cp.routines.r3], ["paused", "paused", "paused"]);
  assert.deepEqual(scaled, ["stop"]);
  // A second pause stops nothing twice and records nothing new.
  assert.equal((await call("POST", "/v1/ops/pause", {})).status, 200);
  assert.deepEqual(JSON.parse(db.prepare("SELECT v FROM ops_state WHERE k = 'pause'").get().v).workloads.length, 3);
  // r2 was paused by someone else: resume brings back only r1 and r3, and the workloads pause stopped.
  // r3 was archived by an apply while paused: it stays as it is.
  cp.routines.r3 = "archived";
  assert.equal((await call("POST", "/v1/ops/resume", {})).status, 200);
  assert.deepEqual([cp.routines.r1, cp.routines.r2, cp.routines.r3], ["active", "paused", "archived"]);
  assert.equal(scaled.at(-1), "start deployment:slack-live:1,deployment:other-svc:1,cronjob:digest:-");
  assert.equal(ops.paused(), false);
  // Every call was audited, with an ops event and no content.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ops_audit WHERE result = 'ok'").get().n, 3);
  assert.ok(lines.every((l) => JSON.parse(l).stream === "ops"));
});

test("a pause whose workload stop fails records what stayed down, and resume restores it", async (t) => {
  const db = new DatabaseSync(":memory:");
  const started: Workload[][] = [];
  const ops = createOps({
    db, key: () => "ops-key", owner: plane().owner, live: () => [], stop: () => {},
    runtime: {
      stopWorkloads: async () => { throw Object.assign(new Error("stopping the module services failed; slack-live left stopped"), { stopped: [{ kind: "deployment", name: "slack-live", replicas: 2 }] }); },
      startWorkloads: async (w) => void started.push(w),
    },
    signins: () => [], agents: () => [], today: () => ({ day: "2026-12-01", month: "2026-12", start: Date.now() - 864e5 }),
  });
  const call = await serveOps(t, ops);
  assert.equal((await call("POST", "/v1/ops/pause", {})).status, 500);
  assert.deepEqual(JSON.parse(db.prepare("SELECT v FROM ops_state WHERE k = 'pause'").get().v).workloads, [{ kind: "deployment", name: "slack-live", replicas: 2 }]);
  assert.equal((await call("POST", "/v1/ops/resume", {})).status, 200);
  assert.deepEqual(started, [[{ kind: "deployment", name: "slack-live", replicas: 2 }]]);
});

test("an agent pause holds only that agent, and resume never undoes another's hold", async (t) => {
  const { ops, cp, stopped } = rig({ live: [] });
  const call = await serveOps(t, ops);
  assert.equal((await call("POST", "/v1/ops/pause", { agent: "a1" })).status, 200);
  assert.equal(cp.agents.a1!.status, "paused");
  assert.equal(ops.agentHeld("a1"), true);
  assert.equal(ops.paused(), false, "an agent's pause is not the instance's");
  // a2 was held by the owner: pausing it records nothing, so resume leaves the owner's hold.
  assert.equal((await call("POST", "/v1/ops/pause", { agent: "a2" })).status, 200);
  assert.equal(ops.agentHeld("a2"), true, "the platform's pause holds even over the owner's");
  assert.equal((await call("POST", "/v1/ops/resume", { agent: "a2" })).json.resumed, true);
  assert.equal(ops.agentHeld("a2"), false);
  assert.equal(cp.agents.a2!.status, "paused", "the owner's Paperclip hold is left");
  assert.equal((await call("POST", "/v1/ops/resume", { agent: "a1" })).json.resumed, true);
  assert.equal(cp.agents.a1!.status, "idle");
  assert.equal((await call("POST", "/v1/ops/pause", { agent: "../x" })).status, 400);
  assert.deepEqual(stopped, []);
});

test("revoke-all persists offboarded, lists the modules with no disconnect, and is re-runnable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ops-"));
  const db = new DatabaseSync(join(dir, "kernel.db"));
  let revoked = 0;
  const a = rig({ db, accounts: { revokeEverything: () => void revoked++ } });
  const call = await serveOps(t, a.ops);
  const r = await call("POST", "/v1/ops/revoke-all");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.steps, { sessions_and_grants: "ok", "disconnect:google": "ok", "disconnect:github": "ok", pause: "ok" });
  assert.deepEqual(a.scaled, ["stop"], "the workloads are stopped after the disconnects, not before");
  assert.deepEqual(r.json.no_disconnect, ["github"]);
  assert.equal(a.ops.offboarded(), true);
  assert.equal(a.ops.paused(), true, "offboarding implies the pause");
  assert.equal((await call("POST", "/v1/ops/resume", {})).status, 409, "an offboarded instance doesn't resume");
  // A restarted kernel (a new ops over the same file) is still offboarded; a second call is all ok.
  const b = rig({ db: new DatabaseSync(join(dir, "kernel.db")), accounts: { revokeEverything: () => void revoked++ } });
  assert.equal(b.ops.offboarded(), true);
  const call2 = await serveOps(t, b.ops);
  assert.deepEqual(Object.values((await call2("POST", "/v1/ops/revoke-all")).json.steps), ["ok", "ok", "ok", "ok"]);
  // A restart enforces it again, and fails (so the caller retries) while a part is incomplete.
  await b.ops.enforce();
  assert.equal(revoked, 3);
  // A step that fails is reported by name and the rest still run.
  const c = rig({ accounts: { revokeEverything: () => { throw new Error("auth db locked"); } } });
  const bad = (await (await serveOps(t, c.ops))("POST", "/v1/ops/revoke-all")).json;
  assert.equal(bad.steps.sessions_and_grants, "auth db locked");
  assert.equal(bad.steps["disconnect:google"], "ok");
  // A restart with the sessions step failing still pauses (each part on its own), and fails so it is retried.
  await assert.rejects(c.ops.enforce(), /auth db locked/);
  assert.deepEqual(c.scaled.filter((x) => x === "stop").length >= 2, true, "the pause ran although the account step failed");
  // A disconnect the first run never finished is finished after a restart, and the ones done are not repeated.
  const asked: string[] = [];
  const e = rig({ disconnect: async (m) => { asked.push(m); if (m === "github" && asked.length === 2) return { status: 503 }; return { status: 200 }; } });
  await serveOps(t, e.ops).then((cl) => cl("POST", "/v1/ops/revoke-all"));
  assert.deepEqual(asked, ["google", "github"]);
  assert.deepEqual(e.scaled, [], "a pending disconnect keeps the workloads up: a stopped service can't revoke");
  await e.ops.enforce();
  assert.deepEqual(e.scaled, ["stop"], "once nothing is pending the workloads stop");
  assert.deepEqual(asked, ["google", "github", "github"], "only the pending disconnect is asked again");
});

test("revoke-all after a pause starts only the paused services a pending disconnect needs, then stops them again", async (t) => {
  const order: string[] = [];
  const { ops, scaled } = rig({ disconnect: async (m) => { order.push(`disconnect ${m}`); return { status: m === "google" ? 200 : 404 }; } });
  const call = await serveOps(t, ops);
  assert.equal((await call("POST", "/v1/ops/pause", {})).status, 200);
  scaled.push("--revoke");
  const r = await call("POST", "/v1/ops/revoke-all");
  assert.equal(r.status, 200);
  assert.deepEqual(scaled, ["stop", "--revoke", "start ready deployment:slack-live:1", "stop"]);
  assert.equal(r.json.steps.connectors_started, "ok");
  assert.deepEqual(order, ["disconnect google", "disconnect github"]);
});

test("a service just started is tried again until its endpoint answers, and a finished offboarding starts nothing", async (t) => {
  let asked = 0;
  const { ops, scaled } = rig({ disconnect: async (m) => { if (m === "google" && asked++ < 2) { if (asked === 1) throw new Error("ECONNREFUSED"); return { status: 503 }; } return { status: m === "google" ? 200 : 404 }; } });
  const call = await serveOps(t, ops);
  await call("POST", "/v1/ops/pause", {});
  const r = await call("POST", "/v1/ops/revoke-all");
  assert.equal(r.json.steps["disconnect:google"], "ok");
  assert.equal(asked, 3, "refused, 503, then answered");
  // Everything is disconnected now: a repeat starts no workload.
  scaled.length = 0;
  await call("POST", "/v1/ops/revoke-all");
  assert.equal(scaled.some((x) => x.startsWith("start")), false);
});

test("an offboarded backplane still takes a module's state save, and nothing else", () => {
  assert.equal(offboardedAllows("POST", "/v1/state/workspaces.json"), true);
  assert.equal(offboardedAllows("POST", "/v1/state/a/b"), false);
  assert.equal(offboardedAllows("GET", "/v1/state/x"), false);
  assert.equal(offboardedAllows("POST", "/v1/connections/need"), false);
});

test("revokeEverything ends every session and grant and disables every account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-auth-"));
  mkdirSync(join(dir, "kernel", "auth"), { recursive: true });
  const fixture = new URL("./fixtures/board-auth/", import.meta.url).pathname;
  for (const f of ["auth.db", "auth.secret"]) copyFileSync(join(fixture, f), join(dir, "kernel", "auth", f));
  const accounts = await openAccounts({ dataDir: dir, hosts: ["localhost:3120"], origins: [], edgeSecret: () => "", notify: () => {}, log: { info() {}, warn() {}, error() {} } as never });
  assert.equal((await accounts.list()).some((x) => x.disabled), false);
  const first = accounts.revokeEverything();
  assert.ok(first.accounts >= 1);
  assert.equal((await accounts.list()).every((x) => x.disabled), true);
  assert.equal(accounts.revokeEverything().accounts, 0, "re-running changes nothing more");
});

test("a delayed startup enforcement never undoes a resume", async (t) => {
  const { ops, stopped } = rig();
  ops.startPaused(true);
  const call = await serveOps(t, ops);
  // The restart's enforcement waited for the previous kernel; a resume landed meanwhile: it finds the instance resumed, and does nothing.
  assert.equal((await call("POST", "/v1/ops/resume", {})).status, 200);
  await ops.enforce();
  assert.equal(ops.paused(), false);
  assert.deepEqual(stopped, []);
});

test("agents read from the jobs and the ledger, with no task text", async (t) => {
  const { ops, db } = rig();
  db.exec("CREATE TABLE jobs (id TEXT, agent TEXT, task TEXT, state TEXT, at INTEGER); CREATE TABLE calls (day TEXT, agent_id TEXT, cost_usd REAL, status TEXT)");
  db.prepare("INSERT INTO jobs VALUES ('j-1','a1','WOR-1','running',?), ('j-2','a1','WOR-2','failed',?), ('j-3','a1','WOR-3','done',?)").run(Date.now(), Date.now(), Date.now() - 3 * 864e5);
  db.prepare("INSERT INTO calls VALUES ('2026-12-01','a1',0.5,'ok'), ('2026-11-30','a1',1.5,'ok') /* last month: not in the month */, ('2026-12-01','a1',9,'reserved')").run();
  const call = await serveOps(t, ops);
  const r = await call("GET", "/v1/ops/agents");
  assert.deepEqual(r.json, [{ agent: "a1", name: "cos", status: "running", running: 1, jobs_day: 2, errors_day: 1, spend_day_usd: 0.5, spend_month_usd: 0.5 }]);
  assert.equal(JSON.stringify(r.json).includes("WOR-"), false);
});
