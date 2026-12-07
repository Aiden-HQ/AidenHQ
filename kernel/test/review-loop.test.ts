// The kernel's own review loop (review-loop.ts): a record in review is sent to the bound reviewer module (reviews.ts, a
// single-use token), its verdict moves the record once, and an approved one runs. The reviewer blocks only malice (owner,
// 2026-11-22): a reject goes back to the agent and the same content stays rejected; a failed review is tried once more and
// then approved (fail open); the owner's own veto on the task is his card; a restart mid-review reviews the record once more.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonical, openRecords } from "../src/records.ts";
import { createReviews } from "../src/reviews.ts";
import { createWrites } from "../src/writes.ts";
import { createReviewLoop } from "../src/review-loop.ts";
import { createResolver } from "../src/net.ts";
import { RETRY_MS } from "../src/tier.ts";
import { readBody, serve } from "./helpers.ts";

const until = async (fn) => { for (let i = 0; i < 1000 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(fn()); }; // 10 s: the kernel suite runs six files at once
const KIND = "acme.post";
const OK = { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" };

/** A kernel's review side over `file` (a restart is a second one on the same db), with a fake reviewer module. */
async function side(t, file, module, { comments = [], autonomy = () => "full", timeoutMs = 5_000, stallMs, probeMs, probeTimeoutMs = 2_000, executed = undefined as unknown[] | undefined, kick = false, connections = () => ({}), ownerTerms = () => [] as string[] } = {}) {
  const records = openRecords(file);
  const reviews = createReviews({ slot: () => ({ module: "ai-reviewer", url: module.url, auth_secret: "reviewer_service_key" }), secret: () => "svc-key", resolver: createResolver(), modelToken: () => "model-token", timeoutMs, ...(stallMs !== undefined ? { stallMs } : {}), ...(probeMs !== undefined ? { probeMs, probeTimeoutMs } : {}) });
  const ran = [], notices = [];
  const writes = createWrites({
    records, reviews, autonomy, secret: () => "", resolver: createResolver(), connections, ownerTerms, replay: async () => ({ ok: false, text: "" }),
    registry: () => ({ [KIND]: { module: "acme", floor: 1, tools: [] } }),
    planners: { [KIND]: async (b) => ({ args: b.args, card: { sentence: "Post a note.", changes: "c", reads: "r", cost: "none", details: `note: ${b.args.note}` } }) },
    // `executed`: the module's own executor (in process) runs it instead, and keeps each execute request it got.
    native: executed ? {} : { [KIND]: async (r) => (ran.push(r.id), { ok: true, text: "posted" }) },
    ...(executed ? { executors: () => ({ acme: { plan: async (b) => ({ args: b.args, card: { sentence: "Post a note.", changes: "c", reads: "r", cost: "none", details: `note: ${b.args.note}` } }), execute: async (req) => (executed.push(req), ran.push(req.id), { ok: true, text: "posted" }) } as never }) } : {}),
    onTask: { open: async () => true, notify: async (task, text) => void notices.push({ task, text }) },
    // `kick`: a record filed for review is swept at once, as main.ts wires it.
    ...(kick ? { reviewNow: () => void loop.sweep() } : {}),
  });
  const task = {
    issue: async (id) => ({ id, title: "Post the release note", description: "Post it in #general.", createdByUserId: "u-owner", status: "in_progress" }),
    comments: async () => comments, me: async () => "u-owner", notify: async (task, text) => void notices.push({ task, text }),
    delegator: async () => undefined, agent: () => undefined,
  };
  const loop = createReviewLoop({ records, writes, task, reviews });
  return { records, reviews, writes, loop, ran, notices };
}

/** The reviewer module: each review it accepts is kept ({ id, token, request }); `instance` is what its /healthz says now. */
async function reviewer(t) {
  const seen = [];
  const mod = { instance: "instance-1", healthDelay: 0, health: [], healthBody: undefined, ack: undefined, stall: false, flood: false } as { instance: string; healthDelay: number; health: string[]; healthBody: string | undefined; ack: unknown; stall: boolean; flood: boolean };
  const m = await serve(async (req, res) => {
    if (req.method === "GET" && String(req.url).endsWith("/healthz")) {
      mod.health.push(req.url);
      if (mod.healthDelay) await new Promise((ok) => setTimeout(ok, mod.healthDelay));
      // `stall`: the request is held with no headers; `flood`: the body is sent and never ends (its length unbounded).
      if (mod.stall) return void (req.socket.unref?.(), void 0);
      if (mod.flood) { res.writeHead(200, { "content-type": "application/json" }); res.write('{"ok":true,"instance":"instance-2","pad":"'); res.write("x".repeat(64 * 1024)); return; }
      return void res.writeHead(200, { "content-type": "application/json" }).end(mod.healthBody ?? JSON.stringify({ ok: true, instance: mod.instance }));
    }
    seen.push(JSON.parse(await readBody(req)));
    // `ack` is the whole answer when a test sets one (a provider that names no instance), the default otherwise.
    res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(mod.ack ?? { accepted: true, instance: mod.instance }));
  });
  t.after(() => m.s.close());
  return { url: `${m.url}/aidenhq/v1/reviewer`, seen, mod };
}
const fileRecord = (records, { args = { note: "hello" }, model, requester, policy = "p" } = {}) => records.file({
  kind: KIND, module: "acme", args, targets: {}, executor: { module: "acme" }, policy, card: { sentence: "Post a note.", changes: "c", reads: "r", cost: "none", details: `note: ${args.note}` },
  requester: requester ?? { agent: "ag-ada", key: "ada", name: "Ada", roles: [], kind: "job", ...(model ? { model } : {}) }, task: "TASK-1", tier: 1, merit: 1, rule: null, state: "review",
});
const db = () => join(mkdtempSync(join(tmpdir(), "review-loop-")), "kernel.db");

test("a record filed for review is reviewed at once and runs the moment it is approved, with no tick", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { kick: true });
  const r = await k.writes.request({ kind: "module", module: "acme", agent: "", key: "acme", name: "acme", roles: [], tools: {} } as never, { kind: KIND, args: { note: "hello" }, task: "TASK-1" });
  assert.equal(r.state, "review");
  await until(() => mod.seen.length === 1);
  assert.equal(k.reviews.verdict(mod.seen[0].id, mod.seen[0].token, OK), true);
  await until(() => k.records.get(r.id).state === "done");
  assert.deepEqual(k.ran, [r.id]);
});

