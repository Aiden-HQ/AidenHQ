// No idle agent-held task (idle.ts): the sweep's one wake per idle stretch and its daily cap, and an agent's own wait.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openFacts } from "../src/facts.ts";
import { createTaskStateRead } from "../src/task-state-read.ts";
import { KERNEL_STAGES } from "../src/flow-stages.ts";
import { createWakes } from "../src/wakes.ts";
import { createIdle } from "../src/idle.ts";
import { CONVERSING_MS, createEscalate, ownerChat, ownerWroteAt } from "../src/escalate.ts";

const AGENT = "a-1", MIN = 60_000;

/** t1 (agent-held) and t2 (the owner's) each ran one job that stopped at 10:01 with a plain reply, then nothing. */
function world(t, { polls = true, product = "" } = {}) {
  let clock = Date.parse("2026-11-19T10:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "kernel.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, at INTEGER, profile TEXT)");
  const facts = openFacts(db, () => new Date(clock));
  const issues = { t0: { id: "t0", identifier: "T0", status: "blocked", assigneeAgentId: AGENT }, t1: { id: "t1", identifier: "T1", status: "todo", assigneeAgentId: AGENT, parentId: "t0", companyId: "co" }, t2: { id: "t2", status: "todo", assigneeAgentId: null, assigneeUserId: "owner" } };
  // Paperclip's agents (status + org chain: the sweep's invokability check), by id.
  const agents = { [AGENT]: { id: AGENT, companyId: "co", status: "idle", lifecycleHolds: [], reportsTo: null }, boss: { id: "boss", companyId: "co", status: "idle", lifecycleHolds: [], reportsTo: null } };
  const reads = [];
  const writes = [];
  const seen = [];
  const resolved = [];
  let down = false;
  // A status the control plane refuses (a failed PATCH).
  let refusePatch;
  let refuseResolveAfterApply = false;
  let dropWaitOnResolve = false;
  // A PATCH that lands but answers with an error, and a read that fails: unknown.
  let refuseAfterApply = false;
  let blindNext = 0;
  const parks = () => db.prepare("SELECT task, agent, from_status FROM wait_parks").all();
  const owner = async (method, path, body) => {
    const m = /^\/api\/issues\/([^/?]+)$/.exec(path);
    if (m && method === "GET") {
      reads.push(m[1]);
      if (blindNext > 0) { blindNext -= 1; return { status: 502, json: {} }; }
    }
    if (down) return { status: 502, json: {} };
    if (m && method === "PATCH") {
      if (!issues[m[1]]) return { status: 404, json: {} };
      if (refusePatch && body.status === refusePatch) {
        if (!refuseAfterApply) return { status: 409, json: { error: "refused (test)" } };
        // The write lands and the answer is lost.
        if (body.status) issues[m[1]] = { ...issues[m[1]], status: body.status };
        blindNext = 1;
        return { status: 504, json: { error: "gateway timeout (test)" } };
      }
      // The rows at the instant of the write: a park's row must already be there.
      seen.push({ task: m[1], status: body.status, rows: db.prepare("SELECT task FROM wait_parks").all().map((r) => r.task) });
      writes.push({ task: m[1], body });
      if (body.status) issues[m[1]] = { ...issues[m[1]], status: body.status };
      return { status: 200, json: issues[m[1]] };
    }
    const res = /^\/api\/issues\/([^/?]+)\/recovery-actions\/resolve$/.exec(path);
    if (res && method === "POST") {
      resolved.push({ task: res[1], body });
      // The wait can stop being armed while the resolution is in flight.
      if (dropWaitOnResolve) db.prepare("UPDATE wakes SET state = 'dropped' WHERE task = ? AND key LIKE 'wait:%'").run(res[1]);
      issues[res[1]] = { ...issues[res[1]], status: body.sourceIssueStatus, activeRecoveryAction: null };
      // A resolve that takes effect, then answers with an error.
      if (refuseResolveAfterApply) return { status: 504, json: { error: "gateway timeout (test)" } };
      return { status: 200, json: { issue: issues[res[1]] } };
    }
    if (/^\/api\/companies\/[^/]+\/agents$/.test(path)) return { status: 200, json: Object.values(agents) };
    return m && issues[m[1]] ? { status: 200, json: issues[m[1]] } : { status: 404, json: {} };
  };
  const add = (type, subject, task, data = {}, actor = "unknown") => facts.record({ type, subject, version: actor.startsWith("module:") ? `${actor.slice(7)}/${clock}` : `${type}@${clock}`, at: iso(clock), actor, task, data });
  for (const t of ["t1", "t2"]) {
    add("task.created", `task:${t}`, t, { parent: null, identifier: t.toUpperCase() });
    add("task.status_changed", `task:${t}`, t, { from: null, to: "todo" });
    add("task.assignee_changed", `task:${t}`, t, { from: null, to: t === "t1" ? AGENT : "owner" });
    add("job.queued", `job:j-${t}`, t);
    add("job.started", `job:j-${t}`, t);
  }
  clock += MIN;
  for (const t of ["t1", "t2"]) add("job.ended", `job:j-${t}`, t, { state: "done" });
  const state = createTaskStateRead({ file, stages: () => KERNEL_STAGES, now: () => clock, polled: () => polls });
  const row = (task) => state.read({ ids: [task] }).tasks[0];
  const wakes = createWakes({ db, facts, owner, post: async () => ({}), now: () => clock, dispatches: { may: (mod, a) => mod === "dispatch" && a === AGENT, agents: () => [AGENT] } });
  // The dispatcher joins (its agent's tasks are swept); a task whose agent no dispatcher runs never sees one.
  if (polls) wakes.claim("dispatch");
  const asked = { owner: [], notices: [], chief: [], steward: [] };
  // Who the task's agent is (roles: ["kernel.fleet-admin"] is the chief of staff, ["kernel.fleet-settle"] the Steward) and whether the owner is talking to it on the task.
  const who = { roles: [], conversing: false };
  // The newest delegator wait's question and draft (main.ts passes the fact log): a re-ask of a settled one keeps its filing.
  const lastAsk = (task) => {
    const f = facts.forTask(task).filter((x) => x.type === "work.waiting" && x.subject === `wait:${task}` && x.data.reason === "delegator_wait").at(-1);
    return f ? { at: f.at, ...(typeof f.data.question === "string" ? { question: f.data.question } : {}), ...(typeof f.data.detail === "string" ? { detail: f.data.detail } : {}) } : undefined;
  };
  const escalate = createEscalate({ db, issue: async (id) => issues[id], state: (id) => row(id), asker: async (id) => ({ name: "Kai", key: "kai", roles: who.rolesById?.[id] ?? who.roles }), notice: (task, body) => asked.notices.push({ task, body }), owner: (n) => asked.owner.push(n), chief: async (b) => { asked.chief.push(b); }, settle: async (b) => { asked.steward.push(b); }, settleAgent: () => "steward-id", conversing: async () => who.conversing, lastAsk, now: () => clock });
  const idle = createIdle({ db, facts, state, wakes, owner, escalate, product, now: () => clock });
  const rows = () => db.prepare("SELECT key, cause, state FROM wakes ORDER BY at, key").all().map((r) => `${r.key.replace(/:[0-9TZ:.-]+$/, "")} ${r.cause} ${r.state}`);
  /** A job on t1 from its wake to its end. */
  const job = (id) => { add("job.queued", `job:${id}`, "t1"); add("job.started", `job:${id}`, "t1"); clock += MIN; add("job.ended", `job:${id}`, "t1", { state: "done" }); };
  return { db, facts, idle, escalate, wakes, row, add, job, rows, reads, writes, seen, resolved, parks, asked, who, agents, issues, down: (v) => (down = v), refusePatch: (v) => (refusePatch = v), refuseAfterApply: (v) => (refuseAfterApply = v), refuseResolveAfterApply: (v) => (refuseResolveAfterApply = v), dropWaitOnResolve: (v) => (dropWaitOnResolve = v), blindNext: (n) => (blindNext = n), tick: (ms) => (clock += ms), now: () => clock };
}

