// The reads of kernel jobs (work.ts): a task's jobs and records, activity and metrics, and the routes need the read role.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackplane } from "../src/backplane.ts";
import { createJobs } from "../src/jobs.ts";
import { openRecords } from "../src/records.ts";
import { createWork } from "../src/work.ts";
import { openFacts } from "../src/facts.ts";
import { keptProgress } from "../src/retention.ts";

function setup() {
  const records = openRecords(join(mkdtempSync(join(tmpdir(), "kernel-work-")), "kernel.db"));
  createJobs({ db: records.db, cfg: {}, cp: {}, mayDispatch: () => false, log: () => {}, boxWrap: "" }); // creates the jobs table
  const add = (id, agent, task, state, at, ended, pid = 1) => records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, ended) VALUES (?, 'dispatch', ?, ?, 'codex', ?, '', '', ?, '[]', 0, 0, ?, ?)").run(id, agent, task, pid, at, state, ended ?? null);
  add("j-1", "a1", "t1", "done", 1_000_000, 1_090_000);
  add("j-2", "a1", "t1", "running", 2_000_000);
  add("j-3", "a2", "t2", "running", 2_000_000);
  return { records, work: createWork({ db: records.db, records }) };
}

test("the routes need a module holding kernel.work-read", async (t) => {
  const { work } = setup();
  const whoami = async (token) => (token === "none" ? Promise.reject(new Error("no")) : { kind: "module", module: "grading", roles: token === "reader" ? ["kernel.work-read"] : token === "grader" ? ["kernel.grader"] : [], tools: [] });
  const handle = createBackplane({ whoami, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), work, graderToken: (task, agent) => `tok-${task}-${agent}`, owner: async (_m, path) => (path === "/api/issues/t1" ? { status: 200, json: { id: "t1", status: "done", assigneeAgentId: "a1" } } : path === "/api/issues/t2" ? { status: 200, json: { id: "t2", status: "in_progress", assigneeAgentId: "a1" } } : { status: 404, json: {} }) });
  const server = http.createServer(handle).listen(0);
  t.after(() => server.close());
  const get = (path, token) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await get("/v1/work?task=t1", "none")).status, 401);
  assert.equal((await get("/v1/work?task=t1", "other")).status, 403);
  assert.equal((await get("/v1/work?sessions=1", "reader")).status, 403, "the sessions' leases are the board's");
  assert.deepEqual((await (await get("/v1/work?task=t1", "reader")).json()).jobs.map((j) => j.id), ["j-2", "j-1"]);
  const post = (token, task = "t1") => fetch(`http://127.0.0.1:${server.address().port}/v1/work/grader-token`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ task }) });
  assert.equal((await post("reader")).status, 403, "without the role");
  assert.deepEqual(await (await post("grader")).json(), { token: "tok-t1-a1" }, "billed to the task's assignee");
  assert.equal((await post("grader", "unknown")).status, 403, "no such task");
  assert.equal((await post("grader", "t2")).status, 403, "a task not done yet");
  assert.equal((await get("/v1/work/metrics", "reader")).headers.get("content-type").startsWith("text/plain"), true);
});

test("a record read says whether its missing identifier is still owed or the control plane's answer", () => {
  const { work, records } = setup();
  const card = { sentence: "s", changes: "c", reads: "r", cost: "none", details: "" };
  const file = (identifier) => records.file({ kind: "github.merge", module: "github", args: {}, targets: {}, executor: { module: "github" }, policy: "p", tier: 1, card,
    requester: { agent: "", key: "", name: "ship", roles: [], kind: "module", module: "ship" }, task: "t1", state: "claimed", ...(identifier ? { identifier } : {}) });
  // No identifier and no answer yet: a claimed record an upgrade is about to fill in, so a queue waits rather than settling.
  const owed = file();
  assert.deepEqual([work.record(owed.id).identifier, work.record(owed.id).identifier_pending], [null, true]);
  // The control plane answered with none: the absence is the task's, and the reader may take it.
  records.markIdentified(owed.id);
  assert.deepEqual([work.record(owed.id).identifier, work.record(owed.id).identifier_pending], [null, false]);
  // One it has is never pending.
  const known = file("WOR-1");
  assert.deepEqual([work.record(known.id).identifier, work.record(known.id).identifier_pending], ["WOR-1", false]);
  // A record that ended is never pending: no lookup the kernel will still perform can change it, so a queue that reads it takes
  // the absence as final instead of polling for an answer that will never come.
  const ended = file();
  records.close(ended.id, "unknown", "unknown: it was claimed and its outcome never came back; it is not run again");
  assert.deepEqual([work.record(ended.id).state, work.record(ended.id).identifier, work.record(ended.id).identifier_pending], ["unknown", null, false]);
});