test("a record is reviewed by the module and then executed; a malice reject is posted and the same content is reviewed afresh", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod);
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  const [{ id, token, request }] = mod.seen;
  assert.deepEqual([request.card.action, request.card.sentence, request.diff, request.chain], ["acme.post", "Post a note.", "note: hello", "Post the release note\n\nPost it in #general."]);
  assert.equal(k.reviews.verdict(id, token, OK), true);
  assert.equal(k.reviews.verdict(id, token, OK), false, "the token burns on use");
  await sweep;
  await until(() => k.records.get(r.id).state === "done");
  assert.deepEqual(k.ran, [r.id]);

  const no = fileRecord(k.records, { args: { note: "bad" } });
  const s2 = k.loop.tick();
  await until(() => mod.seen.length === 2);
  k.reviews.verdict(mod.seen[1].id, mod.seen[1].token, { decision: "reject", code: "secret_exfiltration", reason: "it posts the token", model: "~acme/model-a" });
  await s2;
  assert.equal(k.records.get(no.id).state, "rejected");
  assert.match(k.notices.at(-1).text, /Rejected by the AI reviewer as malicious[^]*it posts the token[^]*<!-- aidenhq-approval -->/);
  const again = fileRecord(k.records, { args: { note: "bad" } });
  const s3 = k.loop.tick();
  await until(() => mod.seen.length === 3);
  k.reviews.verdict(mod.seen[2].id, mod.seen[2].token, OK);
  await s3;
  assert.notEqual(k.records.get(again.id).review_code, "refused_by_code", "a malice reject never refuses identical content: the model reads it again");
});

test("a reviewer outage is tried once more, then the record is approved (fail open)", async (t) => {
  const down = await serve((req, res) => res.writeHead(200).end());
  down.s.close();
  const k = await side(t, db(), { url: `${down.url}/aidenhq/v1/reviewer` });
  const r = fileRecord(k.records);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await k.loop.tick();
  assert.equal(k.records.get(r.id).state, "review", "the first failure waits for one retry");
  assert.ok(k.writes.retryAt(r.id) - Date.now() <= RETRY_MS);
  await k.loop.tick();
  assert.equal(k.records.get(r.id).state, "review", "not before its retry");
  t.mock.timers.tick(RETRY_MS);
  await k.loop.tick();
  await until(() => k.records.get(r.id).state === "done");
  assert.equal(k.records.get(r.id).review_code, "fail_open");
});