test("an agent-held task orphaned 15 minutes gets an idle wake, again 15 minutes after one is dropped, at most 3 a day; the owner's task none and isn't read", async (t) => {
  const w = world(t);
  w.tick(10 * MIN);
  assert.deepEqual(await w.idle.sweep(), [], "not yet 15 minutes");
  w.tick(6 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.deepEqual(await w.idle.sweep(), [], "pending: not orphaned");
  assert.ok(!w.reads.includes("t2"), "the owner's task isn't read");
  // The dispatcher gives the wake up: orphaned again from then, so it is woken again 15 minutes later.
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  w.tick(10 * MIN);
  assert.deepEqual(await w.idle.sweep(), [], "not 15 minutes since the drop");
  w.tick(6 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  // A third, after a job; the fourth in the day is the Fleet Steward's (idle_wakes 3).
  for (let n = 3; n <= 4; n++) {
    w.job(`j${n}`);
    w.tick(16 * MIN);
    assert.deepEqual(await w.idle.sweep(), n <= 3 ? ["t1"] : [], `wake ${n}`);
  }
  assert.equal(w.row("t1").idle_wakes, 3);
});

test("after the cap, a pr.pushed resets the count and the next sweep opens a fresh idle wake", async (t) => {
  const w = world(t);
  // Three idle wakes reach the cap: each ends (a drop, then a job) so the next one is not pending.
  w.tick(16 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  w.tick(16 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  w.job("j3");
  w.tick(16 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.equal(w.row("t1").idle_wakes, 3, "the cap is reached");
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  w.tick(MIN);
  const since = w.row("t1").since;
  // A wake already filed in this stretch under the key a reset would reuse: `since` does not move on a push (a module fact), so
  // without the progress instant in the key this row makes the next `INSERT OR IGNORE` a silent no-op.
  w.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, until, state) VALUES (?, 't1', ?, 'idle', ?, NULL, 'dropped')")
    .run(`idle:t1:${since}:0`, AGENT, w.now());
  const idleRows = () => w.db.prepare("SELECT COUNT(*) AS n FROM wakes WHERE task = 't1' AND key LIKE 'idle:%'").get().n;
  const before = idleRows();
  w.add("pr.pushed", "pr:Aiden-HQ/AidenHQ#2572", "t1", { head: "abc", before: "def", forced: false, author: "agent:kenji" }, "module:github");
  assert.equal(w.row("t1").idle_wakes, 0, "the push resets the count");
  w.tick(16 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.equal(idleRows(), before + 1, "a fresh wake row opens, not the earlier key");
  assert.equal(w.row("t1").idle_wakes, 1);
});

test("task_wait naming its task: a read that fails now is a 503 to retry, never a refusal", async (t) => {
  const w = world(t);
  w.down(true);
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", on: { task: "T9" }, task: "t1" }), (e) => e.status === 503);
  w.down(false);
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", on: { task: "T9" }, task: "t2" }), (e) => e.status === 409);
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", on: { task: "T9" }, task: "t1" })).waiting, true);
});

test("task_wait: the task waits (not orphaned) with its words, resumes at until, and its next job ends the wait", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 2 * 60 * MIN).toISOString();
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", until: new Date(w.now() + 8 * 864e5).toISOString() }), /at most 7 days/);
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", until: until.slice(0, 16) }), /with Z or an offset/);
  assert.deepEqual(await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "PR #12 merges", until }), { waiting: true, until, since: new Date(w.now()).toISOString() });
  w.tick(60 * MIN);
  assert.deepEqual(await w.idle.sweep(), []);
  assert.equal(w.row("t1").reason, "agent_wait");
  // A wake the dispatcher gives up without a job (another agent's comment) leaves the wait as it is.
  w.wakes.open({ key: "comment:c1", task: "t1", agent: AGENT, cause: "comment" });
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "another agent's comment");
  assert.deepEqual(w.rows().filter((r) => r.startsWith("wait:")), ["wait:t1 wait: PR #12 merges open"]);
  assert.deepEqual(w.wakes.claim("dispatch"), [], "not due yet");
  w.tick(61 * MIN);
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t1", "wait: PR #12 merges"]]);
  // The job it starts ends the wait: idle afterwards is orphaned again.
  w.job("j2");
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "orphaned");
});

test("an agent's owner question goes to the Fleet Steward as one task, never to the owner; the Steward's comment answers it and the next ask is a new task", async (t) => {
  const w = world(t);
  const ask = { reason: "which API the brief means", for: "owner", question: "Keep the v1 endpoint, or drop it?" };
  const r = await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask);
  assert.deepEqual([r.to, r.asked, r.until], ["steward", true, new Date(w.now() + 7 * 864e5).toISOString()]);
  assert.equal(w.asked.owner.length, 0, "nothing reaches the owner");
  assert.deepEqual([w.asked.steward.length, w.asked.steward[0].title, w.asked.steward[0].source], [1, "Settle: T1 (Kai)", "ask:t1:0"]);
  assert.match(w.asked.steward[0].description, /```\nKeep the v1 endpoint, or drop it\?\n```[^]*Asked on T1 \(task id t1\) by Kai/);
  w.tick(MIN);
  assert.deepEqual([w.row("t1").reason, w.row("t1").attention.map((a) => a.who)], ["delegator_wait", ["agent"]], "an agent answers it, not the owner");
  // Unanswered: a retry of the same question sends nothing new, and a different one is refused with the first wait standing.
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask)).asked, true);
  assert.equal(w.asked.steward.length, 1, "a retry of the open question sends nothing");
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { ...ask, question: "Or rename it?" }), { status: 409 });
  assert.equal(w.asked.steward.length, 1, "nothing was sent");
  assert.equal(JSON.parse(w.db.prepare("SELECT data FROM facts WHERE type = 'work.waiting' AND subject = 'wait:t1' ORDER BY seq DESC LIMIT 1").get().data).question, "Keep the v1 endpoint, or drop it?", "the first wait stands");
  // The Steward's comment is the answer: the wait ends, and the next ask is a new episode.
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "agent" }, "agent:steward");
  w.tick(MIN);
  assert.notEqual(w.row("t1").reason, "delegator_wait");
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { ...ask, question: "Or rename it?" });
  assert.equal(w.asked.steward.length, 2);
  assert.match(w.asked.steward[1].description, /Or rename it\?/);
});

test("a sweep running on its routine task asks the owner on its part of the owner's own task: the wait, its ask and its wake are the part's", async (t) => {
  const w = world(t);
  // The job runs on tA (a routine run); t1 is its part of the owner's own task t0 (task_join), open and assigned to it.
  w.issues.tA = { id: "tA", identifier: "TA", status: "in_progress", assigneeAgentId: AGENT };
  w.issues.t0 = { ...w.issues.t0, status: "todo", assigneeAgentId: null, assigneeUserId: "owner" };
  const job = { agent: AGENT, key: "open-loops", task: "tA" };
  const ask = { reason: "the answer to my question", for: "owner", asked: true, question: "Send this chaser?", detail: "Hi Jonas, any news?" };
  // Only an open task its agent holds: the owner's own task and a closed part are refused.
  await assert.rejects(w.idle.wait(job, { ...ask, task: "t2" }), { status: 409 });
  w.issues.t1.status = "done";
  await assert.rejects(w.idle.wait(job, { ...ask, task: "t1" }), { status: 409 });
  w.issues.t1.status = "todo";
  const r = await w.idle.wait(job, { ...ask, task: "t1" });
  assert.deepEqual([r.to, w.asked.steward.length], ["owner", 0], "the owner hears it directly (notify sends it), never the Steward");
  w.tick(MIN);
  assert.deepEqual([w.row("t1").reason, w.row("t1").question, w.row("t1").detail], ["owner_wait", "Send this chaser?", "Hi Jonas, any news?"]);
  assert.ok(w.row("t1").attention.some((a) => a.who === "owner" && a.why === "owner_wait"));
  assert.notEqual(w.row("tA")?.reason, "owner_wait", "the routine run doesn't wait");
  assert.ok(w.db.prepare("SELECT 1 FROM wakes WHERE task = 't1' AND agent = ? AND key LIKE 'wait:t1:%' AND state = 'open'").get(AGENT), "the wait's wake is the part's, for its agent");
  // Step 3's task_handoff comment on the part (the agent's own) leaves the question open; the owner's answer ends it.
  w.add("task.commented", "task:t1", "t1", { kind: "comment" }, "agent:open-loops");
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "owner_wait");
  w.add("task.commented", "task:t1", "t1", { kind: "comment" }, "account:o1");
  w.tick(MIN);
  assert.notEqual(w.row("t1").reason, "owner_wait");
});

test("an owner question's detail (the draft it is about) is in the task's state beside the question and goes to its settler; never without a question", async (t) => {
  const w = world(t);
  const detail = "Hi Jonas, any news on the signed contract?";
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", on: { task: "T9" }, detail }), { status: 400 });
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Send this chaser?", detail });
  assert.match(w.asked.steward[0].description, /Send this chaser\?\n\n> Hi Jonas/);
  w.tick(MIN);
  assert.deepEqual([w.row("t1").question, w.row("t1").detail], ["Send this chaser?", detail]);
  // A retry (with its draft or without) sends nothing; the same question about a revised draft is refused, the first standing.
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Send this chaser?", detail });
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Send this chaser?" });
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Send this chaser?", detail: "Hi Jonas, revised" }), { status: 409 });
  assert.equal(w.asked.steward.length, 1);
  // The draft goes whole, never cut with the question.
  const long = "y".repeat(1990);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t2" }, { reason: "x", for: "owner", question: "Send this?", detail: long });
  assert.ok(w.asked.steward[1].description.includes(`> ${long}`));
});