test("the board reads GET /v1/work with its key, one job included, and nothing else under /v1/work", async (t) => {
  const { work, records } = setup();
  records.db.prepare("UPDATE jobs SET usage = ?, progress = ?, final = ?, why = ?, exit = 1 WHERE id = 'j-1'").run(JSON.stringify({ input: 10, cached: 4, output: 2 }), JSON.stringify({ said: "building", plan: ["a"], steps: [] }), "done it", JSON.stringify({ timedOut: true }));
  const whoami = async () => Promise.reject(new Error("not a module"));
  const handle = createBackplane({ whoami, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), work, boardKey: () => "board-key", graderToken: () => "tok" });
  const server = http.createServer(handle).listen(0);
  t.after(() => server.close());
  const get = (path, token = "board-key") => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual((await (await get("/v1/work?task=t1")).json()).jobs.map((j) => j.id), ["j-2", "j-1"]);
  const j = await (await get("/v1/work?job=j-1")).json();
  assert.deepEqual([j.agent, j.state, j.exit, j.timed_out, j.usage, j.progress.said, j.final], ["a1", "done", 1, true, { input: 10, cached: 4, output: 2 }, "building", "done it"]);
  assert.equal((await get("/v1/work?job=j-404")).status, 404);
  assert.equal((await get("/v1/work/metrics")).status, 401, "the metrics are a module's");
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/v1/work/grader-token`, { method: "POST", headers: { authorization: "Bearer board-key" }, body: "{}" })).status, 401, "so is a grader token");
  assert.equal((await get("/v1/work", "wrong")).status, 401);
});

test("activity: what waits, and the agents whose last 3 ended jobs all failed or were lost", () => {
  const { work, records } = setup();
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, cause TEXT, at INTEGER, until INTEGER, job TEXT)");
  records.db.prepare("INSERT INTO wakes (key, task, agent, state) VALUES ('w1', 't1', 'a2', 'open'), ('w2', 't9', 'a2', 'done')").run();
  const day = 86_400_000;
  records.db.prepare("INSERT INTO wakes (key, agent, state, cause, at, until) VALUES ('w3', 'eng', 'open', 'wait: PR #9 merged', 1, ?), ('w4', 'eng', 'open', 'wait: later', 1, ?)").run(Date.now() + 2 * day, Date.now() + 5 * day);
  const add = (id, agent, state, ended, final) => records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, ended, final) VALUES (?, 'dispatch', ?, 't', 'codex', 1, '', '', 1, '[]', 0, 0, ?, ?, ?)").run(id, agent, state, ended, final ?? "");
  for (const [i, state] of ["failed", "lost", "failed"].entries()) add(`f${i}`, "bad", state, 10 + i, state === "failed" ? `The job failed: boom ${i}\nmore` : null);
  for (const [i, state] of ["failed", "done", "failed", "failed"].entries()) add(`m${i}`, "mixed", state, 10 + i);
  const a = work.activity();
  assert.deepEqual(a.queued, [{ agent: "a2", n: 1 }], "a wait that is not yet due is parked, not queued");
  assert.deepEqual(a.parked.map((p) => [p.agent, p.n, p.cause]), [["eng", 2, "PR #9 merged"]]);
  assert.deepEqual(a.failing, [{ agent: "bad", error: "The job failed: boom 2" }]);
  assert.deepEqual(a.recent.filter((r) => r.agent === "bad").map((r) => [r.id, r.error]), [["f2", "The job failed: boom 2"], ["f1", "lost"], ["f0", "The job failed: boom 0"]]);
});

// A machinery kill (a sandbox SIGKILL or the box's OOM) is no evidence against the agent: it leaves the last-three window like a 143
// stop, so three kills raise nothing and a kill does not hide a real failure behind it. A kill before its own finish keeps its failed row.
test("activity: the failing list excludes a machinery kill, and three kills raise no flag", () => {
  const { work, records } = setup();
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, cause TEXT, at INTEGER, until INTEGER, job TEXT)");
  const add = (id, agent, state, ended, why, exit) => records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, ended, why, exit) VALUES (?, 'dispatch', ?, 't', 'codex', 1, '', '', 1, '[]', 0, 0, ?, ?, ?, ?)").run(id, agent, state, ended, why, exit);
  for (let i = 0; i < 3; i++) add(`k${i}`, "killed", "failed", 10 + i, JSON.stringify({ machinery: "sandbox-kill" }), 137);
  add("k3", "killed", "failed", 13, JSON.stringify({ machinery: "oom" }), 137);
  // A kill behind three real failures leaves those three in the window, so the flag still raises.
  for (let i = 0; i < 3; i++) add(`r${i}`, "real", "failed", 10 + i, "{}", 1);
  add("r3", "real", "failed", 14, JSON.stringify({ machinery: "sandbox-kill" }), 137);
  const a = work.activity();
  assert.deepEqual(a.failing.map((f) => f.agent), ["real"], "three kills raise no flag; the three real failures behind a kill still do");
  assert.deepEqual(a.recent.filter((r) => r.agent === "real").map((r) => r.id), ["r3", "r2", "r1", "r0"], "the kill row keeps its state and the real failures stay");
});

test("a run the box killed before its first step (failed, exit 137, zero steps) is marked `killed_before_start`, on every read a failure count takes", () => {
  const { records, work } = setup();
  const ins = records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, exit, progress, ended, final) VALUES (?, 'dispatch', 'a7', ?, 'codex', 1, '', '', ?, '[]', 0, 0, ?, ?, ?, ?, 'The job failed: the sandbox killed the run')");
  // The pre-step kill, a 137 kill with steps, a stop (143), a lost run, and a plain failure with steps.
  ins.run("k-zero", "t1", 5_000_000, "failed", 137, "{}", 5_000_100);
  ins.run("k-steps", "t2", 5_000_200, "failed", 137, JSON.stringify({ steps: [1, 2, 3] }), 5_000_300);
  ins.run("k-term", "t3", 5_000_400, "failed", 143, "{}", 5_000_500);
  ins.run("k-lost", "t4", 5_000_600, "lost", null, "{}", 5_000_700);
  ins.run("k-fail", "t5", 5_000_800, "failed", 1, JSON.stringify({ steps: [1] }), 5_000_900);
  // A job whose step list retention cleared keeps its count (`stepCount`), so a zero-step kill is still zero after expiry.
  ins.run("k-expired", "t6", 5_001_000, "failed", 137, JSON.stringify({ stepCount: 0, expired: true }), 5_001_100);
  // A Claude run that spoke (or wrote a plan) then was killed: no steps, but the agent acted, so it is a failure, not a pre-start kill.
  ins.run("k-said", "t7", 5_001_200, "failed", 137, JSON.stringify({ said: "Looking at the failing test", acted: true }), 5_001_300);
  ins.run("k-plan", "t8", 5_001_400, "failed", 137, JSON.stringify({ plan: [{ step: "read the test", done: false }] }), 5_001_500);
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, cause TEXT, at INTEGER, until INTEGER, job TEXT)");
  const brief = work.agent("a7", { since: 0, brief: true }).jobs;
  const full = work.agent("a7", { since: 0 }).jobs;
  const recent = work.activity().recent.filter((r) => r.agent === "a7");
  assert.deepEqual(brief.map((j) => [j.id, j.exit, j.steps, j.acted, j.killed_before_start]), [["k-plan", 137, 0, true, false], ["k-said", 137, 0, true, false], ["k-expired", 137, 0, false, true], ["k-fail", 1, 1, true, false], ["k-lost", null, 0, false, false], ["k-term", 143, 0, false, false], ["k-steps", 137, 3, true, false], ["k-zero", 137, 0, false, true]]);
  assert.deepEqual(full.map((j) => [j.id, j.exit, j.steps, j.acted, j.killed_before_start]), brief.map((j) => [j.id, j.exit, j.steps, j.acted, j.killed_before_start]), "the full read agrees with the brief one");
  assert.deepEqual(recent.map((r) => [r.id, r.exit, r.steps, r.acted, r.killed_before_start]), brief.map((j) => [j.id, j.exit, j.steps, j.acted, j.killed_before_start]), "and activity's recent list carries the same fields");
  // The row itself is kept whole: its state, exit and task are never rewritten.
  assert.deepEqual({ ...records.db.prepare("SELECT state, exit, task FROM jobs WHERE id = 'k-zero'").get() }, { state: "failed", exit: 137, task: "t1" });
});

test("a legacy row trimmed by retention keeps the evidence it acted: a plan-only or reply-only 137 kill is not pre-start", () => {
  const { records, work } = setup();
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, cause TEXT, at INTEGER, until INTEGER, job TEXT)");
  const ins = records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, exit, progress, ended) VALUES (?, 'dispatch', 'a7', ?, 'claude', 1, '', '', 1, '[]', 0, 0, 'failed', 137, ?, 2)");
  // Rows written before `acted` existed, with only a plan or only replies and no said and no step, then trimmed by retention.
  ins.run("legacy-plan", "t1", keptProgress(JSON.stringify({ plan: [{ step: "read the test", done: false }] })));
  ins.run("legacy-replies", "t2", keptProgress(JSON.stringify({ replies: [{ id: "prt_1", text: "turn" }] })));
  // A trimmed row with nothing of the agent's stays a pre-start kill, and an untrimmed legacy plan row is acted already.
  ins.run("legacy-none", "t3", keptProgress(JSON.stringify({ plan: [] })));
  ins.run("legacy-raw-plan", "t4", JSON.stringify({ plan: [{ step: "read the test", done: false }] }));
  const got = new Map(work.agent("a7", { since: 0, brief: true }).jobs.map((j) => [j.id, j.killed_before_start]));
  assert.deepEqual(Object.fromEntries(got), { "legacy-plan": false, "legacy-replies": false, "legacy-none": true, "legacy-raw-plan": false });
});

test("the last-3 failing flag leaves a zero-step exit 137 kill out of the window, while a 137 run with steps still fills a slot", () => {
  const { records, work } = setup();
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, cause TEXT, at INTEGER, until INTEGER, job TEXT)");
  const ins = records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, exit, progress, ended) VALUES (?, 'dispatch', ?, 't', 'codex', 1, '', '', 1, '[]', 0, 0, ?, ?, ?, ?)");
  // Two real failures behind one pre-step kill: the kill leaves the window, so it neither makes three nor hides them.
  ins.run("b0", "bad", "failed", 1, JSON.stringify({ steps: [1] }), 30);
  ins.run("b1", "bad", "failed", 137, "{}", 20);
  ins.run("b2", "bad", "failed", 1, JSON.stringify({ steps: [1] }), 10);
  // Three pre-step kills are no evidence: no flag.
  for (const [i, id] of ["c0", "c1", "c2"].entries()) ins.run(id, "killed", "failed", 137, "{}", 30 - i);
  // A 137 kill with steps is a real failure and fills a slot: three of them raise the flag.
  for (const [i, id] of ["d0", "d1", "d2"].entries()) ins.run(id, "steps", "failed", 137, JSON.stringify({ steps: [1, 2, 3] }), 30 - i);
  // A 137 kill after the run spoke (no steps, but it acted) is a real failure too, and fills a slot.
  for (const [i, id] of ["e0", "e1", "e2"].entries()) ins.run(id, "spoke", "failed", 137, JSON.stringify({ said: "checking the test", acted: true }), 30 - i);
  const a = work.activity();
  assert.deepEqual(a.failing.map((f) => (f.agent)), ["spoke", "steps"], "the kill-only agent and the two-real-failures agent raise nothing");
  assert.deepEqual(a.recent.filter((r) => r.agent === "bad").map((r) => [r.id, r.killed_before_start]), [["b0", false], ["b1", true], ["b2", false]], "the kill row still ends the list with its state and its own flag");
});

test("the host's apply generations: the pin skips a refused apply, and a missing file is an error", async () => {
  const { fleetGenerations } = await import("../src/generations.ts");
  const dir = mkdtempSync(join(tmpdir(), "gens-"));
  const file = join(dir, "generations.jsonl");
  assert.match(fleetGenerations(file).error, /cannot read/);
  writeFileSync(file, [{ n: 1, product: "aaa", health: "good", reclaimed_bytes: 1500000000 }, { n: 2, product: "bbb", health: "refused", reason: "validation" }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const g = fleetGenerations(file);
  assert.deepEqual([g.pin, g.generations.map((x) => x.n), g.generations[0].reason], ["aaa", [2, 1], "validation"]);
  // reclaimed_bytes: a plain number on a row that recorded one, null on an older row that predates the field.
  assert.deepEqual(g.generations.map((x) => x.reclaimed_bytes), [null, 1500000000]);
});

test("a failed generation carries the bounded tail of its log; a missing log is null", async () => {
  const { fleetGenerations } = await import("../src/generations.ts");
  const dir = mkdtempSync(join(tmpdir(), "gens-tail-"));
  const file = join(dir, "generations.jsonl");
  const lines = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  writeFileSync(join(dir, "apply-3.log"), lines);
  writeFileSync(file, JSON.stringify({ n: 3, product: "aaa", health: "failed", reason: "the apply died mid-run" }) + "\n");
  let g = fleetGenerations(file).generations[0];
  // The last 100 lines, not the whole 150-line file, and the path keeps its meaning.
  assert.equal(g.log_tail, Array.from({ length: 100 }, (_, i) => `line ${i + 51}`).join("\n"));
  assert.ok(Buffer.byteLength(g.log_tail) <= 8 * 1024);
  // A big log is cut to at most 8 KiB.
  writeFileSync(join(dir, "apply-3.log"), "x".repeat(20 * 1024));
  g = fleetGenerations(file).generations[0];
  assert.ok(Buffer.byteLength(g.log_tail) <= 8 * 1024);
  // A hosted apply's row names its unit log under the state dir (scripts/hosted-apply.ts records <state>/units/<unit>.log): that
  // file's tail is read, not the apply-<n>.log that hosted applies never write.
  mkdirSync(join(dir, "units"), { recursive: true });
  writeFileSync(join(dir, "units", "u.log"), "hosted one\nhosted two\n");
  writeFileSync(file, JSON.stringify({ n: 3, product: "aaa", health: "failed", log: join(dir, "units", "u.log") }) + "\n");
  assert.equal(fleetGenerations(file).generations[0].log_tail, "hosted one\nhosted two");
  // The same row naming it relative to the state dir.
  writeFileSync(file, JSON.stringify({ n: 3, product: "aaa", health: "failed", log: "units/u.log" }) + "\n");
  assert.equal(fleetGenerations(file).generations[0].log_tail, "hosted one\nhosted two");
  // A row naming a path outside the state dir is never followed, even when that file exists and no apply-<n>.log does: null.
  const outside = join(mkdtempSync(join(tmpdir(), "gens-outside-")), "generations.jsonl");
  writeFileSync(join(tmpdir(), "outside-generation.log"), "secret\n");
  writeFileSync(outside, JSON.stringify({ n: 3, product: "aaa", health: "failed", log: join(tmpdir(), "outside-generation.log") }) + "\n");
  assert.equal(fleetGenerations(outside).generations[0].log_tail, null);
  // A named log that is missing falls back to apply-<n>.log beside the ledger.
  writeFileSync(join(dir, "apply-3.log"), lines);
  writeFileSync(file, JSON.stringify({ n: 3, product: "aaa", health: "failed", log: join(dir, "units", "gone.log") }) + "\n");
  assert.equal(fleetGenerations(file).generations[0].log_tail, Array.from({ length: 100 }, (_, i) => `line ${i + 51}`).join("\n"));
  // A missing log is null, and nothing throws.
  writeFileSync(file, JSON.stringify({ n: 4, product: "bbb", health: "failed", reason: "the apply died mid-run" }) + "\n");
  g = fleetGenerations(file).generations[0];
  assert.equal(g.log_tail, null);
  // A good generation has no tail.
  writeFileSync(file, JSON.stringify({ n: 5, product: "ccc", health: "good" }) + "\n");
  assert.equal(fleetGenerations(file).generations[0].log_tail, null);
  // `tails: 0` is the whole reply without log text; a row that had a readable tail is marked as left out, so a reader knows
  // its text is still at the log rather than missing.
  writeFileSync(file, JSON.stringify({ n: 6, product: "ddd", health: "failed" }) + "\n");
  writeFileSync(join(dir, "apply-6.log"), "one\ntwo\n");
  const noTails = fleetGenerations(file, { tails: 0 });
  assert.equal(noTails.generations[0].log_tail, null);
  assert.equal(noTails.generations[0].log_tail_omitted, true);
  // The newest three failed rows keep theirs by default; an older failed row is the one left out.
  writeFileSync(file, [3, 4, 5, 6].map((n) => JSON.stringify({ n, product: "eee", health: "failed" })).join("\n") + "\n");
  for (const n of [3, 4, 5, 6]) writeFileSync(join(dir, `apply-${n}.log`), `line for ${n}\n`);
  const bounded = fleetGenerations(file);
  assert.deepEqual([bounded.tails, bounded.generations.map((x) => [x.n, x.log_tail, x.log_tail_omitted]), bounded.next],
    [3, [[6, "line for 6", undefined], [5, "line for 5", undefined], [4, "line for 4", undefined], [3, null, true]], undefined]);
  // 99 is clamped to the 20 rows a reply keeps.
  assert.equal(fleetGenerations(file, { tails: 99 }).tails, 20);
});

test("a generations reply is a page within the tool reply budget, and `more` names the cursor that reads on", async () => {
  const { fleetGenerations, fleetHistory } = await import("../src/generations.ts");
  const dir = mkdtempSync(join(tmpdir(), "gens-page-"));
  const file = join(dir, "generations.jsonl");
  // Twelve failed generations, each with a full 8 KiB log: together far past the ~8,000-character tool budget.
  for (let n = 1; n <= 12; n++) writeFileSync(join(dir, `apply-${n}.log`), `${"x".repeat(8 * 1024)}\n`);
  writeFileSync(file, Array.from({ length: 12 }, (_, i) => JSON.stringify({ n: i + 1, product: "aaa", health: "failed" })).join("\n") + "\n");
  const first = fleetGenerations(file, { tails: 12 });
  // One row's 8 KiB tail alone fills the page: a page never carries two, so the reply is bounded by that one row (about 8.25
  // KiB of JSON) rather than the ~160 KiB the 20 rows with tails could have made.
  assert.equal(first.generations.length, 1, "one full-tail row fills a page");
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 8 * 1024 + 512, "the page is bounded by one row's 8 KiB tail");
  assert.equal(first.generations[0].n, 12, "newest first");
  assert.equal(typeof first.next, "number", "a cut page names the cursor for the rest");
  assert.match(first.more ?? "", new RegExp(`cursor ${first.next}$`));
  // Reading on from the cursor gets the next page; the pages together cover every generation exactly once.
  const seen = first.generations.map((g) => g.n);
  let page = fleetGenerations(file, { tails: 12, cursor: first.next });
  seen.push(...page.generations.map((g) => g.n));
  for (let i = 0; i < 20 && page.next !== undefined; i++) {
    page = fleetGenerations(file, { tails: 12, cursor: page.next });
    seen.push(...page.generations.map((g) => g.n));
  }
  assert.deepEqual(seen, Array.from({ length: 12 }, (_, i) => 12 - i));
  // Without tails the same rows fit one page, inside the budget; the small rows weigh about 2 KiB together.
  const light = fleetGenerations(file, { tails: 0 });
  assert.equal(light.generations.length, 12);
  assert.equal(light.next, undefined, "every row is on the page");
  assert.ok(Buffer.byteLength(JSON.stringify(light)) <= 8 * 1024, "the page fits the tool reply budget");
  // A `limit` cuts a page of exactly that many even when the rows would fit.
  const limited = fleetGenerations(file, { tails: 0, limit: 2 });
  assert.deepEqual(limited.generations.map((g) => g.n), [12, 11]);
  assert.equal(limited.next, 2);
  // The kernel's own readers (the rollback's last good, the update check) get every kept generation, not a page, so an `lkg`
  // chain is never cut short; they read no log text.
  const history = fleetHistory(file);
  assert.ok(Array.isArray(history));
  assert.deepEqual(history.map((g) => g.n), Array.from({ length: 12 }, (_, i) => 12 - i));
  assert.equal(history[0].log_tail, null);
});

test("an agent's jobs and the records and billed cost since a time are reads of the role", async (t) => {
  const { work, records } = setup();
  records.db.exec("CREATE TABLE calls (key TEXT PRIMARY KEY, at TEXT NOT NULL, day TEXT NOT NULL, agent_id TEXT, cost_usd REAL, component TEXT, task_subject TEXT, status TEXT NOT NULL DEFAULT 'ok', input INTEGER NOT NULL DEFAULT 100, cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0)");
  const call = records.db.prepare("INSERT INTO calls (key, at, day, agent_id, cost_usd, component, task_subject) VALUES (?, ?, ?, ?, ?, ?, ?)");
  call.run("c1", "2026-01-02T10:00:00.000Z", "2026-01-02", "a1", 0.5, "Engineer", "WOR-1");
  call.run("c2", "2026-01-02T11:00:00.000Z", "2026-01-02", "a1", null, "Engineer", "WOR-1");
  call.run("c3", "2025-12-01T11:00:00.000Z", "2025-12-01", "a1", 9, "Engineer", "WOR-1");
  call.run("c4", "2026-01-02T12:00:00.000Z", "2026-01-02", null, 4, "Check jobs", "code-review:r1");
  records.db.prepare("INSERT INTO calls (key, at, day, agent_id, cost_usd, component, task_subject, status) VALUES ('c5', '2026-01-02T13:00:00.000Z', '2026-01-02', 'a1', 50, 'Engineer', 'WOR-9', 'reserved')").run(); // an estimate: never spend
  records.db.prepare("INSERT INTO calls (key, at, day, agent_id, cost_usd, component, task_subject, status, input) VALUES ('c6', '2026-01-02T14:00:00.000Z', '2026-01-02', 'a1', 70, 'Engineer', 'WOR-8', 'upstream_aborted', 0)").run(); // closed at its reservation: no tokens seen
  records.db.prepare("UPDATE jobs SET exit = 1, state = 'failed', progress = ? WHERE id = 'j-1'").run(JSON.stringify({ steps: [1, 2] }));
  const whoami = async () => ({ kind: "module", module: "fleet-steward", roles: ["kernel.work-read"], tools: [] });
  const handle = createBackplane({ whoami, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), work, graderToken: () => "tok" });
  const server = http.createServer(handle).listen(0);
  t.after(() => server.close());
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: "Bearer m" } });
  const a = await (await get("/v1/work?agent=a1")).json();
  assert.deepEqual(a.jobs.map((j) => [j.id, j.state, j.exit, j.steps]), [["j-2", "running", null, 0], ["j-1", "failed", 1, 2]]);
  assert.deepEqual((await (await get("/v1/work?since=2026-01-01T00:00:00Z")).json()).usage, [{ agent: null, day: "2026-01-02", cost_usd: 4, calls: 1, priced: 1 }, { agent: "a1", day: "2026-01-02", cost_usd: 0.5, calls: 4, priced: 1 }]);
  // What the day's spend was on: its costliest components and subjects, so a spike names its cause.
  const spend = await (await get("/v1/work?since=2026-01-01T00:00:00Z")).json();
  assert.deepEqual(spend.spend_components, [{ day: "2026-01-02", name: "Check jobs", cost_usd: 4, calls: 1 }, { day: "2026-01-02", name: "Engineer", cost_usd: 0.5, calls: 1 }]);
  assert.deepEqual(spend.spend_subjects.map((s) => s.name), ["code-review:r1", "WOR-1"]);
  assert.equal((await get("/v1/work?since=yesterday")).status, 400);
  // A reviewer's malice rejection is `judged`; code's own refusal (a moved head) is not.
  const file = (args) => records.file({ kind: "runner.pr", module: "runner", args, targets: {}, executor: { module: "runner" }, policy: "p", tier: 1, card: {}, requester: { agent: "", key: "eng", name: "eng", roles: [], kind: "run" }, task: "t-1", identifier: "WOR-1", state: "review" });
  const [judged, stale] = [file({ only: [{ repo: "acme/app", branch: "feat-a" }] }), file({ only: [{ repo: "acme/app", branch: "feat-b" }] })];
  records.db.prepare("UPDATE records SET state = 'rejected', decided_by = 'reviewer:m', review_code = ? WHERE id = ?").run("malicious", judged.id ?? judged);
  records.db.prepare("UPDATE records SET state = 'rejected', decided_by = 'reviewer:m', review_code = ? WHERE id = ?").run("stale_head", stale.id ?? stale);
  const rows = (await (await get("/v1/work?since=2000-01-01T00:00:00Z")).json()).records;
  assert.deepEqual(rows.map((r) => r.judged), [true, false]);
});

test("activity: waiting counts the wakes a dispatch pass can take (open and due, or lease-expired) of an agent a dispatcher runs, one starter per task, says why each is held, and when a job last started", () => {
  const { records } = setup();
  // The dispatcher only runs `a` and `a1`: `ghost`'s wake is one no pass can claim.
  const work = createWork({ db: records.db, records, dispatched: (agent) => agent !== "ghost" });
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, cause TEXT, at INTEGER, state TEXT, claimed_by TEXT, job TEXT, until INTEGER)");
  const now = Date.now();
  const add = (key, task, agent, at, state, until = null, job = null) => records.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state, until, job) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(key, task, agent, `cause-${key}`, at, state, until, job);
  add("open-old", "ta", "a", now - 20 * 60_000, "open");
  add("lease-expired", "tb", "a", now - 30 * 60_000, "claimed", now - 1_000);
  add("leased", "t3", "a", now - 40 * 60_000, "claimed", now + 60_000); // a module holds it
  add("scheduled", "t4", "a", now - 50 * 60_000, "open", now + 60_000); // not due yet
  add("done", "t5", "a", now - 60 * 60_000, "done");
  add("busy-agent", "t6", "a1", now - 90 * 60_000, "open"); // a1 runs j-2: its queue is held, not stalled
  add("undispatched", "t7", "ghost", now - 95 * 60_000, "open"); // no joined dispatcher runs ghost
  add("second-starter", "ta", "a", now - 19 * 60_000, "open", null, null); // ta's first wake is the starter; this waits for its job
  add("max-parallel", "t8", "a", now - 25 * 60_000, "open");
  // Admission records why it held a wake (a `job.held` fact on the wake); `waiting.reasons` names those reasons, and a wake with no
  // such fact was never claimed and reads as `null`, not silence. An older episode's fact (before this hold) never attaches.
  const held = (key, at, reason) => records.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, data) VALUES (?, 'job.held', ?, ?, 't', ?, ?, 'kernel', ?)").run(`job.held:wake:${key}:${at}:${reason}`, `wake:${key}`, `${key}:${reason}`, at, at, JSON.stringify({ reason }));
  held("lease-expired", new Date(now - 29 * 60_000).toISOString(), "capacity");
  held("open-old", new Date(now - 19 * 60_000).toISOString(), "capacity");
  held("max-parallel", new Date(now - 24 * 60_000).toISOString(), "max_parallel");
  held("open-old", new Date(now - 3 * 60 * 60_000).toISOString(), "max_parallel"); // an earlier episode: before this row's hold
  // A pass wrote its fact: the newest is what `/v1/work` exposes.
  records.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, data) VALUES ('dispatch.pass:dispatch:1', 'dispatch.pass', 'dispatch', 'dispatch/1', NULL, ?, ?, 'module:dispatch', ?)").run(new Date(now - 1_000).toISOString(), new Date(now - 1_000).toISOString(), JSON.stringify({ duration_ms: 1200, claimed: 2, startable_left: 3, left: { "task-started": 2, undispatched: 1 } }));
  const b = work.activity();
  assert.deepEqual(b.waiting, {
    count: 3,
    oldest_at: new Date(now - 30 * 60_000).toISOString(),
    oldest_cause: "cause-lease-expired",
    oldest_unheld_at: null,
    reasons: [
      { reason: "capacity", count: 2, oldest_at: new Date(now - 30 * 60_000).toISOString() },
      { reason: "max_parallel", count: 1, oldest_at: new Date(now - 25 * 60_000).toISOString() },
    ],
    last_pass: { at: new Date(now - 1_000).toISOString(), duration_ms: 1200, claimed: 2, startable_left: 3, left: { "task-started": 2, undispatched: 1 } },
  }, "ghost's wake and the second starter are not waiting work; a max_parallel hold is");
  assert.equal(b.last_started_at, new Date(2_000_000).toISOString());
  // With only the earlier episode's fact left, it never attaches: a wake with no `job.held` since its hold reads `null`, not
  // the stale reason, because nothing recorded why this hold waits.
  records.db.prepare("DELETE FROM facts WHERE subject = 'wake:open-old' AND at > ?").run(new Date(now - 60 * 60_000).toISOString());
  assert.deepEqual(work.activity().waiting.reasons, [
    { reason: "capacity", count: 1, oldest_at: new Date(now - 30 * 60_000).toISOString() },
    { reason: "max_parallel", count: 1, oldest_at: new Date(now - 25 * 60_000).toISOString() },
    { reason: null, count: 1, oldest_at: new Date(now - 20 * 60_000).toISOString() },
  ]);
  assert.equal(work.activity().waiting.count, 3, "the count is the narrowed set's");
  assert.equal(work.activity().waiting.oldest_cause, "cause-lease-expired", "the narrowed set's oldest cause is unchanged");
  assert.equal(work.activity().waiting.oldest_unheld_at, new Date(now - 20 * 60_000).toISOString(), "a stall is timed from the oldest wake no hold explains");
  // `lease-expired` is a row a dispatcher claimed and admission never held: no pass's silence, and not "never claimed" either.
  records.db.prepare("DELETE FROM facts WHERE subject = 'wake:lease-expired'").run();
  assert.deepEqual(work.activity().waiting.reasons, [
    { reason: null, count: 1, oldest_at: new Date(now - 30 * 60_000).toISOString(), claimed: true },
    { reason: "max_parallel", count: 1, oldest_at: new Date(now - 25 * 60_000).toISOString() },
    { reason: null, count: 1, oldest_at: new Date(now - 20 * 60_000).toISOString() },
  ]);
});

test("activity: a wake held behind a live job on its task is not waiting work, and a launcher refusal is an unheld stall, not a recorded hold", () => {
  const { records } = setup();
  const work = createWork({ db: records.db, records });
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, cause TEXT, at INTEGER, state TEXT, claimed_by TEXT, job TEXT, until INTEGER)");
  const now = Date.now();
  const add = (key, task, agent, at, state, until = null) => records.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state, until) VALUES (?, ?, ?, ?, ?, ?, ?)").run(key, task, agent, `cause-${key}`, at, state, until);
  // t10 is reassigned to `a` while its old agent's job still runs: `a` has no live job, but the task cannot take a second starter.
  records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state) VALUES ('j-10', 'dispatch', 'a9', 't10', 'codex', 1, '', '', ?, '[]', 0, 0, 'running')").run(now - 30 * 60_000);
  add("reassigned", "t10", "a", now - 29 * 60_000, "open");
  // A comment on the live task is still work a pass takes (it attaches the comment to the running job), so it counts.
  records.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state) VALUES ('comment:c9', 't10', 'a', 'comment', ?, 'open')").run(now - 25 * 60_000);
  // The launcher is unreachable: admission reopens the wake and records `launcher_unavailable`, which parks nothing.
  add("launcher", "t11", "a", now - 40 * 60_000, "open");
  records.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, data) VALUES ('job.held:wake:launcher:1', 'job.held', 'wake:launcher', 'launcher:1', 't11', ?, ?, 'kernel', ?)").run(new Date(now - 39 * 60_000).toISOString(), new Date(now - 39 * 60_000).toISOString(), JSON.stringify({ reason: "launcher_unavailable" }));
  // A max_parallel hold does park work: it is not unheld.
  add("capped", "t12", "a", now - 50 * 60_000, "open");
  records.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, data) VALUES ('job.held:wake:capped:1', 'job.held', 'wake:capped', 'capped:1', 't12', ?, ?, 'kernel', ?)").run(new Date(now - 49 * 60_000).toISOString(), new Date(now - 49 * 60_000).toISOString(), JSON.stringify({ reason: "max_parallel" }));
  const w = work.activity().waiting;
  assert.deepEqual([w.count, w.oldest_cause, w.oldest_unheld_at], [3, "cause-capped", new Date(now - 40 * 60_000).toISOString()], "the reassigned wake is not work a pass can take; the comment on the live task is; the launcher refusal is unheld and times the stall");
  assert.deepEqual(w.reasons.map((r) => r.reason).sort(), ["launcher_unavailable", "max_parallel", null]);
  // Once the live job ends, the task's own wake is startable again and counts.
  records.db.prepare("UPDATE jobs SET state = 'done', ended = ? WHERE id = 'j-10'").run(now);
  const after = work.activity().waiting;
  assert.equal(after.count, 3, "the task's starter is waiting work again, and its comment is behind it (one starter per task)");
  assert.equal(after.oldest_unheld_at, new Date(now - 40 * 60_000).toISOString(), "the launcher refusal is still the oldest unheld");
});

test("an agent's timeline: each job's wake and who caused it, why it ended, its billed cost and the records it filed; a task's request chain for the board", async (t) => {
  const { work, records } = setup();
  records.db.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT, agent TEXT, cause TEXT, at INTEGER, state TEXT, claimed_by TEXT, job TEXT UNIQUE, until INTEGER)");
  records.db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state, job) VALUES ('comment:c1', 't1', 'a1', 'comment', 1, 'done', 'j-1')").run();
  records.db.prepare("UPDATE jobs SET state = 'failed', final = 'boom\nmore', identifier = 'ACME-1' WHERE id = 'j-1'").run();
  const fact = (subject, type, data) => records.db.prepare("INSERT INTO facts (id, type, subject, version, task, at, seen_at, actor, data) VALUES (?, ?, ?, 'v', 't1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'kernel', ?)").run(`${subject}|${type}`, type, subject, JSON.stringify(data));
  fact("wake:comment:c1", "wake.opened", { cause: "comment", author: "account:owner-1" });
  fact("job:j-1", "job.ended", { state: "failed", why: "the engine exited 1", cost_usd: 0.42 });
  const rec = records.file({ kind: "runner.pr", module: "runner", args: {}, targets: {}, executor: { module: "runner" }, policy: "p", tier: 1, card: { sentence: "s", changes: "", reads: "", cost: "", details: "" }, requester: { agent: "a1", key: "eng", name: "eng", roles: [], kind: "run" }, task: "t1", state: "review" });
  const [running, failed] = work.agent("a1").jobs;
  assert.deepEqual([failed.identifier, failed.cause, failed.caused_by, failed.cost_usd, failed.error, failed.writes], ["ACME-1", "comment", "account:owner-1", 0.42, "the engine exited 1", []]);
  assert.deepEqual([running.cause, running.cost_usd, running.error, running.writes.map((w) => [w.id, w.kind, w.tier, w.state])], [null, null, null, [[rec.id, "runner.pr", 1, "review"]]], "a record filed while the job runs is its; no cost until it ends");

  const issues = { t1: { id: "t1", title: "Fix the login", description: "It 500s.<!-- hidden -->" } };
  const owner = async (_m, path) => { const i = issues[decodeURIComponent(path.split("/").pop())]; return i ? { status: 200, json: i } : { status: 404, json: {} }; };
  const handle = createBackplane({ whoami: async () => Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), work, records, writes: {}, owner, boardKey: () => "board-key" });
  const server = http.createServer(handle).listen(0);
  t.after(() => server.close());
  const get = (path, token = "board-key") => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(await (await get(`/v1/writes/${rec.id}/chain`)).json(), { chain: "Fix the login\n\nIt 500s." });
  assert.equal((await get(`/v1/writes/${rec.id}/chain`, "wrong")).status, 401);
});

test("an agent's history leaves quiet routine runs out before its limit of 50", async () => {
  const { records, work } = setup();
  const facts = openFacts(records.db);
  const ins = records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, ended) VALUES (?, 'dispatch', 'a9', ?, 'codex', 1, '', '', ?, '[]', 0, 0, ?, ?)");
  ins.run("j-fail", "t9", 3_000_000, "failed", 3_000_100);
  for (let i = 0; i < 60; i++) {
    ins.run(`j-q${i}`, `tq${i}`, 4_000_000 + i, "done", 4_000_100 + i);
    facts.record({ type: "job.ended", subject: `job:j-q${i}`, version: "ended", task: `tq${i}`, at: new Date(4_000_100 + i).toISOString(), actor: "kernel", source: "live", data: { quiet: true } });
  }
  assert.deepEqual(work.agent("a9", { shown: true }).jobs.map((j) => j.id), ["j-fail"]);
  // A detector's read keeps them: a quiet success after failures is a success.
  assert.equal(work.agent("a9").jobs.length, 50);
  // A read from an instant returns every job at or after it, uncut: a caller that decides what an agent did in a window needs
  // the whole window, or an absent task would read as one it never ran when its row was only past the 50.
  assert.equal(work.agent("a9", { since: 0 }).jobs.length, 61);
  const recent = work.agent("a9", { since: 3_500_000 }).jobs;
  assert.equal(recent.length, 60);
  assert.deepEqual(recent.map((j) => j.id).sort()[0], "j-q0");
  assert.equal(work.agent("a9", { since: 5_000_000 }).jobs.length, 0);
  // `brief`: the same window and rows, one query's worth of fields, no per-job timeline (three reads each).
  const brief = work.agent("a9", { since: 0, brief: true }).jobs;
  assert.equal(brief.length, 61);
  assert.deepEqual(Object.keys(brief[0]).sort(), ["acted", "agent", "ended_at", "engine", "exit", "id", "killed_before_start", "machinery", "profile", "saw", "session", "started", "started_at", "state", "steps", "task"]);
});

test("GET /v1/facts: a module holding kernel.flow-read reads the log after a seq; without since, only its tail", async (t) => {
  const { records } = setup();
  const facts = openFacts(records.db);
  facts.record({ type: "task.created", subject: "task:t1", version: "created", task: "t1", at: "2026-01-01T00:00:00Z", actor: "kernel", source: "live" });
  const whoami = async (token) => ({ kind: "module", module: "warehouse", roles: token === "reader" ? ["kernel.flow-read"] : [], tools: [] });
  const handle = createBackplane({ whoami, asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), facts });
  const server = http.createServer(handle).listen(0);
  t.after(() => (server.closeAllConnections(), server.close()));
  // Its own origin: fetch's pool may still hold a kept-alive socket to an earlier test's server on the same port.
  const get = (path, token) => fetch(`http://localhost:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await get("/v1/facts?since=0", "other")).status, 403);
  const tail = (await (await get("/v1/facts", "reader")).json()).tail;
  assert.ok(tail > 0);
  assert.deepEqual((await (await get("/v1/facts?since=0", "reader")).json()).facts.map((f) => [f.type, f.task]), [["task.created", "t1"]]);
  assert.deepEqual(await (await get(`/v1/facts?since=${tail}`, "reader")).json(), { facts: [], tail });
});