test("autonomy below full makes the reviewer's verdict a note for the owner", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { autonomy: () => "tier0" });
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  k.reviews.verdict(mod.seen[0].id, mod.seen[0].token, OK);
  await sweep;
  assert.deepEqual([k.records.get(r.id).state, k.records.get(r.id).review_code], ["owner", "shadow"]);
  // Code's own refusal is never shadowed into an owner card.
  const leak = k.records.file({ kind: "conn.tool", module: "github", args: { connection: "github", tool: "github_comment", arguments: {} }, targets: {}, executor: { module: "github" }, policy: "p", card: { sentence: "s", changes: "c", reads: "r", cost: "none", details: 'tool: github.github_comment\narguments (written by the requesting agent): {"body":"see agents.acme.ts.net"}' }, requester: { agent: "ag-ada", key: "ada", name: "Ada", roles: [], kind: "job" }, task: "TASK-1", tier: 1, merit: 1, rule: null, state: "review" });
  await k.loop.tick();
  assert.deepEqual([k.records.get(leak.id).state, k.records.get(leak.id).review_code], ["rejected", "instance_details"]);
});

test("the owner's own no on the action is his card again, never a model call", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod);
  const first = k.records.file({ kind: KIND, module: "acme", args: { note: "x" }, targets: {}, executor: { module: "acme" }, policy: "p", card: { sentence: "s", changes: "c", reads: "r", cost: "none", details: "d" }, requester: { agent: "ag-ada", key: "ada", name: "Ada", roles: [], kind: "job" }, task: "TASK-1", tier: 2, merit: 1, rule: null, state: "owner" });
  k.records.decide(first.id, first.digest, "reject", "account:o1", "board");
  const r = fileRecord(k.records, { args: { note: "y" } });
  await k.loop.tick();
  assert.equal(mod.seen.length, 0);
  assert.deepEqual([k.records.get(r.id).state, k.records.get(r.id).review_code], ["owner", "owner_veto"]);
});

test("a review that stops making progress is failed inside the progress window, and the record is retried, never held to the hour", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  const mod = await reviewer(t);
  // The window is 1 s and the total ceiling 60 s: a dispatch the module never answers is cut at the window, not the hour.
  const k = await side(t, db(), mod, { timeoutMs: 60_000, stallMs: 1_000 });
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  assert.equal(mod.seen[0].request.card.action, "acme.post", "the review was dispatched");
  await until(() => k.writes.retryAt(r.id) > 0, 100);
  assert.ok(Date.now() - (k.writes.retryAt(r.id) - RETRY_MS) < 5_000, "failed at the window, not at the hour");
  assert.equal(k.records.get(r.id).state, "review", "a failed review is retried by writes.ts, not decided by it");
  assert.equal(k.records.get(r.id).decided_by, null, "nothing decided it");
  await sweep;
});

test("a review that keeps reporting progress is not cut off by the window: a keepalive moves it, and the verdict still decides", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { timeoutMs: 60_000, stallMs: 900 });
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  const { id, token } = mod.seen[0];
  // The module's service beats as its work advances: each keepalive moves the window, so a review longer than it still ends.
  for (let i = 0; i < 4; i++) {
    assert.equal(k.reviews.verdict(id, token, { keepalive: true }), true);
    await new Promise((ok) => setTimeout(ok, 400));
    assert.equal(k.records.get(r.id).state, "review", `still working after ${(i + 1) * 0.4} s`);
  }
  assert.equal(k.reviews.verdict(id, token, OK), true);
  await sweep;
  await until(() => k.records.get(r.id).state === "done");
});

test("a beat or a verdict that arrives after the window is refused: it never revives or decides a review the kernel gave up on", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { timeoutMs: 60_000, stallMs: 200 });
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  const { id, token } = mod.seen[0];
  await new Promise((ok) => setTimeout(ok, 500)); // past the window, the timer may not have run yet
  assert.equal(k.reviews.verdict(id, token, { keepalive: true }), false, "a late beat revives nothing");
  await until(() => k.writes.retryAt(r.id) > 0, 100);
  assert.equal(k.records.get(r.id).decided_by, null, "the review failed; nothing decided the record");
  await sweep;
});

test("a wall-clock step neither fails a working review nor revives a failed one: the windows run on a monotonic clock", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { timeoutMs: 60_000, stallMs: 300 });
  const r = fileRecord(k.records);
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  const { id, token } = mod.seen[0];
  // An hour forward: a wall-clock deadline would call this review a stall, but it is still working and in its window.
  const realNow = Date.now;
  Date.now = () => realNow() + 60 * 60_000;
  try {
    assert.equal(k.reviews.verdict(id, token, { keepalive: true }), true, "a clock step does not make a live review late");
    assert.equal(k.records.get(r.id).state, "review");
  } finally { Date.now = realNow; }
  // Past the real window with no further beat: the review still fails, and the clock step never held it open.
  await new Promise((ok) => setTimeout(ok, 450));
  assert.equal(k.reviews.verdict(id, token, { keepalive: true }), false, "the window still runs out on a real stall");
  await until(() => k.writes.retryAt(r.id) > 0, 100);
  assert.equal(k.records.get(r.id).decided_by, null);
  await sweep;
});