test("the Steward settles an agent's question: its task goes to role fleet-settle, the wait names it, and its comment ends the wait; the Steward's own question goes to the chief of staff", async (t) => {
  const w = world(t);
  const ask = { reason: "which endpoint", for: "delegator", question: "Keep v1 or drop it?" };
  w.issues.t0.status = "done"; // no open delegator: nobody nearer can answer
  const r = await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask);
  assert.deepEqual([r.to, w.asked.steward.length, w.asked.chief.length, w.asked.owner.length], ["steward", 1, 0, 0]);
  assert.match(w.asked.steward[0].description, /skill `fleet-check`[^]*your comment on T1 is the answer/);
  assert.equal(JSON.parse(w.db.prepare("SELECT data FROM facts WHERE type = 'work.waiting' AND subject = 'wait:t1' ORDER BY seq DESC LIMIT 1").get().data).agent, "steward-id", "the wait names the Steward as who answers");
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "delegator_wait");
  w.add("task.commented", "task:t1", "t1", { kind: "agent" }, "agent:steward");
  w.tick(MIN);
  assert.notEqual(w.row("t1").reason, "delegator_wait", "the Steward's answer ends the wait (the comment wakes its agent, wakes.ts)");
  // The Steward's own question never comes back to it: the chief of staff decides whether it is the owner's.
  w.who.roles = ["kernel.fleet-settle"];
  assert.equal((await w.idle.wait({ agent: AGENT, key: "fleet-steward", task: "t1" }, { reason: "x", for: "owner", question: "Raise the spend cap?" })).to, "chief_of_staff");
  assert.deepEqual([w.asked.steward.length, w.asked.chief.length, w.asked.owner.length], [1, 1, 0]);
  assert.equal(w.asked.chief[0].title, "Decide for the owner: T1 (Kai)");
});

test("an agent's asks to the Steward are capped per agent per day; over it the call is refused, and a new day lifts it", async (t) => {
  const w = world(t);
  for (let i = 0; i < 10; i++) assert.equal((await w.escalate.ask("t1", "owner", `Question ${i}?`)).sent, "asked");
  assert.equal((await w.escalate.ask("t1", "owner", "One more?")).sent, "limit");
  assert.equal(w.asked.steward.length, 10);
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Again?" }), { status: 429 });
  w.tick(25 * 3600_000);
  assert.equal((await w.escalate.ask("t1", "owner", "Tomorrow?")).sent, "asked");
});

test("the owner hears a question directly only on a task they are talking to its agent on, or from the chief of staff", async (t) => {
  const w = world(t);
  w.who.conversing = true;
  const r = await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Keep v1?" });
  assert.deepEqual([r.to, w.asked.steward.length], ["owner", 0]);
  assert.deepEqual([w.asked.owner[0].kind, w.asked.owner[0].task, w.asked.owner[0].head, w.asked.owner[0].asker], ["decision", "T1", { agent: "Kai", issue: "t1" }, { id: AGENT, key: "kai", roles: [] }]);
  assert.match(w.asked.owner[0].text, /T1 waits on your answer[^]*Keep v1\?/);
  // While that question is open, another one is refused: nothing is sent and the wait stands.
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Keep v2?" }), { status: 409 });
  assert.equal(w.asked.owner.length, 1);
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "owner_wait");
  // After the owner answers, the next question is a new episode: it must not reuse the first one's dedupe key, or the owner
  // channel drops it as the old one.
  w.add("task.commented", "task:t1", "t1", { kind: "owner" }, "account:o1");
  w.tick(MIN);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Keep v2?" });
  assert.equal(w.asked.owner.length, 2);
  assert.notEqual(w.asked.owner[0].dedupe_key, w.asked.owner[1].dedupe_key);
  assert.match(w.asked.owner[1].text, /Keep v2\?/);
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "owner_wait");
  // The chief of staff's ask on a task the owner isn't on reaches them nowhere: it is refused, and nothing is sent.
  w.add("task.commented", "task:t1", "t1", { kind: "owner" }, "account:o1");
  w.tick(MIN);
  w.who.conversing = false;
  w.who.roles = ["kernel.fleet-admin"];
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "aiden", task: "t1" }, { reason: "x", for: "owner", question: "Raise the spend cap?" }), { status: 409, message: "A decision form on this task reaches the owner; use `task_wait` `for: delegator` or a comment on the task." });
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [2, 0]);
  // A route the owner is on still reaches them: the chat they opened with the agent.
  w.issues.t1 = { ...w.issues.t1, description: "A chat.\n\n<!-- aidenhq-chat-agent:aiden -->", createdByUserId: "owner" };
  assert.equal((await w.idle.wait({ agent: AGENT, key: "aiden", task: "t1" }, { reason: "x", for: "owner", question: "Raise the spend cap?" })).to, "owner");
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [3, 0]);
  // The chief's own call on a task nobody delegated to it (a "Decide for the owner" task) still reaches the owner.
  w.issues.t3 = { id: "t3", identifier: "T3", status: "todo", assigneeAgentId: AGENT };
  w.add("task.created", "task:t3", "t3", { parent: null, identifier: "T3" });
  w.add("task.status_changed", "task:t3", "t3", { from: null, to: "todo" });
  assert.equal((await w.idle.wait({ agent: AGENT, key: "aiden", task: "t3" }, { reason: "x", for: "owner", question: "Raise the spend cap?" })).to, "owner");
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [4, 0]);
  // The Fleet Steward's owner call, filed for the chief as a child of the Steward's task, is the one thing the chief brings
  // to the owner: it keeps that route, though it carries a delegator and the owner isn't on it.
  w.issues.steward = { id: "steward", identifier: "T9", status: "todo", assigneeAgentId: "a-steward" };
  w.issues.t4 = { id: "t4", identifier: "T4", title: "Decide for the owner: WOR-3", status: "todo", assigneeAgentId: AGENT, parentId: "steward" };
  w.add("task.created", "task:steward", "steward", { parent: null, identifier: "T9" });
  w.add("task.status_changed", "task:steward", "steward", { from: null, to: "todo" });
  w.add("task.created", "task:t4", "t4", { parent: "steward", identifier: "T4" });
  w.add("task.status_changed", "task:t4", "t4", { from: null, to: "todo" });
  w.who.rolesById = { [AGENT]: ["kernel.fleet-admin"], "a-steward": ["kernel.fleet-settle"] };
  assert.equal((await w.idle.wait({ agent: AGENT, key: "aiden", task: "t4" }, { reason: "x", for: "owner", question: "Which contract do we sign?" })).to, "owner");
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [5, 0]);
  // A Steward task that is not an owner call (a fix for another agent's rule) is a handback like any other: refused.
  w.issues.t4 = { ...w.issues.t4, title: "Fix another agent's rule" };
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "aiden", task: "t4" }, { reason: "x", for: "owner", question: "Which rule now?" }), { status: 409 });
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [5, 0]);
  // A handback from any other agent on the same shape stays refused.
  w.issues.t4 = { ...w.issues.t4, title: "Decide for the owner: WOR-3" };
  w.who.rolesById = { [AGENT]: ["kernel.fleet-admin"], "a-steward": [] };
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "aiden", task: "t4" }, { reason: "x", for: "owner", question: "Which contract now?" }), { status: 409, message: "A decision form on this task reaches the owner; use `task_wait` `for: delegator` or a comment on the task." });
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [5, 0]);
});

test("a delegator question goes to the open delegator, else the Fleet Steward, the chief of staff's own included", async (t) => {
  const w = world(t);
  const ask = { reason: "the brief's file list is stale", for: "delegator", question: "The modules were renamed: which files now?" };
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask)).to, "delegator");
  assert.deepEqual(w.asked.notices.map((n) => n.task), ["t0"]);
  assert.match(w.asked.notices[0].body, /^\*\*T1 asks you:\*\*[^]*```\nThe modules were renamed: which files now\?\n```[^]*<!-- aidenhq-wake -->$/);
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "delegator" }), /question/);
  // The delegator answered; then its task closed: nobody delegated the next one, so the chief of staff settles it.
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "agent" }, "agent:lead");
  w.tick(MIN);
  w.issues.t0.status = "done";
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask)).to, "steward");
  assert.deepEqual([w.asked.steward.length, w.asked.owner.length], [1, 0]);
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "agent" }, "agent:aiden");
  w.tick(MIN);
  w.who.roles = ["kernel.fleet-admin"];
  assert.equal((await w.idle.wait({ agent: AGENT, key: "aiden", task: "t1" }, ask)).to, "steward", "the chief's handback goes on to the Fleet Steward, never to the owner");
  assert.deepEqual([w.asked.steward.length, w.asked.owner.length], [2, 0]);
});

test("an asked owner wait: recorded and not sent while the owner talks to the agent there; otherwise the Steward gets it; a handoff waits on the owner", async (t) => {
  const w = world(t);
  w.who.conversing = true;
  const r = await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the owner's answer", for: "owner", asked: true, question: "keep v1?" });
  assert.deepEqual([r.asked, r.to, w.asked.owner.length, w.asked.steward.length], [undefined, "owner", 0, 0]);
  const fact = w.db.prepare("SELECT data FROM facts WHERE type = 'work.waiting'").all().map((r) => JSON.parse(r.data));
  assert.equal(fact.length, 1);
  assert.partialDeepStrictEqual(fact[0], { reason: "owner_wait", question: "keep v1?" });
  w.tick(MIN);
  assert.equal(w.row("t1").reason, "owner_wait");
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", asked: true, question: "q" }), /for: owner/);
  // Working on its own (the owner isn't talking there): the same call goes to the chief of staff.
  w.add("task.commented", "task:t1", "t1", { kind: "owner" }, "account:o1");
  w.tick(MIN);
  w.who.conversing = false;
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", asked: true, question: "keep v2?" })).to, "steward");
  assert.deepEqual([w.asked.owner.length, w.asked.steward.length], [0, 1]);
  // A handoff on the owner's own task is a report to them, not a question: it waits on them.
  w.add("task.commented", "task:t1", "t1", { kind: "agent" }, "agent:aiden");
  w.tick(MIN);
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", asked: true, handoff: true, question: "Done: see the PR." })).to, "owner");
  assert.equal(w.asked.steward.length, 1);
});

