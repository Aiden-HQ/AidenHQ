// Jobs in the kernel (K7, jobs.ts): an admitted job's run followed to its end, its env, a comment mid-run, a stop, adoption across
// kernel processes (a restart by SIGUSR2, a SIGKILL, a run that died while no kernel ran), and the one entrance (POST /v1/jobs
// takes only an admitted wake). Every job runs in its agent's computer: here a stand-in `docker` (fixtures/docker.ts) runs the
// engine on the host with the box's paths mapped back; the real box is services/computer's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJobs } from "../src/jobs.ts";
import { openFacts } from "../src/facts.ts";
import { admitAndRun } from "./fixtures/admitted.ts";
import { HOST, wait, until, sandbox, inProcess, finished } from "./jobs-rig.ts";

/** A kernel's job half in its own process (fixtures/jobs-host.ts) over `dir`'s kernel.db. */
async function host(t, dir, env = {}) {
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", HOST], { env: { ...process.env, JOBS_DIR: dir, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  // Registered at spawn, so a failed wait still stops the host and the detached jobs it (or a killed predecessor) started.
  t.after(() => {
    p.kill("SIGKILL");
    try {
      const db = new DatabaseSync(join(dir, "kernel.db"));
      for (const { pid } of db.prepare("SELECT pid FROM jobs WHERE state = 'running' AND pid > 0").all()) try { process.kill(-pid, "SIGKILL"); } catch {}
      db.close();
    } catch {} // the host never got as far as its database: no job to stop
  });
  let err = "";
  p.stderr.on("data", (d) => (err += d));
  const port = await new Promise((res, rej) => { p.stdout.once("data", (d) => res(Number(String(d).trim()))); p.once("exit", (c) => rej(new Error(`host exited ${c}: ${err}`))); });
  const call = async (method, path, body) => (await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  /** An admitted job of `kind` in a box made for it, started by this kernel (the fixture's POST /run). */
  const run = (sb, kind) => call("POST", "/run", { box: sb.box(kind), kind });
  const exited = new Promise((r) => p.once("exit", r));
  return { p, call, run, exited, log: () => err };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A kernel that detaches while a failed run's box is being inspected must not record that end: the next kernel adopts the ended
// run and is the one that ends it, once (the inspection is held open across the detach to make the race certain).
test("a detach during a failed run's box inspection leaves the end to the next kernel, recorded once", async () => {
  const sb = sandbox();
  const db = new DatabaseSync(":memory:");
  const facts = openFacts(db);
  let release;
  const held = new Promise((r) => (release = r));
  let inspected;
  const started = new Promise((r) => (inspected = r));
  let id;
  const make = (inspect) => createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: (m, a) => m === "acme-dispatch" && a === "agent-1", facts, agentKey: () => "acme-crew", inspect,
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  const first = Object.assign(make(async () => { inspected(); await held; return { OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 }; }),
    { run: (kind) => admitAndRun(db, first, sb.cfg, sb.box(kind), kind) });
  id = first.run("oom").id;
  await started;
  first.detach();
  release();
  await wait(150);
  const row = db.prepare("SELECT state FROM jobs WHERE id = ?").get(id);
  assert.equal(row.state, "running", "the detached kernel records nothing");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE type = 'job.ended' AND subject = ?").get(`job:${id}`).n, 0, "no end fact from it");
  // The next kernel adopts the ended run and ends it, once.
  const second = make(async () => ({ OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 }));
  second.adopt();
  const v = await until("the adopted job's end", async () => { const x = db.prepare("SELECT state FROM jobs WHERE id = ?").get(id); return x.state !== "running" && x; });
  assert.equal(v.state, "failed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM facts WHERE type = 'job.ended' AND subject = ?").get(`job:${id}`).n, 1, "one end fact");
  second.detach();
  await wait(50);
});

for (const signal of ["SIGUSR2", "SIGKILL"]) {
  test(`a kernel restart (${signal}) leaves the job running and the next kernel adopts it: one finish, from where the last left off`, async (t) => {
    const sb = sandbox();
    const { dir } = sb;
    const a = await host(t, dir);
    const j = await a.run(sb, "slow");
    await until("some progress", async () => /^step [3-9]/.test((await a.call("GET", `/v1/jobs/${j.id}`)).progress.said ?? ""));
    a.p.kill(signal);
    await a.exited;
    await wait(400);
    assert.ok(alive(j.pid), "the job outlived its kernel");
    const db = new DatabaseSync(join(dir, "kernel.db"));
    const saved = db.prepare("SELECT state, offset FROM jobs WHERE id = ?").get(j.id);
    db.close();
    assert.equal(saved.state, "running");
    assert.ok(saved.offset > 0, "the offset was saved as it read");
    const b = await host(t, dir);
    assert.match(b.log(), /adopted a running job/);
    writeFileSync(join(dir, "state/logs/release"), "");
    const v = await until("the adopted job's end", async () => { const x = await b.call("GET", `/v1/jobs/${j.id}`); return x.state !== "running" && x; });
    assert.equal(v.state, "done");
    assert.match(v.final, /^released after \d+/);
    assert.equal(v.session, "slow-1");
    assert.equal((b.log().match(/job finished/g) ?? []).length, 1, "finished exactly once");
    b.p.kill("SIGTERM");
    await b.exited;
  });
}

// One entrance: POST /v1/jobs takes only an admitted wake from a module with kernel.jobs; the old request shape (agent, engine,
// box) is refused, and so is the old agent-kind job token, everywhere (its jobcaps and write kinds are no one's authority).
test("only an admitted wake starts a job; a legacy job request and an agent-kind token are refused", async (t) => {
  const { kernel, moduleServer } = await import("./helpers.ts");
  const { dispatchesFrom } = await import("../src/jobs.ts");
  const docs = await moduleServer(t, { key: "docs-key", tools: ["read_a"] });
  const jobs = { get: async (module, id) => ({ id, module, state: "running" }) };
  const admitted = [];
  const admission = { admit: async (module, b) => (admitted.push([module, b.wake]), { id: "j-0000000000000001", state: "running" }) };
  const k = await kernel(t, { jobs, admission, grants: { "ag-ada": { key: "ada", tools: { docs: ["read_a"] } } },
    connections: { docs: { url: `${docs.url}/mcp`, auth_secret: "docs_service_key", module: "docs", returns: "trusted", tools: { read: ["read_a"], write: [], destructive: [] } } },
    jobcaps: { "docs-read": { connection: "docs", tools: ["read_a"] } },
    modules: { modules: { "acme-dispatch": { roles: ["kernel.jobs"], token: "disp_token" }, plain: { token: "plain_token" } } }, secrets: { disp_token: "disp-key", plain_token: "plain-key", docs_service_key: "docs-key" } });
  const legacy = { agent: "ag-ada", task: "t", prompt: "p", engine: { kind: "echo" }, box: { container: "aidenhq-computer-k1" } };
  const r = await k.v1("POST", "/v1/jobs", legacy, "disp-key");
  assert.deepEqual([r.status, r.json.error.type], [400, "bad_request"]);
  assert.equal((await k.v1("POST", "/v1/jobs", { wake: "w-1", prompt: "p" }, "disp-key")).status, 200);
  assert.deepEqual(admitted, [["acme-dispatch", "w-1"]], "only the wake reached admission");
  assert.equal((await k.v1("POST", "/v1/jobs", legacy, "plain-key")).status, 403, "no kernel.jobs role");
  assert.equal((await k.v1("GET", "/v1/jobs/j-0000000000000001", undefined, "disp-key")).json.module, "acme-dispatch");
  // An agent-kind token signed with the job secret, as the runner minted them: no caller anywhere.
  const body = Buffer.from(JSON.stringify({ k: "agent", a: "ag-ada", i: "TASK-1", c: null, x: Date.now() + 60_000, j: ["docs-read"], w: ["twin.post"] })).toString("base64url");
  const agentToken = `ahqj_${body}.${createHmac("sha256", "job-secret").update(body).digest("base64url")}`;
  assert.equal((await k.call("docs", agentToken, { method: "tools/list" })).status, 401);
  assert.equal((await k.v1("GET", "/v1/whoami", undefined, agentToken)).status, 401);
  assert.equal((await k.v1("POST", "/v1/writes", { kind: "twin.post", args: {} }, agentToken)).status, 401);
  assert.equal((await k.v1("POST", "/v1/jobs", { wake: "w" }, agentToken)).status, 401);
  assert.equal(docs.seen.length, 0);
  const may = dispatchesFrom(() => ({ "acme-dispatch": { dispatches: ["engineer-a", "fleet-engineer"] }, other: {} }), () => ({ "id-a": { key: "engineer-a" }, "id-f": { key: "fleet-engineer" }, "id-x": { key: "assistant" }, "id-n": {} }));
  assert.deepEqual([may("acme-dispatch", "id-a"), may("acme-dispatch", "id-f"), may("acme-dispatch", "id-x"), may("acme-dispatch", "id-n"), may("other", "id-a"), may("acme-dispatch", "id-missing")], [true, true, false, false, false, false]);
});

// The owner's Stop (POST /v1/stop): only the board's key; the running job ends cancelled, records the account, and the task gets
// the kernel's one fixed note. A module's token or an agent's is refused, and nothing is stopped.
test("the owner stops a running job from the board; a module or agent token cannot", async (t) => {
  const { kernel } = await import("./helpers.ts");
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const posts = [];
  const outcomes = { post: async (job, req) => void posts.push([job.id, job.task, req.kind, req.body]) };
  const k = await kernel(t, { jobs, outcomes, modules: { modules: { "acme-dispatch": { roles: ["kernel.jobs"], token: "disp_token" } } }, secrets: { disp_token: "disp-key" } });
  const stop = (token, headers = { "x-aidenhq-account": "acct-1" }) => fetch(`${k.url}/v1/stop`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ task: "task-1" }) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const s = jobs.run(sb, "slow");
  await until("the job going", async () => (await jobs.get("acme-dispatch", s.id)).progress.said);
  assert.equal((await stop("disp-key")).status, 401);
  assert.equal((await stop("ahqj_x.sig")).status, 401);
  assert.equal((await stop("the-boards-key", {})).status, 400, "the admin who stops it is named");
  assert.equal((await jobs.get("acme-dispatch", s.id)).state, "running");
  assert.deepEqual((await stop("the-boards-key")).json, { stopped: [s.id] });
  // Dispatch's own stop, arriving on the same still-running job with no account, never erases the owner's attribution.
  await k.v1("DELETE", `/v1/jobs/${s.id}`, undefined, "disp-key");
  const v = await finished(jobs, s.id);
  assert.deepEqual([v.state, v.cancelled, v.stoppedBy], ["cancelled", true, "acct-1"], "a later anonymous stop keeps the account recorded");
  const ended = jobs.facts.forTask("task-1").find((f) => f.type === "job.ended" && f.subject === `job:${s.id}`);
  assert.equal(ended.data.stopped_by, "acct-1", "the job.ended fact names the stopping account, so a machinery stop (null) is told apart");
  assert.deepEqual(posts, [[s.id, "task-1", "notice", "**Stopped by the owner.** Say **continue** to pick up where it stopped."]]);
  assert.deepEqual((await stop("the-boards-key")).json, { stopped: [] }, "nothing running is left to stop");
});