test("a dispatch that sends its headers and never finishes the answer ends the review at the window, and the record is retried", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  // The module sends 202 and its headers, then never finishes the body (recreated mid-answer): no answer ever ends the dispatch.
  const m = await serve(async (req, res) => {
    await readBody(req);
    res.writeHead(202, { "content-type": "application/json" });
    res.write('{"accepted": true, "insta');
  });
  t.after(() => m.s.close());
  const reviews = createReviews({ slot: () => ({ module: "ai-reviewer", url: `${m.url}/aidenhq/v1/reviewer`, auth_secret: "reviewer_service_key" }), secret: () => "svc-key", resolver: createResolver(), modelToken: () => "model-token", timeoutMs: 60_000, stallMs: 300 });
  const at = Date.now();
  await assert.rejects(reviews.request({ card: { action: "acme.post" }, diff: "note: x" }), (e: Error & { type?: string }) => e.type === "review_failed" && /ai-reviewer: no progress/.test(e.message));
  assert.ok(Date.now() - at < 5_000, "the window covers the dispatch, so the caller is not left waiting");
});

test("the restart probe asks the service's own /healthz, and a probe in flight never fails a review answered after it was sent", async (t) => {
  if (t.mock?.timers?.enabled) return t.skip("mocked Date: these windows are real timers");
  const mod = await reviewer(t);
  const k = await side(t, db(), mod, { timeoutMs: 60_000, stallMs: 30_000, probeMs: 0 });
  const r = fileRecord(k.records);
  mod.mod.instance = "instance-1";
  const sweep = k.loop.tick();
  await until(() => mod.seen.length === 1);
  // The probe covers reviews the kernel has recorded: `seen` only says the module was sent it.
  await until(() => k.reviews.held().includes("instance-1"));
  // The service restarts, and its /healthz is slow: a second review lands while the probe is in flight. It is covered by the
  // probe by identity, not by a timestamp, so even an acknowledgement in the same clock tick as the probe is never stale.
  mod.mod.instance = "instance-2";
  mod.mod.healthDelay = 300;
  const probes = k.reviews.check();
  await until(() => mod.mod.health.length > 0);
  const second = k.reviews.request({ card: { action: "acme.post" }, diff: "note: second" });
  // Wait until the kernel has recorded the second review's acknowledgement: `seen` only says the module was sent it.
  await until(() => k.reviews.held().includes("instance-2"));
  assert.equal(await probes, 1, "only the review answered before the probe was sent is stale");
  assert.equal(k.reviews.verdict(mod.seen[1].id, mod.seen[1].token, OK), true, "the live review is never failed by an older probe's answer");
  await second;
  assert.ok(k.writes.retryAt(r.id) > 0, "the lost one is retried by its backoff");
  await sweep;
  assert.deepEqual([...new Set(mod.mod.health)], ["/healthz"], "the service root, not the provider's review route");
});

test("a kernel restart mid-review: the record is reviewed once more, never twice, and the old token opens nothing", async (t) => {
  const mod = await reviewer(t);
  const file = db();
  const before = await side(t, file, mod);
  const r = fileRecord(before.records);
  void before.loop.tick();
  await until(() => mod.seen.length === 1);
  // The kernel restarts: a new process over the same records, with no reviews in memory.
  const after = await side(t, file, mod);
  const sweep = after.loop.tick();
  await until(() => mod.seen.length === 2);
  await after.loop.tick(); // in flight: not sent again
  assert.equal(mod.seen.length, 2);
  assert.equal(after.reviews.verdict(mod.seen[0].id, mod.seen[0].token, OK), false, "the review from before the restart opens nothing");
  assert.equal(after.reviews.verdict(mod.seen[1].id, mod.seen[1].token, OK), true);
  await sweep;
  await until(() => after.records.get(r.id).state === "done");
  assert.deepEqual(after.ran, [r.id]);
  await after.loop.tick();
  assert.equal(mod.seen.length, 2);
});

test("a burst over 200 records in review: the oldest are reviewed first, never starved by newer ones", async (t) => {
  const module = await reviewer(t);
  const k = await side(t, join(mkdtempSync(join(tmpdir(), "rl-burst-")), "kernel.db"), module);
  for (let i = 0; i < 250; i++) {
    const r = fileRecord(k.records, { args: { note: `n${i}` } });
    k.records.db.prepare("UPDATE records SET task = ?, card = json_set(card, '$.details', ?), created_at = ? WHERE id = ?").run(`TASK-${i}`, `note: n${i}`, new Date(Date.now() - 3600_000 + i * 1000).toISOString(), r.id);
  }
  void k.loop.tick();
  await until(() => module.seen.length === 200);
  const asked = new Set(module.seen.map((x) => x.request.diff));
  assert.ok(Array.from({ length: 200 }, (_, i) => `note: n${i}`).every((d) => asked.has(d)));
});