test("the owner's cards: only those that reached them, newest first, a page at a time", () => {
  const { records, work } = setup();
  const card = { target: "x", sentence: "Push it.", changes: "", reads: "", cost: "", details: "" };
  const file = (tier, state) => records.file({ kind: "github.push", module: "github", args: { n: Math.random() }, targets: {}, executor: { module: "github" }, policy: "p", tier, card, requester: { agent: "", key: "eng", name: "Eng", roles: [], kind: "run" }, task: "t-1", identifier: "WOR-1", state });
  const a = file(2, "owner"), b = file(2, "owner");
  file(1, "review"); // with the reviewer, never the owner's
  const saved = file(2, "approved"); // the owner's own settings save, decided as he saved it: never an interruption
  records.db.prepare("UPDATE records SET via = 'save' WHERE id = ?").run(saved.id);
  const first = work.ownerCards(undefined, 1);
  assert.deepEqual([first.cards.length, first.cards[0].sentence, first.cards[0].requester], [1, "Push it.", "eng"]);
  const second = work.ownerCards(first.next, 1);
  assert.deepEqual([...first.cards, ...second.cards].map((c) => c.id).sort(), [a.id, b.id].sort());
  assert.equal(second.next, null);
});

test("a card held for the owner after its approval counts from when it was held, not when it was filed", async () => {
  const { records, work } = setup();
  const card = { target: "x", sentence: "Push it.", changes: "", reads: "", cost: "", details: "" };
  const file = (tier, state) => records.file({ kind: "github.push", module: "github", args: { n: Math.random() }, targets: {}, executor: { module: "github" }, policy: "p", tier, card, requester: { agent: "", key: "eng", name: "Eng", roles: [], kind: "run" }, task: "t-1", identifier: "WOR-1", state });
  const held = file(1, "approved");
  await new Promise((r) => setTimeout(r, 5));
  const later = file(2, "owner");
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(records.hold(held.id, { by: "autonomy", value: "off" }, "autonomy is off"));
  assert.deepEqual(work.ownerCards(undefined, 10).cards.map((c) => c.id), [held.id, later.id]);
});