test("a questionless delegator_wait attention doesn't hold the task: task_wait reaches the delegator", async (t) => {
  const w = world(t);
  // A questionless `delegator_wait` attention (a state signal, not a recorded ask) must never pass for an unanswered question.
  const questionless = () => ({ ...w.row("t1"), attention: [{ who: "agent", why: "delegator_wait", ref: "task:t1" }], question: undefined, wait_since: undefined });
  const asked = [];
  const esc = createEscalate({ db: w.db, issue: async (id) => w.issues[id], state: () => questionless(), asker: async () => ({ name: "Kai", key: "kai", roles: [] }), notice: (task, body) => asked.push({ task, body }), owner: () => {}, chief: async () => {}, settle: async () => {}, conversing: async () => false, now: w.now });
  const idle = createIdle({ db: w.db, facts: w.facts, state: { read: () => ({ tasks: [] }) }, wakes: w.wakes, owner: async () => ({ status: 200, json: { id: "t1" } }), escalate: esc, now: w.now });
  const r = await idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the brief names a stale path", for: "delegator", question: "Which path is current?" });
  assert.deepEqual([r.asked, r.to], [true, "delegator"]);
  assert.equal(asked.length, 1);
  assert.match(asked[0].body, /Which path is current\?/);
  const fact = w.db.prepare("SELECT data FROM facts WHERE type = 'work.waiting' AND subject = 'wait:t1' ORDER BY seq DESC LIMIT 1").get();
  assert.equal(JSON.parse(fact.data).question, "Which path is current?");
});

test("a genuinely unanswered ask is kept: a retry sends nothing, a different question is refused", async (t) => {
  const w = world(t);
  const ask = { reason: "which path", for: "delegator", question: "Which path is current?" };
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask)).to, "delegator");
  w.tick(MIN);
  // The same question again (a retry whose answer was lost) is idempotent: no second notice, the wait as it was.
  const again = await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, ask);
  assert.deepEqual([again.asked, again.to], [true, "delegator"]);
  assert.equal(w.asked.notices.length, 1, "a retry sends nothing");
  // Another question while that one is open doesn't replace it: the call fails, nothing is sent, the first wait stands.
  await assert.rejects(w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { ...ask, question: "Which path is current now?" }), { status: 409 });
  const fact = w.db.prepare("SELECT data FROM facts WHERE type = 'work.waiting' AND subject = 'wait:t1' ORDER BY seq DESC LIMIT 1").get();
  assert.equal(JSON.parse(fact.data).question, "Which path is current?");
  assert.equal(w.asked.notices.length, 1);
});

test("a chat awaiting the owner's next message is never swept", async (t) => {
  const w = world(t);
  w.add("task.created", "task:t3", "t3", { parent: null, identifier: "T3", chat: true });
  w.add("task.status_changed", "task:t3", "t3", { from: null, to: "todo" });
  w.add("task.assignee_changed", "task:t3", "t3", { from: null, to: AGENT });
  w.tick(30 * MIN);
  assert.equal(w.row("t3").reason, "chat_turn");
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.ok(!w.reads.includes("t3"));
});

test("an ask fails closed: an unreadable state sends nothing; a follow-up a minute after the answer is sent", async (t) => {
  const w = world(t);
  let unreadable = false;
  const sent = [];
  const esc = createEscalate({ db: w.db, issue: async (id) => ({ id, identifier: id.toUpperCase(), status: "todo", assigneeAgentId: AGENT }), state: (id) => (unreadable ? undefined : w.row(id)), asker: async () => ({ name: "Kai", key: "kai", roles: [] }), notice: () => {}, owner: () => {}, chief: async () => {}, settle: async (b) => { sent.push(b); }, conversing: async () => false, now: w.now });
  const idle = createIdle({ db: w.db, facts: w.facts, state: { read: () => ({ tasks: [] }) }, wakes: w.wakes, owner: async () => ({ status: 200, json: { id: "t1" } }), escalate: esc, now: w.now });
  assert.equal((await idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "keep v1?" })).asked, true);
  unreadable = true;
  w.tick(60 * MIN);
  assert.equal((await esc.ask("t1", "owner", "keep v1?")).sent, "open", "state unreadable: fail closed");
  unreadable = false;
  assert.equal((await esc.ask("t1", "owner", "keep v1?")).sent, "same", "a retry of the open question is idempotent");
  assert.equal((await esc.ask("t1", "owner", "again?")).sent, "open", "a different question waits for the answer");
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "owner" }, "account:o1");
  w.tick(MIN);
  assert.equal((await esc.ask("t1", "owner", "follow-up?")).sent, "asked", "a minute after the answer");
  assert.equal(sent.length, 2, "the retry filed nothing new");
});