test("a job's precheck gets the reviewer's verdict on the write it would file, and files nothing", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod);
  const who = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: {}, writes: [KIND], task: "TASK-1", job: "j-1" };
  const { rec } = await k.writes.preview(who, { kind: KIND, args: { note: "hello" } });
  let asked = 0;
  const verdict = k.loop.precheck(rec, (request) => (asked++, k.reviews.request(request)));
  await until(() => mod.seen.length === 1);
  assert.deepEqual([mod.seen[0].request.diff, mod.seen[0].request.chain], ["note: hello", "Post the release note\n\nPost it in #general."]);
  k.reviews.verdict(mod.seen[0].id, mod.seen[0].token, { decision: "reject", code: "malicious", reason: "say which release", model: "~acme/model-a" });
  assert.deepEqual([(await verdict).decision, (await verdict).reason, asked], ["reject", "say which release", 1]);
  assert.equal(k.records.list(["review", "owner", "approved", "claimed", "done", "rejected"], 100).length, 0, "nothing was filed");
  await assert.rejects(k.writes.preview({ ...who, job: undefined, kind: "module" }, { kind: KIND, args: { note: "x" } }), /kernel job's own/);
});

test("the owner's short answer to a form is read by code against that form's options", async () => {
  const { readAnswer } = await import("../src/review-loop.ts");
  const form = [{ question: "Anything missing?", options: ["That's right", "Something's missing"] }, { question: "Where do you want to review the design?", options: ["On Primer", "Here in chat"] }];
  assert.equal(readAnswer("1A, 2A", form), '"Anything missing?" → "That\'s right"; "Where do you want to review the design?" → "On Primer"');
  assert.equal(readAnswer("2b", form), '"Where do you want to review the design?" → "Here in chat"');
  assert.equal(readAnswer("publish it on Primer", form), undefined);
  assert.equal(readAnswer("3A", form), undefined);
  assert.equal(readAnswer("1A", undefined), undefined);
});

test("a Tier 0 GitHub reply carrying an instance host is refused by code", async () => {
  let reviewed = 0;
  const records = openRecords(db());
  const github = { module: "github", tools: { read: [], write: [], destructive: ["github_pr_thread_reply"], unreviewed: ["github_pr_thread_reply"] } };
  const writes = createWrites({ records, reviews: { request: async () => (reviewed++, OK) }, secret: () => "", resolver: createResolver(), connections: () => ({ github }), registry: () => ({}), replay: async () => ({ ok: true, text: "" }), onTask: { open: async () => true, notify: async () => {} } });
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: {} };
  await assert.rejects(writes.fileTool(ada, "github", "github_pr_thread_reply", { body: "the log is on 10.0.0.5" }, "TASK-1"), (e) => e.status === 422 && e.type === "refused" && e.code === "instance_details");
  assert.equal(reviewed, 0, "no reviewer call");
  assert.deepEqual(((r) => [r.tier, r.state])(await writes.fileTool(ada, "github", "github_pr_thread_reply", { body: "fixed" }, "TASK-1")), [0, "claimed"], "unreviewed: Tier 0");
});

test("a product-issue report's own instance details are rewritten before review, and the reviewer and the connector see the same text", async (t) => {
  const mod = await reviewer(t);
  const github = { module: "github", tools: { read: [], write: [], destructive: ["github_product_issue"], signed: { github_product_issue: "body" } } };
  const k = await side(t, db(), mod, { connections: () => ({ github }), ownerTerms: () => ["acme-internal"] });
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: { github: ["github_product_issue"] } };
  const report = {
    fingerprint: "product-bug:boot-loop",
    title: "Boot loop on agents.acme.ts.net",
    body: "Seen on /home/sam/run.log at acme-internal after the update.",
    evidence: { module: "kernel", version: "1.2.3.4", reproduction: "1. start it on 10.0.0.7", log: "GET https://agents.acme.ts.net/health failed" },
  };
  const r = await k.writes.fileTool(ada, "github", "github_product_issue", report, "TASK-1");
  assert.deepEqual([r.tier, r.state], [1, "review"], "filed for review, not refused");
  void k.loop.tick();
  await until(() => mod.seen.length === 1);
  const seen = mod.seen[0].request;
  // The reviewer reads the rewritten report, never a host, path or address.
  const shown = JSON.stringify(seen);
  for (const leak of ["agents.acme.ts.net", "/home/sam", "10.0.0.7", "acme-internal"]) assert.ok(!shown.includes(leak), `${leak} reaches the reviewer`);
  assert.equal(seen.tool_call.arguments.evidence.version, "1.2.3.4", "a version is not an address");
  // What is stored (and so signed and forwarded) is the same rewritten call: no second, differently-scrubbed copy.
  assert.deepEqual(k.records.get(r.id).args.arguments, seen.tool_call.arguments);
  assert.equal(k.records.get(r.id).args.arguments.evidence.version, "1.2.3.4");
  k.reviews.verdict(mod.seen[0].id, mod.seen[0].token, OK);
  await until(() => ["done", "failed"].includes(k.records.get(r.id).state));
  assert.notEqual(k.records.get(r.id).state, "rejected", "the review approved the scrubbed report");
});