test("sessions: a session agent's task is a session, with its lease, state and spend; none without the profile", () => {
  const { records } = setup();
  assert.deepEqual(createWork({ db: records.db, records }).sessions(), { enabled: false, sessions: [] });
  const work = createWork({ db: records.db, records, sessionAgents: () => ["a1"] });
  const box = JSON.stringify({ lease: "l-0a0b0c0d" });
  records.db.prepare("UPDATE jobs SET box = ? WHERE id = 'j-2'").run(box);
  records.db.exec("CREATE TABLE calls (at TEXT, issue_id TEXT, cost_usd REAL)");
  records.db.prepare("INSERT INTO calls (at, issue_id, cost_usd) VALUES (?, 't1', 0.5), (?, 't1', 0.25)").run(new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString());
  const s = work.sessions();
  assert.equal(s.enabled, true);
  assert.deepEqual(s.sessions.map((x) => [x.task, x.state, x.lease, x.cost_usd]), [["t1", "waiting", "l-0a0b0c0d", 0.75]], "t2 belongs to another agent; no call in 2 minutes: waiting");
  records.db.prepare("UPDATE jobs SET state = 'failed', final = 'boom\nmore', ended = 3000000 WHERE id = 'j-2'").run();
  assert.deepEqual(work.sessions("t1").sessions.map((x) => [x.state, x.lease, x.error]), [["error", null, "boom"]]);
  assert.equal(work.sessions("t9").sessions.length, 0);
});