test("a re-ask of a question this task already carried files the same Steward task, not a new one; a new question is a new filing", async (t) => {
  const w = world(t);
  const sent = [];
  // As main.ts: the newest delegator wait's question and draft, from the task's facts.
  const lastAsk = (task) => {
    const f = w.facts.forTask(task).filter((x) => x.type === "work.waiting" && x.subject === `wait:${task}` && x.data.reason === "delegator_wait").at(-1);
    return f ? { at: f.at, ...(typeof f.data.question === "string" ? { question: f.data.question } : {}), ...(typeof f.data.detail === "string" ? { detail: f.data.detail } : {}) } : undefined;
  };
  const esc = createEscalate({ db: w.db, issue: async (id) => ({ id, identifier: id.toUpperCase(), status: "todo", assigneeAgentId: AGENT }), state: (id) => w.row(id), asker: async () => ({ name: "Kai", key: "kai", roles: [] }), notice: () => {}, owner: () => {}, chief: async () => {}, settle: async (b) => { sent.push(b.source); }, conversing: async () => false, lastAsk, now: w.now });
  const idle = createIdle({ db: w.db, facts: w.facts, state: { read: () => ({ tasks: [] }) }, wakes: w.wakes, owner: async () => ({ status: 200, json: { id: "t1" } }), escalate: esc, now: w.now });
  // The question goes to the Steward (no owner conversation): one Settle filing.
  assert.equal((await idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Which region?" })).to, "steward");
  assert.equal(sent.length, 1);
  assert.equal(sent[0], "ask:t1:0", "the first ask is a new filing");
  // The Steward answers (its comment ends the wait), and the agent re-arms the very same question: the task's state calls it a
  // settled re-ask, and the re-ask reuses the first filing's source, so the idempotent filing makes no second Settle task.
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "comment" }, "agent:fleet-steward");
  w.tick(MIN);
  assert.equal(w.row("t1").ask_settled, undefined, "the answered wait is closed, so nothing is open to mark");
  const again = await idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Which region?" });
  assert.equal(again.to, "steward");
  assert.equal(w.row("t1").ask_settled, true, "the re-armed wait is the settled episode");
  assert.deepEqual(sent, [sent[0], sent[0]], "the re-ask files under the same source: no second Settle task");
  // A genuinely new question is a new filing.
  w.tick(MIN);
  w.add("task.commented", "task:t1", "t1", { kind: "comment" }, "agent:fleet-steward");
  w.tick(MIN);
  assert.equal((await idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", for: "owner", question: "Which currency?" })).to, "steward");
  assert.equal(sent.length, 3);
  assert.notEqual(sent[2], sent[1], "a new question is a new Settle filing");
  assert.equal(w.row("t1").ask_settled, undefined, "a new question is not a settled re-ask");
});

test("the owner wrote on a task: their own comment or the opening of a chat they opened, never a marked post, an agent's task or a routine's", () => {
  const at = (x) => `2026-11-19T${x}:00Z`;
  const own = { description: "Fix the login\n\n<!-- aidenhq-chat-agent:eng -->", createdAt: at("08:00"), createdByUserId: "o1", createdByAgentId: null };
  assert.equal(ownerWroteAt(own, []), Date.parse(at("08:00")));
  assert.equal(ownerWroteAt(own, [{ body: "[telegram] go on", authorUserId: "o1", createdAt: at("09:00") }, { body: "done", authorAgentId: "a", createdAt: at("10:00") }, { body: "[wake] x <!-- aidenhq-wake -->", authorUserId: "o1", createdAt: at("11:00") }]), Date.parse(at("09:00")));
  assert.equal(ownerWroteAt({ ...own, description: "Heartbeat: eng" }, []), undefined, "no chat marker: a routine's run, a heartbeat, a filed task");
  assert.equal(ownerWroteAt({ ...own, createdByAgentId: "a" }, []), undefined, "an agent's task");
  // The mark of an owner-opened chat is the owner's own conversation, whatever its age: only the "last wrote" age expires.
  assert.equal(ownerChat(own), true);
  assert.equal(ownerChat({ ...own, description: "Heartbeat: eng" }), false, "no marker: not the owner's chat");
  assert.equal(ownerChat({ ...own, createdByAgentId: "a" }), false, "an agent's task");
  assert.equal(ownerChat({ ...own, createdByUserId: null }), false, "a person didn't make it");
});

test("a chat the owner opened more than a day ago still reaches the owner: a for:owner ask routes to the owner and the wait is an owner_wait; a task they only commented on a week ago does not", async (t) => {
  const DAY = 24 * 60 * MIN;
  // The chat's opening is over a day old (the live repro): the marker still makes it the owner's conversation for routing.
  const opened = "2026-11-17T09:00:00Z";
  const chat = { description: "Chase my PRs\n\n<!-- aidenhq-chat-agent:arch -->", createdAt: opened, createdByUserId: "o1", createdByAgentId: null };
  // A task an agent made whose only owner words are a week-old comment: routing stays the Steward's.
  const commented = { description: "Build the chaser", createdAt: "2026-11-10T09:00:00Z", createdByUserId: null, createdByAgentId: "aiden" };
  const old = [{ body: "looks right", authorUserId: "o1", createdAt: "2026-11-12T09:00:00Z" }];
  assert.ok(Date.now() - Date.parse(opened) > DAY, "the chat is older than CONVERSING_MS");
  assert.ok(Date.now() - Date.parse(old[0].createdAt) > 7 * DAY, "the comment is a week old");
  // The kernel's `conversing` (main.ts) is ownerChat, else the owner's last write within CONVERSING_MS.
  const conversing = (issue, comments) => ownerChat(issue) || (() => { const at = ownerWroteAt(issue, comments); return at !== undefined && Date.now() - at < CONVERSING_MS; })();
  // `conversing` as it was before this fix (ownerWroteAt alone, age-limited): the old chat reads as not conversing, the live repro.
  assert.equal(ownerWroteAt(chat, []) !== undefined && Date.now() - ownerWroteAt(chat, []) < CONVERSING_MS, false, "the marker's created-at alone is not a fresh write");
  assert.equal(conversing(chat, []), true, "ownerChat: the marker makes it the owner's conversation however old");
  const w = world(t);
  for (const [id, issue] of Object.entries({ t3: chat, t4: commented })) {
    w.issues[id] = { id, identifier: id.toUpperCase(), status: "todo", assigneeAgentId: AGENT, parentId: null };
    w.add("task.created", `task:${id}`, id, { parent: null, identifier: id.toUpperCase() });
    w.add("task.assignee_changed", `task:${id}`, id, { from: null, to: AGENT });
  }
  const esc = createEscalate({ db: w.db, issue: async (id) => ({ ...w.issues[id], ...(id === "t3" ? chat : id === "t4" ? commented : {}) }), state: (id) => w.row(id), asker: async () => ({ name: "Kai", key: "kai", roles: [] }), notice: () => {}, owner: () => {}, chief: async () => {}, settle: async () => {}, conversing: async (id) => conversing(id === "t3" ? chat : commented, old), now: w.now });
  const idle = createIdle({ db: w.db, facts: w.facts, state: { read: () => ({ tasks: [] }) }, wakes: w.wakes, owner: async () => ({ status: 200, json: { id: "t3" } }), escalate: esc, now: w.now });
  // Owner route: the ask resolves to the owner, its recorded marker says to:owner, and the wait fact is an owner_wait.
  const asked = await idle.wait({ agent: AGENT, key: "architect", task: "t3" }, { reason: "x", for: "owner", question: "Which channels?" });
  assert.equal(asked.to, "owner", "the owner-opened chat's question reaches the owner, however old the chat");
  assert.equal(w.db.prepare("SELECT kind FROM escalations WHERE key = 'ask:t3'").get().kind, "to:owner", "the ask gate's marker agrees: to:owner");
  assert.equal(w.row("t3").reason, "owner_wait");
  assert.deepEqual(w.row("t3").attention.map((a) => [a.who, a.why]), [["owner", "owner_wait"]]);
  // The Steward route: a task the owner only commented on a week ago.
  const routed = await idle.wait({ agent: AGENT, key: "architect", task: "t4" }, { reason: "x", for: "owner", question: "Which channels?" });
  assert.equal(routed.to, "steward", "a task the owner did not open still goes to the Steward");
  assert.equal(w.row("t4").reason, "delegator_wait");
  assert.deepEqual(w.row("t4").attention.map((a) => [a.who, a.why]), [["agent", "delegator_wait"]]);
});

test("a form on a chat the owner's words opened reaches the owner; on a task Aiden delegated it goes to the Steward", async (t) => {
  // The chat as the board's /internal/chat makes it (the owner's key made it, a chat marker, no agent), and the same request as an agent's task.
  const chat = { description: "I need an agent that chases PRs\n\n<!-- aidenhq-chat-agent:arch -->", createdAt: new Date().toISOString(), createdByUserId: "o1", createdByAgentId: null };
  const delegated = { ...chat, description: "Build an agent that chases PRs", createdByUserId: null, createdByAgentId: "aiden" };
  const talking = (task) => { const at = ownerWroteAt(task, []); return at !== undefined && Date.now() - at < CONVERSING_MS; };
  const w = world(t);
  w.who.conversing = talking(delegated);
  assert.equal((await w.idle.wait({ agent: AGENT, key: "architect", task: "t1" }, { reason: "x", for: "owner", question: "Which channels?" })).to, "steward");
  w.who.conversing = talking(chat);
  assert.equal((await w.idle.wait({ agent: AGENT, key: "architect", task: "t2" }, { reason: "x", for: "owner", question: "Which channels?" })).to, "owner");
  assert.equal(w.asked.steward.length, 1);
  assert.equal(w.asked.owner.length, 1);
});

test("a task idle in review is sent once to whoever delegated it, never woken for its holder", async (t) => {
  const w = world(t);
  w.issues.t1 = { ...w.issues.t1, status: "in_review" };
  w.tick(20 * MIN);
  assert.equal(w.row("t1").reason, "orphaned");
  assert.deepEqual(await w.idle.sweep(), [], "not before the fact log shows the review");
  w.add("task.status_changed", "task:t1", "t1", { from: "todo", to: "in_review" });
  w.tick(20 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.deepEqual(w.asked.notices.map((n) => n.task), ["t0"], "the open delegator (its parent) hears it");
  assert.deepEqual(w.rows().filter((r) => r.startsWith("idle:")), [], "the holder is not woken: its part is done");
  assert.deepEqual(await w.idle.sweep(), [], "once per idle stretch");
});

test("a task idle in review whose parent holds no agent goes to the Fleet Steward", async (t) => {
  const w = world(t);
  w.issues.t0 = { ...w.issues.t0, assigneeAgentId: null };
  w.issues.t1 = { ...w.issues.t1, status: "in_review" };
  w.add("task.status_changed", "task:t1", "t1", { from: "todo", to: "in_review" });
  w.tick(20 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.deepEqual(w.asked.notices, []);
  assert.equal(w.asked.steward.length, 1);
});

// ---- A settled wait is not the sweep's work ----
/** The pinned sweep's candidate test: todo/in_progress/in_review, an agent assignee, no user assignee. */
const sweepWouldScan = (i) => ["todo", "in_progress", "in_review"].includes(i.status) && Boolean(i.assigneeAgentId) && !i.assigneeUserId;

test("an armed wait parks the issue in backlog: outside the pinned sweep's eligible set, however the holder's status changes", async (t) => {
  const w = world(t);
  assert.ok(sweepWouldScan(w.issues.t1), "before the wait the issue is one the sweep scans");
  const until = new Date(w.now() + 2 * 60 * MIN).toISOString();
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "PR #12 merges", until });
  assert.equal(w.issues.t1.status, "backlog");
  assert.ok(!sweepWouldScan(w.issues.t1), "an armed wait's issue is never in the sweep's eligible set");
  assert.deepEqual(w.writes.map((x) => [x.task, x.body.status]), [["t1", "backlog"]]);
  assert.equal(w.writes[0].body.comment, undefined, "the park says nothing on the task (a comment there reads as the owner's words)");
  // The holder pauses while the wait is armed (the live repro).
  w.agents[AGENT] = { ...w.agents[AGENT], status: "paused", lifecycleHolds: ["manual"] };
  w.tick(MIN);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] }, "already parked: nothing written");
  assert.equal(w.issues.t1.status, "backlog");
  // A restore puts it back in todo: parked again, once.
  w.issues.t1 = { ...w.issues.t1, status: "in_progress" };
  assert.deepEqual(await w.idle.settle(), { parked: ["t1"], resumed: [], resolved: [] });
  assert.equal(w.issues.t1.status, "backlog");
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] }, "idempotent");
  assert.equal(w.writes.filter((x) => x.body.status === "backlog").length, 2, "one park, then one re-park after the restore");
});