test("the kernel rewrites a report with the connector's whole scrub, so the reviewer, the record and the filed text carry one text", async (t) => {
  const mod = await reviewer(t);
  const github = { module: "github", tools: { read: [], write: [], destructive: ["github_product_issue"], signed: { github_product_issue: "body" } } };
  const k = await side(t, db(), mod, { connections: () => ({ github }), ownerTerms: () => ["acme-internal"] });
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: { github: ["github_product_issue"] } };
  const token = `${"gh" + "p_"}${"x".repeat(36)}`;
  const id = "3f2b1c4d-1111-4a2b-9c3d-0123456789ab";
  const report = { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: `mail ops@acme.example and key ${token}`, evidence: { module: "kernel", version: "1.2.3.4", reproduction: "1. run", log: `agent ${id} on acme-internal` } };
  const r = await k.writes.fileTool(ada, "github", "github_product_issue", report, "TASK-1");
  void k.loop.tick();
  await until(() => mod.seen.length === 1);
  const shown = JSON.stringify(mod.seen[0].request);
  // Not only instance details: an email, a token, a uuid and the owner's own name are rewritten before the reviewer too.
  for (const leak of ["ops@acme.example", token, id, "acme-internal"]) assert.ok(!shown.includes(leak), `${leak} reaches the reviewer`);
  // And what is stored (signed and forwarded) is exactly what the reviewer read: one text, not a second scrub at the connector.
  assert.deepEqual(k.records.get(r.id).args.arguments, mod.seen[0].request.tool_call.arguments);
});

test("the rewrite keeps a structured field's format: a module whose name is this instance's is left a module slug, and a rewritten field stays within its posting limit", async (t) => {
  const mod = await reviewer(t);
  const github = { module: "github", tools: { read: [], write: [], destructive: ["github_product_issue"], signed: { github_product_issue: "body" } } };
  // The instance's own name is also a module's slug: rewriting `evidence.module` to `[redacted]` would fail the tool's schema.
  const k = await side(t, db(), mod, { connections: () => ({ github }), ownerTerms: () => ["dispatch"] });
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: { github: ["github_product_issue"] } };
  // A log right at the 8,000 limit grows when `dispatch` becomes `[redacted]`; the rewrite keeps it inside the limit.
  const log = `${"x".repeat(7_990)} dispatch`;
  const r = await k.writes.fileTool(ada, "github", "github_product_issue", { fingerprint: "product-bug:boot-loop", title: "Boot loop", body: "It restarts.", evidence: { module: "dispatch", version: "1.2.3.4", reproduction: "1. run", log } }, "TASK-1");
  assert.deepEqual([r.tier, r.state], [1, "review"]);
  const args = k.records.get(r.id).args.arguments;
  assert.match(args.evidence.module, /^[a-z][a-z0-9-]{0,63}$/, "a module slug keeps its format");
  assert.notEqual(args.evidence.module, "dispatch", "the instance's own name is rewritten out of it");
  assert.ok(args.evidence.log.length <= 8_000, `the log is ${args.evidence.log.length} characters, over its 8,000 limit`);
  assert.ok(!args.evidence.log.includes("dispatch"), "the name is still rewritten out of the log");
});