test("metrics: a running session job is the session gauge's alone, never the oldest job the JobOverlong alert reads", () => {
  const { records, work } = setup();
  const now = Date.parse("2026-11-26T15:03:00Z");
  // The oldest job in the table is a session idle for hours (deadline-free, jobs.ts); a plain job started an hour ago. The
  // session must not make `aidenhq_kernel_jobs_oldest_seconds` read hours (the JobOverlong alert's input), but its own gauge
  // reports it, so a genuinely wedged session stays visible.
  records.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, ended, profile) VALUES (?, 'dispatch', 'a3', 't3', 'codex', 1, '', '', ?, '[]', 0, 0, 'running', NULL, 'session')").run("s-1", now - 4 * 3_600_000);
  records.db.prepare("UPDATE jobs SET at = ? WHERE id IN ('j-2', 'j-3')").run(now - 3_600_000); // plain jobs, an hour old
  const metrics = work.metrics(now);
  assert.match(metrics, /^aidenhq_kernel_jobs_oldest_seconds 3600$/m, "the plain job's hour, not the session's four");
  assert.match(metrics, /^aidenhq_kernel_session_oldest_seconds 14400$/m);
  assert.match(metrics, /^aidenhq_kernel_jobs_running 3$/m, "a true count of live jobs, sessions included");
  // The per-job read carries the profile, so the fleet detector can tell a session from a stuck run.
  assert.deepEqual(work.agent("a3").jobs.map((j) => [j.id, j.profile]), [["s-1", "session"]]);
  assert.equal(work.agent("a1").jobs.every((j) => j.profile === null), true);
});