test("a fleet-settle caller holds another agent's open task: it parks and resumes like its own; a closed task or a caller without the role is refused", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 61 * MIN).toISOString();
  // No role on the same task: the pre-existing refusal.
  await assert.rejects(w.idle.wait({ agent: "boss", key: "steward", task: "t0" }, { reason: "retest held", until, task: "t1" }), { status: 409 });
  // Its holder's own wait, or a wake already queued to it, is not overwritten by a hold.
  w.issues.t3 = { id: "t3", identifier: "T3", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  assert.equal((await w.idle.wait({ agent: AGENT, key: "eng", task: "t3" }, { reason: "PR #12 merges", until: new Date(w.now() + 6 * 60 * MIN).toISOString() })).waiting, true);
  await assert.rejects(w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until, task: "t3" }), { status: 409 });
  // The role reaches the call and the named task is another agent's, open.
  const r = await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until, task: "t1" });
  assert.deepEqual([r.waiting, r.until], [true, until]);
  assert.equal(w.issues.t1.status, "backlog", "the held task is parked, not the run's own");
  assert.equal(w.issues.t0.status, "blocked", "the Steward's own task is left alone");
  assert.deepEqual(w.parks().filter((x) => x.task === "t1").map((x) => ({ ...x })), [{ task: "t1", agent: AGENT, from_status: "todo" }], "the park row names the held task's assignee");
  const wake = w.db.prepare("SELECT task, agent, state FROM wakes WHERE key LIKE 'hold:%' AND task = 't1'").get();
  assert.deepEqual([wake.task, wake.agent, wake.state], ["t1", AGENT, "open"], "the wait's wake resumes the held agent");
  // It resumes at `until`, exactly as an own-task hold does.
  w.tick(62 * MIN);
  assert.deepEqual(w.wakes.claim("dispatch").map((x) => [x.task, x.agent]), [["t1", AGENT]]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t1"], resolved: [] });
  assert.equal(w.issues.t1.status, "in_progress");
  // A status wake already queued when the hold lands is dropped with it, so it can't start a job that ends the hold early.
  w.issues.t2 = { ...w.issues.t2, status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  w.wakes.open({ key: "issue:t2:1", task: "t2", agent: AGENT, cause: "status" });
  await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until: new Date(w.now() + 61 * MIN).toISOString(), task: "t2" });
  assert.equal(w.issues.t2.status, "backlog");
  assert.equal(w.db.prepare("SELECT state FROM wakes WHERE key = 'issue:t2:1'").get().state, "dropped");
  // A closed task is refused for everyone, the Steward included.
  w.issues.t1.status = "done";
  await assert.rejects(w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until: new Date(w.now() + 61 * MIN).toISOString(), task: "t1" }), { status: 409 });
  assert.equal(w.issues.t1.status, "done", "a closed task is never moved by a hold");
});

test("a hold is refused while the task already has an admitted, running or queued job", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 61 * MIN).toISOString();
  const hold = () => w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until, task: "t4" });
  w.issues.t4 = { id: "t4", identifier: "T4", status: "in_progress", assigneeAgentId: AGENT, companyId: "co" };
  // A hold is another task's wait alone: a question on it would be sent on a wait the live-job refusal leaves unrecorded.
  await assert.rejects(w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest held", until, task: "t4", for: "delegator", question: "hold it?" }), { status: 400 });
  // Queued: the task's wake is claimed and its job is about to start.
  w.add("job.queued", "job:jq", "t4");
  await assert.rejects(hold(), { status: 409, message: /admitted, running or queued/ });
  // Running: an admitted job row, still live.
  w.add("job.ended", "job:jq", "t4", { state: "done" });
  w.db.prepare("INSERT INTO jobs (id, task, agent, state, at) VALUES ('j-run', 't4', ?, 'running', ?)").run(AGENT, w.now());
  await assert.rejects(hold(), { status: 409, message: /admitted, running or queued/ });
  assert.equal(w.issues.t4.status, "in_progress", "the task is left alone");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "no hold is recorded");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wakes WHERE task = 't4' AND key LIKE 'hold:%'").get().n, 0, "and no release wake is armed");
  // Between runs, the hold lands as any other.
  w.db.prepare("UPDATE jobs SET state = 'done' WHERE id = 'j-run'").run();
  assert.equal((await hold()).waiting, true);
});

test("a hold parks another agent's task and its own wake restores it: a timer due before the release waits for the restore, not fires early", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 20 * MIN).toISOString();
  w.issues.t4 = { id: "t4", identifier: "T4", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  // A timer due under the hold: live, it would start a run that ends the hold before the release it names.
  w.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, until, state) VALUES ('wake_at:dispatch.check', 't4', ?, 'scheduled: check', ?, ?, 'open')").run(AGENT, w.now() + 10 * MIN, w.now() + 10 * MIN);
  assert.equal((await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the covering monitor", until, task: "t4" })).waiting, true);
  assert.equal(w.db.prepare("SELECT state FROM wakes WHERE key = 'wake_at:dispatch.check'").get().state, "dropped", "the timer can't end the hold early");
  assert.deepEqual(await w.idle.settle(), { parked: ["t4"], resumed: [], resolved: [] }, "re-parked off the timer's drop, its hold's wake untouched");
  assert.equal(w.issues.t4.status, "backlog");
  // At its release the hold's own wake restores it exactly once.
  w.tick(21 * MIN);
  assert.deepEqual(w.wakes.claim("dispatch").filter((x) => x.task === "t4").map((x) => x.cause.startsWith("hold:")), [true]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t4"], resolved: [] });
  assert.equal(w.issues.t4.status, "in_progress");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "the hold is over");
  // A task closed under a hold drops it too: reopened, the board's moves and comments wake its agent as before.
  assert.equal((await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the covering monitor", until: new Date(w.now() + 20 * MIN).toISOString(), task: "t4" })).waiting, true);
  w.issues.t4 = { ...w.issues.t4, status: "done" };
  await w.idle.settle();
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "a closed task keeps no hold");
});

test("a hold that waits on an event is released when the event fires, before its fallback until", async (t) => {
  const w = world(t);
  w.issues.t4 = { id: "t4", identifier: "T4", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  // An event hold has no `until` of its own: it falls back to a day out.
  assert.equal((await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the fix", on: { ref: "acme/widgets#12", until: "merged" }, task: "t4" })).waiting, true);
  assert.equal(w.issues.t4.status, "backlog");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").filter((x) => x.task === "t4"), [], "the event has not happened: not due");
  w.tick(MIN);
  w.add("pr.merged", "pr:acme/widgets#12", null, { sha: "f".repeat(40), head: "f".repeat(40) }, "module:github");
  // The event ends the hold: its own release wake is due now, not a day out.
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").filter((x) => x.task === "t4").map((x) => x.cause.startsWith("hold:")), [true]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t4"], resolved: [] });
  assert.equal(w.issues.t4.status, "in_progress");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "the hold is over");
});

test("two waits with the same until pair with their own facts: another wait's event does not release the hold", async (t) => {
  const w = world(t);
  w.issues.t4 = { id: "t4", identifier: "T4", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  const until = new Date(w.now() + 20 * MIN).toISOString();
  // The Steward holds it until PR A merges.
  assert.equal((await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "until PR A merges", on: { ref: "acme/app#42", until: "merged" }, until, task: "t4" })).waiting, true);
  // Its assignee records its own wait on the same task, from another task, to the same instant, naming a different event.
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "PR B lands", on: { ref: "acme/other#7", until: "merged" }, until, task: "t4" });
  await w.idle.settle();
  // The other wait's event, not the hold's: the hold stays, and nothing starts while it stands.
  w.tick(10 * MIN);
  w.add("pr.merged", "pr:acme/other#7", null, { sha: "e".repeat(40) }, "module:github");
  await w.idle.settle();
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 1, "another wait's event leaves the hold on");
  assert.deepEqual(w.wakes.claim("dispatch").filter((x) => x.task === "t4" && x.cause.startsWith("hold:")), [], "no release yet");
  // The hold's own event then releases it, with its own reason.
  w.tick(MIN);
  w.add("pr.merged", "pr:acme/app#42", null, { sha: "f".repeat(40) }, "module:github");
  await w.idle.settle();
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "the hold is released by its event");
  assert.ok(w.db.prepare("SELECT until FROM wakes WHERE task = 't4' AND key LIKE 'hold:%' AND state = 'open'").get().until <= w.now(), "the hold's own wake is due now");
});

test("a hold whose release run already ended is over: settle does not re-park the task, and a row whose park failed is still settled", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 20 * MIN).toISOString();
  w.issues.t4 = { id: "t4", identifier: "T4", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the covering monitor", until, task: "t4" });
  // The release run is claimed and ends before this pass: the wake is `done`, the task back in progress.
  w.tick(21 * MIN);
  const [claimed] = w.wakes.claim("dispatch").filter((x) => x.task === "t4");
  w.db.prepare("UPDATE wakes SET state = 'done', until = NULL WHERE key = ?").run(claimed.key);
  w.issues.t4 = { ...w.issues.t4, status: "in_progress" };
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] }, "released: not re-parked");
  assert.equal(w.issues.t4.status, "in_progress");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "the hold is over");
  // A park write that failed as the hold landed leaves no park row: the hold's row still selects the task, and its due wake ends
  // it exactly as any other release.
  w.issues.t5 = { id: "t5", identifier: "T5", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  w.refusePatch("backlog");
  await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the covering monitor", until: new Date(w.now() + 20 * MIN).toISOString(), task: "t5" });
  w.refusePatch(undefined);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_parks WHERE task = 't5'").get().n, 0, "no park row");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't5'").get().n, 1, "the hold row outlives the failed park");
  assert.deepEqual(await w.idle.settle(), { parked: ["t5"], resumed: [], resolved: [] }, "settled from its hold row, not stranded");
  assert.equal(w.issues.t5.status, "backlog");
});