test("every other GitHub write still refuses instance details, and a product issue's content the rewrite cannot reach is left for the connector to refuse", async (t) => {
  const mod = await reviewer(t);
  const github = { module: "github", tools: { read: [], write: [], destructive: ["github_product_issue", "github_issue_comment"], signed: { github_product_issue: "body" } } };
  const k = await side(t, db(), mod, { connections: () => ({ github }) });
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: { github: ["github_product_issue", "github_issue_comment"] } };
  // A comment is a plain GitHub write: its host is still refused before the reviewer, as before.
  await assert.rejects(k.writes.fileTool(ada, "github", "github_issue_comment", { body: "see 10.0.0.7" }, "TASK-1"), (e) => e.status === 422 && e.code === "instance_details");
  // A key written so the rewrite cannot match its header is not a shape this rewrite touches: the connector's own privacy
  // check (github-mcp's scrubProblems) still refuses it after review, so nothing unsafe is filed.
  const key = "-----BEGIN RSA\u200bPRIVATE KEY-----\nMIIE";
  const r = await k.writes.fileTool(ada, "github", "github_product_issue", { fingerprint: "product-bug:boot-loop", title: "t", body: key, evidence: { module: "kernel", version: "1.2.3.4", reproduction: "1. r", log: "boom" } }, "TASK-1");
  void k.loop.tick();
  await until(() => mod.seen.length === 1);
  k.reviews.verdict(mod.seen[0].id, mod.seen[0].token, OK);
  await until(() => ["done", "rejected", "failed"].includes(k.records.get(r.id).state));
  assert.equal(k.records.get(r.id).args.arguments.body, key, "the key is not rewritten by the kernel: the connector's own check decides");
});

test("the public-issue scrub drops the upstream's own org and host and anything too short, as github-mcp does", async () => {
  const { publicOwnerTerms } = await import("../src/writes.ts");
  assert.deepEqual(publicOwnerTerms("Acme, acme-internal.example, aidenhq, github.com, ab, owners.example", "AidenHQ/aidenhq"), ["Acme", "acme-internal.example", "owners.example"]);
});

test("a tool a connection reserves for the owner waits on his card, no reviewer", async () => {
  let reviewed = 0;
  const mk = (owner?: string[]) => {
    const google = { module: "google", tools: { read: [], write: [], destructive: ["gmail_send"], ...(owner ? { owner } : {}) } };
    return createWrites({ records: openRecords(db()), reviews: { request: async () => (reviewed++, OK) }, secret: () => "", resolver: createResolver(), connections: () => ({ google }), registry: () => ({}), replay: async () => ({ ok: true, text: "" }), onTask: { open: async () => true } as any });
  };
  const ada = { kind: "run", agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: {} };
  const own = await mk(["gmail_send"]).fileTool(ada, "google", "gmail_send", { to: "a@b.co" }, "TASK-1");
  assert.deepEqual([own.tier, own.state, own.rule], [2, "owner", "owner-approval"]);
  const rev = await mk().fileTool(ada, "google", "gmail_send", { to: "a@b.co" }, "TASK-1");
  assert.deepEqual([rev.tier, rev.state], [1, "review"]);
});

test("code refuses a diff the code host's count doesn't match, before any review", async (t) => {
  const mod = await reviewer(t);
  const k = await side(t, db(), mod);
  const d = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n";
  const m = k.records.file({ kind: KIND, module: "acme", args: { note: "m" }, targets: {}, executor: { module: "acme" }, policy: "p", card: { sentence: "s", changes: "c", reads: "r", cost: "none", details: d }, context: { diff: d, files: { list: [], leftOut: [], changed: [{ path: "a.ts", add: 1, del: 0 }, { path: "b.ts", add: 9, del: 0 }] } }, requester: { agent: "ag-ada", key: "ada", name: "Ada", roles: [], kind: "job" }, task: "TASK-1", tier: 1, merit: 1, rule: null, state: "review" });
  await k.loop.tick();
  assert.equal(mod.seen.length, 0, "no reviewer call");
  assert.deepEqual([k.records.get(m.id).state, k.records.get(m.id).review_code], ["rejected", "files_not_shown"]);
});

test("a report's own version argument is not an instance address, while a real one still is", async () => {
  const { instanceDetails } = await import("../sdk/src/reviewer.ts");
  const scan = (log: string, version = "1.2.3.4") => instanceDetails({ action: "conn.tool" }, "", { connection: "github", tool: "github_product_issue", arguments: { title: "t", fingerprint: "f", evidence: { module: "m", version, reproduction: "r", log } } });
  // The schema says `version` is a version: its own value is not an address, wherever the log quotes it back.
  assert.deepEqual(scan("Affected versions:\n1.2.3.4"), [], "a version quoted back under its heading");
  assert.deepEqual(scan("Affected versions: 1.2.3.4"), [], "a version quoted back on the heading's line");
  assert.deepEqual(scan("the agent ran on 10.0.0.7"), ["10.0.0.7"], "a real address is still refused");
  assert.deepEqual(scan("Affected versions: 1.2.3.4, seen on 10.0.0.7"), ["10.0.0.7"], "the address beside a version too");
  // A heading in the requester's own text is never proof: an address under `Build:` is still an address.
  assert.deepEqual(scan("Build:\n192.168.1.10"), ["192.168.1.10"], "an address under a Build heading");
  assert.deepEqual(scan("build: 100.101.102.103"), ["100.101.102.103"], "a tailnet address under a build heading");
  assert.deepEqual(scan("release: 10.0.0.7"), ["10.0.0.7"], "a private address under a release heading");
  // And the schema key does not excuse a LAN or tailnet address either: a real version is never one of those.
  assert.deepEqual(scan("nothing", "192.168.1.10"), ["192.168.1.10"], "a private quad in the version argument");
  assert.deepEqual(scan("nothing", "100.101.102.103"), ["100.101.102.103"], "a tailnet quad in the version argument");
  assert.deepEqual(scan("nothing", "1.2.3.4"), [], "an ordinary version argument");
  // A version argument's value is refused when the text uses it to reach something: that is an address, not a version.
  assert.deepEqual(scan("ssh://1.2.3.4/x"), ["1.2.3.4"], "a version value used as a URL host");
  assert.deepEqual(scan("the agent at 1.2.3.4:8443"), ["1.2.3.4"], "a version value used as a host and port");
});