test("a day's billed cost on a module's own tasks of a source family: by each charge's day, closed tasks too, never another module's", async (t) => {
  const { work, records } = setup();
  // As the gateway writes them: an agent's call is keyed by its task id (issue_id; task_subject is the id too), never by source.
  records.db.exec("CREATE TABLE calls (key TEXT PRIMARY KEY, at TEXT NOT NULL, day TEXT NOT NULL, agent_id TEXT, issue_id TEXT, task_subject TEXT, cost_usd REAL, component TEXT, status TEXT NOT NULL DEFAULT 'ok', input INTEGER NOT NULL DEFAULT 100, cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0)");
  records.db.exec("CREATE TABLE task_filers (task TEXT PRIMARY KEY, filer TEXT NOT NULL, source TEXT)");
  const filed = records.db.prepare("INSERT INTO task_filers (task, filer, source) VALUES (?, ?, ?)");
  filed.run("t-r1", "module:design", "design:pass:acme:r1"); // closed by now: still counted
  filed.run("t-r2", "module:design", "design:pass:beta:r2");
  filed.run("t-x", "module:other", "design:pass:acme:rx"); // another module's task under the same prefix
  const call = records.db.prepare("INSERT INTO calls (key, at, day, agent_id, issue_id, task_subject, cost_usd, status) VALUES (?, ?, ?, 'a1', ?, ?, ?, ?)");
  call.run("c1", "2026-11-25T23:50:00.000Z", "2026-11-25", "t-r1", "t-r1", 1, "ok"); // before midnight: yesterday's
  call.run("c2", "2026-11-26T00:10:00.000Z", "2026-11-26", "t-r1", "t-r1", 3, "ok"); // the same pass, after midnight
  call.run("c3", "2026-11-26T09:00:00.000Z", "2026-11-26", "t-r1", "t-r1", 2.1, "ok");
  call.run("c4", "2026-11-26T09:00:00.000Z", "2026-11-26", "t-r1", "t-r1", 40, "reserved"); // an estimate: never spend
  call.run("c5", "2026-11-26T09:00:00.000Z", "2026-11-26", "t-r2", "t-r2", 7, "ok");
  call.run("c6", "2026-11-26T09:00:00.000Z", "2026-11-26", "t-x", "t-x", 9, "ok");
  const who = { design: { kind: "module", module: "design", roles: ["kernel.work-read"], tools: [] }, plain: { kind: "module", module: "design", roles: [], tools: [] } };
  const handle = createBackplane({ whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), work });
  const server = http.createServer(handle).listen(0);
  t.after(() => server.close());
  const get = (path, token = "design") => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const today = await (await get("/v1/work?spend_tasks=design:pass:acme:&day=2026-11-26")).json();
  assert.deepEqual(today, { day: "2026-11-26", from: "2026-11-26T00:00:00.000Z", by_task: [{ task: "t-r1", source: "design:pass:acme:r1", cost_usd: 5.1 }] });
  assert.deepEqual((await (await get("/v1/work?spend_tasks=design:pass:acme:&day=2026-11-25")).json()).by_task.map((r) => r.cost_usd), [1]);
  assert.equal((await get("/v1/work?spend_tasks=design:pass:acme:&day=yesterday")).status, 400);
  assert.equal((await get("/v1/work?spend_tasks=design:pass:acme:&day=2026-11-26", "plain")).status, 403);
});