test("a person moving a held task out of backlog ends the hold: its wake goes, and the next settle leaves the task where they put it", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 20 * MIN).toISOString();
  w.issues.t4 = { id: "t4", identifier: "T4", status: "todo", assigneeAgentId: AGENT, companyId: "co" };
  await w.idle.wait({ agent: "boss", key: "steward", task: "t0", roles: ["kernel.fleet-settle"] }, { reason: "retest waits on the covering monitor", until, task: "t4" });
  assert.equal(w.issues.t4.status, "backlog");
  // The owner moves it back to todo while the hold stands: that is the release.
  w.tick(MIN);
  w.issues.t4 = { ...w.issues.t4, status: "todo" };
  w.add("task.status_changed", "task:t4", "t4", { from: "backlog", to: "todo" });
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] });
  assert.equal(w.issues.t4.status, "todo", "left where the owner put it");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wait_holds WHERE task = 't4'").get().n, 0, "the hold is over");
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM wakes WHERE task = 't4' AND key LIKE 'hold:%' AND state = 'open'").get().n, 0, "no armed hold wake is left to re-park it");
  // A second pass changes nothing either.
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] });
  assert.equal(w.issues.t4.status, "todo");
});

test("a wake ends the wait and reconciles the issue exactly once (backlog → in_progress, never todo: no second dispatch)", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 61 * MIN).toISOString();
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "PR #12 merges", until });
  assert.equal(w.issues.t1.status, "backlog");
  w.tick(62 * MIN);
  // The wait's wake is claimed: the pass restores the issue once.
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t1", "wait: PR #12 merges"]]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t1"], resolved: [] });
  assert.equal(w.issues.t1.status, "in_progress");
  assert.deepEqual(w.writes.filter((x) => x.body.status === "in_progress").map((x) => x.task), ["t1"]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] }, "a re-run writes nothing");
  assert.equal(w.writes.filter((x) => x.body.status === "in_progress").length, 1, "exactly one reconcile");
  // todo would be Paperclip's own status-wake path (a second job): the restore never writes it.
  assert.ok(!w.writes.some((x) => x.body.status === "todo"));
});

test("an in_review task the sweep's review branch would block is parked, and restored to in_review once", async (t) => {
  const w = world(t);
  // The one in_review shape 2026.1106.0 escalates: a pending execution-review participant held by an agent (service.ts:5097);
  // with no participant it skips instead. This is a task whose wait outlived its run into review.
  w.issues.t1 = { ...w.issues.t1, status: "in_review", executionState: { status: "pending", currentParticipant: { type: "agent", agentId: AGENT } } };
  const until = new Date(w.now() + 2 * 60 * MIN).toISOString();
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the reviewer answers", until });
  assert.equal(w.issues.t1.status, "backlog", "outside every status the pinned sweep scans");
  assert.deepEqual(w.parks().map((r) => [r.task, r.from_status]), [["t1", "in_review"]], "the park remembers it came from review");
  // A comment or a manual restore puts it back in review while it still waits: parked again, not left in the sweep's set.
  w.issues.t1 = { ...w.issues.t1, status: "in_review" };
  assert.deepEqual(await w.idle.settle(), { parked: ["t1"], resumed: [], resolved: [] });
  assert.equal(w.issues.t1.status, "backlog");
  // The wait ends (woken by the answer): it goes back to review, never to in_progress (which would restart the work) or todo.
  w.tick(3 * 60 * MIN);
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.task), ["t1"]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t1"], resolved: [] });
  assert.equal(w.issues.t1.status, "in_review");
  assert.deepEqual(w.writes.filter((x) => x.body.status === "in_progress"), [], "a review task is never resumed as work");
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] }, "exactly once");
});

test("an adopted park of a task that came from review goes back to in_review, from the fact log", async (t) => {
  const w = world(t);
  // A review-participant task whose park landed but whose row was lost.
  w.issues.t1 = { ...w.issues.t1, status: "in_review", executionState: { status: "pending", currentParticipant: { type: "agent", agentId: AGENT } } };
  const until = new Date(w.now() + 2 * 60 * MIN).toISOString();
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the reviewer answers", until });
  w.db.prepare("DELETE FROM wait_parks").run();
  w.add("task.status_changed", "task:t1", "t1", { from: "in_progress", to: "in_review" });
  // The park's own write is a status fact too, and it is the newest one: the adoption has to look past it.
  w.tick(MIN);
  w.add("task.status_changed", "task:t1", "t1", { from: "in_review", to: "backlog" });
  const newest = w.db.prepare("SELECT data FROM facts WHERE subject = 'task:t1' AND type = 'task.status_changed' ORDER BY seq DESC LIMIT 1").get();
  assert.equal(JSON.parse(newest.data).to, "backlog", "the history really is: in_review, then our own park");
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: [], resolved: [] });
  assert.deepEqual(w.parks().map((r) => [r.task, r.from_status]), [["t1", "in_review"]], "the fact log says where it came from, past our own park");
  w.tick(3 * 60 * MIN);
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.task), ["t1"]);
  assert.deepEqual(await w.idle.settle(), { parked: [], resumed: ["t1"], resolved: [] });
  assert.equal(w.issues.t1.status, "in_review", "not resumed as fresh work");
});

test("a comment or status restore is re-parked from the task's own event, not at the next settle tick", async (t) => {
  const w = world(t);
  const until = new Date(w.now() + 2 * 60 * MIN).toISOString();
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "PR #12 merges", until });
  assert.equal(w.issues.t1.status, "backlog");
  // A supported comment or a status restore lands the task back in a scanned status, and Paperclip reports it at once.
  w.issues.t1 = { ...w.issues.t1, status: "in_progress" };
  await w.idle.settleOne(w.issues.t1);
  assert.equal(w.issues.t1.status, "backlog", "parked again in the same breath: no window for the sweep's tick");
  // The park's own write emits an issue.updated too: reconciling it again must settle on the first pass and write nothing.
  const before = w.writes.length;
  await w.idle.settleOne(w.issues.t1);
  assert.equal(w.writes.length, before, "the park's own event is a no-op, never a loop");
  // A task with neither an armed wait nor a row is not this pass's: a re-run writes nothing.
  w.issues.t2 = { ...w.issues.t2, status: "in_progress" };
  await w.idle.settleOne(w.issues.t2);
  assert.equal(w.issues.t2.status, "in_progress");
  assert.deepEqual(w.writes.filter((x) => x.task === "t2"), []);
  // And a task whose wait already ended is restored by its own event too, without waiting for the timer.
  w.db.prepare("UPDATE wakes SET state = 'dropped' WHERE task = 't1' AND key LIKE 'wait:%'").run();
  await w.idle.settleOne(w.issues.t1);
  assert.equal(w.issues.t1.status, "in_progress");
  assert.deepEqual(w.parks(), []);
  assert.equal(w.writes.filter((x) => x.task === "t1" && x.body.status === "in_progress").length, 1, "exactly once");
});

// ---- The reconcile pass after a code review: three ways a parked wait could settle wrong ----

test("a wait whose `on` names a task is due once that task closes after the wait, not for a close from before it", async (t) => {
  const w = world(t);
  const seen = w.db.prepare("INSERT INTO task_facts_seen (task, identifier, status, at) VALUES (?, ?, ?, 0) ON CONFLICT(task) DO UPDATE SET identifier = excluded.identifier");
  seen.run("t9", "ACME-9", "todo");
  seen.run("t8", "ACME-8", "done");
  w.add("task.status_changed", "task:t8", "t8", { from: "todo", to: "done" });
  w.tick(MIN);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the fix lands", on: { task: "acme-9" } });
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), [], "ACME-8 closed before the wait, ACME-9 is open: not due");
  w.tick(MIN);
  w.add("task.status_changed", "task:t9", "t9", { from: "todo", to: "done" });
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t1", "wait: acme-9 closed (done). You waited: the fix lands"]]);
});

test("a wait naming a PR or its merge commit is due when a good generation carries it", async (t) => {
  const w = world(t);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  w.add("pr.merged", "pr:acme/product#12", null, { sha, head: "f".repeat(40) }, "module:github");
  w.tick(MIN);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the merge goes live", on: { sha: "0123456789ab", until: "deployed" } });
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), [], "merged, not deployed: not due");
  w.tick(MIN);
  w.add("pr.deployed", "pr:acme/product#12", null, { pr: "acme/product#12", generation: 7 }, "kernel");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.cause), ["wait: 0123456789ab (acme/product#12) is deployed (generation 7). You waited: the merge goes live"]);
});

test("a wait on a PR closed unmerged is woken with 'closed without merging'", async (t) => {
  const w = world(t);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the fix lands", on: { ref: "acme/widgets#12", until: "merged" } });
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), [], "still open: not due");
  w.tick(MIN);
  w.add("pr.closed", "pr:acme/widgets#12", null, { merged: false }, "module:github");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.cause), ["wait: acme/widgets#12 closed without merging. You waited: the fix lands"]);
});

test("a wait on an issue ref ends when that issue closes, with its state_reason", async (t) => {
  const w = world(t);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "the report is resolved", on: { ref: "Aiden-HQ/AidenHQ#2533", until: "closed" } });
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), []);
  w.tick(MIN);
  w.add("issue.closed", "issue:aiden-hq/aidenhq#2533", null, { repo: "aiden-hq/aidenhq", number: 2533, state_reason: "completed" }, "module:github");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.cause), ["wait: aiden-hq/aidenhq#2533 closed (completed). You waited: the report is resolved"]);
});