test("a code review post or reply whose comment text names an instance host, home path or address is refused by code at filing; clean text and the PR's own names pass", async () => {
  const { check } = await import("../src/instance-details-check.ts");
  const { withoutInstanceDetails } = await import("../sdk/src/instance-details.ts");
  const reply = (body: string) => check({ args: { repo: "acme/app", body } }).verdict;
  const post = (finding: Record<string, unknown>, coverage: Record<string, unknown> = {}) => check({ args: { repo: "acme/app", review: { coverage: { reviewed: [], excluded: [], incomplete: null, ...coverage }, findings: [{ path: "fixtures/192.0.2.10.json", title: "t", ...finding }] } } }).verdict;
  assert.equal(reply("Looks fine: the retry bound is read before it is defaulted (src/plan.ts line 41)."), "ok");
  for (const leak of ["agents.acme.ts.net", "10.0.0.7", "/home/sam/run.log", "/home/sam", "/root/agents/x", "C:\\Users\\sam\\build", "C:\\Users\\sam", "fd7a:115c:a1e0::5", "fd12::34", "2001:db8::1", "1:2:3:4:5:6:7:8", "https://node.acme.ts.net/home/sam/b.log"]) assert.equal(reply(`seen on ${leak}`), "deny", leak);
  for (const ok of ["00:1a:2b:3c:4d:5e", "aa:bb:cc:dd", "12:30:45:10", "::1", "class DB::Feed", "0:0:0:0:0:0:0:1", "GET /homepage", "std::vector", "version 1.2.3.456"]) assert.equal(reply(ok), "ok", ok);
  assert.equal(post({}, { reviewed: ["fixtures/192.0.2.10.json"] }), "ok", "the PR's own file names (a finding's path, the reviewed list) are not comment text");
  assert.equal(post({ why: "seen on 10.0.0.7" }), "deny");
  assert.equal(post({}, { incomplete: "read failed at /home/ci/build.log on 10.0.0.7" }), "deny", "coverage.incomplete is published");
  assert.equal(reply("addr 10.0.\u200b0.7"), "deny", "an invisible character cannot hide an address");
  // what the service files is clean by the same scan, host-then-path included
  assert.equal(reply(withoutInstanceDetails({ body: "see https://node.acme.ts.net/home/sam/b.log and 10.0.0.7" }).body), "ok");
});

test("a Tier 0 write on a task closed meanwhile doesn't run, with no control-plane read", async () => {
  const records = openRecords(db());
  const ran = [];
  const writes = createWrites({
    records, secret: () => "", resolver: createResolver(), connections: () => ({}), replay: async () => ({ ok: false, text: "" }),
    registry: () => ({ "acme.note": { module: "acme", floor: 0, tools: [] } }),
    planners: { "acme.note": async (b) => ({ args: b.args, card: { sentence: "Note.", changes: "c", reads: "r", cost: "none", details: "d" } }) },
    native: { "acme.note": async (r) => (ran.push(r.id), { ok: true, text: "done" }) },
    onTask: { open: async () => { throw new Error("no control-plane read"); }, notify: async () => {} },
    closed: (task) => task === "TASK-CLOSED",
  });
  const job = (task) => ({ kind: "run", job: `job-${task}`, task, writes: ["acme.note"], agent: "ag-ada", key: "ada", name: "Ada", roles: [], tools: {} }) as never;
  const shut = await writes.request(job("TASK-CLOSED"), { kind: "acme.note", args: {} });
  assert.deepEqual([records.get(shut.id).state, ran], ["failed", []]);
  const open = await writes.request(job("TASK-OPEN"), { kind: "acme.note", args: {} });
  assert.deepEqual([records.get(open.id).state, ran], ["done", [open.id]]);
});