// A stop that names a task and an agent (the board's hand-off) ends only that agent's job on it: a job the task's new holder
// was admitted into between the move and the request is not the outgoing agent's.
test("a stop naming a task and an agent leaves another agent's job on that task alone", async (t) => {
  const { kernel } = await import("./helpers.ts");
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const k = await kernel(t, { jobs, outcomes: { post: async () => {} } });
  const row = (id, agent) => jobs.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, final, why, progress) VALUES (?, 'acme-dispatch', ?, 'task-1', 'echo', 0, '', '', ?, '[]', 0, 0, 'admitted', '', '{}', '{}')").run(id, agent, Date.now());
  row("j-out", "agent-1");
  row("j-new", "agent-2");
  const stop = (body) => fetch(`${k.url}/v1/stop`, { method: "POST", headers: { authorization: "Bearer the-boards-key", "content-type": "application/json", "x-aidenhq-account": "acct-1" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  assert.deepEqual((await stop({ task: "task-1", agent: "agent-1" })).json, { stopped: ["j-out"] }, "only the named agent's job on the task");
  const state = (id) => jobs.db.prepare("SELECT state FROM jobs WHERE id = ?").get(id).state;
  assert.deepEqual([state("j-out"), state("j-new")], ["cancelled", "admitted"], "the new holder's job on the same task stands");
  assert.equal((await stop({ task: "task-1", agent: 7 })).status, 400, "an agent that isn't a string is refused");
  assert.equal(state("j-new"), "admitted");
});