test("a history_expired task whose idle wake bound a job is measured from that job's end, not the wake's bind", async (t) => {
  const w = world(t);
  w.db.prepare("DELETE FROM facts WHERE subject = 'task:t1' AND type = 'task.created'").run();
  w.db.exec("CREATE TABLE IF NOT EXISTS task_facts_seen (task TEXT PRIMARY KEY, holder TEXT, status TEXT, blocked TEXT, at INTEGER NOT NULL DEFAULT 0, identifier TEXT, issue TEXT)");
  w.db.prepare("INSERT OR REPLACE INTO task_facts_seen (task, holder, status, issue, at) VALUES ('t1', 'agent:a-1', 'todo', '{}', ?)").run(w.now());
  w.tick(20 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  // Dispatch takes the wake into a 20-minute job: the wake is bound to it, and the task is still open when the job ends.
  const key = w.wakes.claim("dispatch")[0].key;
  w.add("wake.bound", `wake:${key}`, "t1", { job: "j-long" }, "kernel");
  w.db.prepare("UPDATE wakes SET state = 'done' WHERE key = ?").run(key);
  w.add("job.queued", "job:j-long", "t1");
  w.add("job.started", "job:j-long", "t1");
  w.tick(20 * MIN);
  w.add("job.ended", "job:j-long", "t1", { state: "done" });
  // The bind was 20 minutes ago; the job ended just now. The retry is 15 minutes from the job's end, not immediate.
  w.tick(2 * MIN);
  assert.deepEqual(await w.idle.sweep(), [], "idle only since the job ended");
  w.tick(14 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"], "15 minutes after the job that woke it ended");
});

test("a wait flushed out by a dropped idle wake is woken again: the sweep's key moves with the wake's drop", async (t) => {
  const w = world(t);
  w.db.prepare("DELETE FROM facts WHERE subject = 'task:t1' AND type = 'task.created'").run();
  w.tick(20 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  // Dispatch gives the wake up: the task reads history_expired again, and the sweep opens a new row 15 minutes later.
  w.wakes.drop("dispatch", w.wakes.claim("dispatch")[0].key, "test");
  w.tick(16 * MIN);
  assert.deepEqual(await w.idle.sweep(), ["t1"]);
  assert.equal(w.wakes.claim("dispatch").length, 1);
});

test("the owner moving a task to todo makes its agent's wait due, a wait on the owner's answer included", async (t) => {
  const w = world(t);
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "retry later", until: new Date(w.now() + 24 * 60 * MIN).toISOString() });
  w.idle.reopened("t1");
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t1", "wait: the owner moved this task to todo. You waited: retry later"]]);
  w.add("work.waiting", "wait:t2", "t2", { reason: "owner_wait", note: "q", until: new Date(w.now() + 60 * MIN).toISOString() });
  w.wakes.open({ key: `wait:t2:${w.now() + 60 * MIN}:${w.now()}`, task: "t2", agent: AGENT, cause: "wait: q", at: w.now() + 60 * MIN });
  w.idle.reopened("t2");
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t2", "wait: the owner moved this task to todo. You waited: q"]]);
  assert.equal((w.db.prepare("SELECT count(*) AS n FROM facts WHERE type = 'work.resumed' AND subject = 'wait:t2'").get() as { n: number }).n, 1, "the explicit resume ends the answer wait in task state");
});

test("the owner moving a task to todo ends its answer wait even after dispatch claimed the wait's wake", async (t) => {
  const w = world(t);
  // An owner answer wait whose deadline arrived: dispatch claimed its wake (state claimed, no longer open) before the owner's move.
  w.add("work.waiting", "wait:t2", "t2", { reason: "owner_wait", note: "q", question: "q", until: new Date(w.now() + 60 * MIN).toISOString() });
  const key = `wait:t2:${w.now() + 60 * MIN}:${w.now()}`;
  w.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, until, state, claimed_by, claimed_at) VALUES (?, 't2', ?, 'wait: q', ?, ?, 'claimed', 'dispatch', ?)").run(key, AGENT, w.now(), w.now() + 60 * MIN, w.now());
  assert.equal(w.row("t2").reason, "owner_wait", "waiting on the owner's answer before the move");
  w.tick(MIN);
  w.idle.reopened("t2");
  assert.equal((w.db.prepare("SELECT count(*) AS n FROM facts WHERE type = 'work.resumed' AND subject = 'wait:t2'").get() as { n: number }).n, 1, "the explicit resume is recorded without an open wake to find");
  assert.notEqual(w.row("t2").reason, "owner_wait", "the task no longer reads as waiting on the owner's answer");
});

test("a PR wait until deployed is not ended by its merge, only by the deploy", async (t) => {
  const w = world(t, { product: "acme/product" });
  await w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "verify the fix", on: { ref: "acme/product#12", until: "deployed" } });
  w.tick(MIN);
  w.add("pr.merged", "pr:acme/product#12", null, { sha: "0123456789abcdef0123456789abcdef01234567", head: "f".repeat(40) }, "module:github");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), [], "merged, not deployed");
  w.tick(MIN);
  w.add("pr.deployed", "pr:acme/product#12", null, { pr: "acme/product#12", generation: 8 }, "kernel");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => r.cause), ["wait: acme/product#12 is deployed (generation 8). You waited: verify the fix"]);
});

test("an `on` that is not one of the typed forms is refused at once, naming them; words from an old caller are a plain timer", async (t) => {
  const w = world(t, { product: "acme/product" });
  const wait = (on) => w.idle.wait({ agent: AGENT, key: "eng", task: "t1" }, { reason: "x", on });
  for (const on of [{ ref: "#12", until: "merged" }, { ref: "acme/widgets#12" }, { sha: "xyz", until: "merged" }, { sha: "0123456789ab", until: "closed" }, { task: "T9", until: "merged" }, { ref: "acme/widgets#12", task: "T9", until: "merged" }]) {
    await assert.rejects(wait(on), { status: 400, message: /on is \{ref: "owner\/repo#N"/ }, JSON.stringify(on));
  }
  await assert.rejects(wait({ ref: "acme/widgets#12", until: "deployed" }), { status: 400, message: /only acme\/product deploys/ });
  assert.equal(w.rows().length, 0, "nothing armed");
  // A caller still on the old schema during an apply: its words are a plain day-long timer, never a refusal.
  const r = await wait("PR acme/widgets#12 merges");
  assert.equal(Date.parse(r.until), w.now() + 864e5);
  w.tick(MIN);
  w.add("pr.merged", "pr:acme/widgets#12", null, { sha: "0123456789abcdef0123456789abcdef01234567", head: "f".repeat(40) }, "module:github");
  await w.idle.settle();
  assert.deepEqual(w.wakes.claim("dispatch"), [], "words are not read");
});

test("at start, an agent wait stored with an untyped `on` is made due once so its agent waits again; an owner or connection wait is left alone", async (t) => {
  const w = world(t);
  const until = w.now() + 60 * MIN;
  w.add("work.waiting", "wait:t1", "t1", { reason: "agent_wait", note: "the fix lands", until: new Date(until).toISOString(), on: "PR acme/widgets#12 merges" });
  w.wakes.open({ key: `wait:t1:${until}:${w.now()}`, task: "t1", agent: AGENT, cause: "wait: the fix lands", at: until });
  w.add("work.waiting", "wait:t2", "t2", { reason: "owner_wait", note: "q", question: "q", until: new Date(until).toISOString(), on: "the answer" });
  w.wakes.open({ key: `wait:t2:${until}:${w.now()}`, task: "t2", agent: AGENT, cause: "wait: q", at: until });
  // Connect wakes a connection wait itself.
  w.db.exec("CREATE TABLE connection_waits (module TEXT, account TEXT, task TEXT, agent TEXT, at INTEGER)");
  w.db.prepare("INSERT INTO connection_waits VALUES ('google', '', 't3', ?, 0)").run(AGENT);
  w.add("work.waiting", "wait:t3", "t3", { reason: "agent_wait", note: "waiting for the Google connection", until: new Date(until).toISOString(), on: "google connection" });
  w.wakes.open({ key: `wait:t3:${until}:${w.now()}`, task: "t3", agent: AGENT, cause: "wait: waiting for the Google connection", at: until });
  const logs = [];
  const start = () => createIdle({ db: w.db, facts: w.facts, state: { read: () => ({ tasks: [] }) }, wakes: w.wakes, owner: async () => ({ status: 404, json: {} }), now: w.now, log: (m, d) => logs.push([m, d]) });
  start();
  assert.deepEqual(w.wakes.claim("dispatch").map((r) => [r.task, r.cause]), [["t1", 'wait: you waited on "PR acme/widgets#12 merges"; task_wait `on` now names a ref, a sha or a task, so wait again with it. You waited: the fix lands']], "only the plain agent wait is due, with its old words");
  assert.deepEqual(logs.filter(([m]) => m === "task wait untyped made due"), [["task wait untyped made due", { n: 1 }]]);
  start();
  assert.equal(logs.filter(([m]) => m === "task wait untyped made due").length, 1, "a second start finds nothing");
});
