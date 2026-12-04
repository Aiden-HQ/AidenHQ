import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maintainerDecisionWake, maintainerPump, maintainerTriageWake, maintainerWake } from "../service/src/watcher.ts";
import { parseFiling } from "../../grading/service/src/store.ts";
import { parseRepos } from "@aidenhq/sdk/maintained-repos";

const kv = () => {
  const m = new Map();
  return { meta: (k) => m.get(k), setMeta: (k, v) => void m.set(k, v) };
};
const logs = () => {
  const info = [], warn = [];
  return { info: (o, m) => void info.push({ o, m }), warn: (o, m) => void warn.push({ o, m }), infoLines: info, warnLines: warn };
};
const issue = (number, trusted = true) => ({ number, trusted, labeled_at: "2026-01-01T00:00:00Z", actor: trusted ? "maintainer" : "stranger" });
const R = "acme/product";
const repo = (o = {}) => parseRepos(JSON.stringify([{ repo: R, ...o }]))[0];
const ev = (seq, kind, data = {}, o = {}) => ({ seq, resource: R, id: `${kind}:${seq}`, kind, data: { number: 1, ...data }, ...o });
/** The kernel's log and github-mcp's reads, faked: `log` is every event so far; a look reads those after its cursor. */
function world(o = {}) {
  const w = { log: [], gap: false, boots: 0, reads: [], bootstrap: { repos: [{ repo: R, issues: [], builds: [], decisions: [] }] }, ones: {}, fired: [], triaged: [], store: kv(), logs: logs(), repos: [repo({ triage: "new" })], ...o };
  const deps = (extra = {}) => ({
    feed: async (after) => (after === undefined ? { events: [], next: w.log.at(-1)?.seq ?? 0, gap: false } : { events: w.log.filter((e) => e.seq > after), next: w.log.at(-1)?.seq ?? after, gap: w.gap }),
    bootstrap: async () => (w.boots++, w.bootstrap),
    one: async (r, n, label) => (w.reads.push([r, n, label]), w.ones[`${n}:${label}`] ?? null),
    fire: async (_r, i, kind) => (w.fired.push([i.number, kind ?? "fix"]), true),
    triage: async (_r, n) => (w.triaged.push(n), true),
    comment: async (r, n, c) => (w.reads.push([r, n, `comment:${c}`]), w.comments?.[c] ?? { trusted: false, reason: "not trusted" }),
    decide: async (_r, n, c) => ((w.decided ??= []).push([n, c]), true),
    repos: () => w.repos, store: w.store, log: w.logs, ...extra,
  });
  const look = (extra) => maintainerPump(deps(extra));
  const state = () => JSON.parse(w.store.meta("maintainer_issues"));
  return Object.assign(w, { look, state });
}

test("the first look bootstraps the open labelled issues and takes the log's watermark; a later look reads only what is new", async () => {
  const w = world({ log: [ev(5, "issues.opened")], bootstrap: { repos: [{ repo: R, issues: [issue(41), issue(42, false)] }] } });
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.fired, [[41, "fix"]]);
  assert.equal(w.logs.infoLines.length, 1);
  assert.match(w.logs.infoLines[0].m, /untrusted/);
  assert.equal(w.state().feed.after, 5, "the event before the watermark is the bootstrap's, not replayed");
  assert.equal(await w.look(), 0);
  assert.equal(w.boots, 1);
});

test("a fix label on the feed gets one trust read and one task; an untrusted one is named once; another label does nothing", async () => {
  const w = world({ ones: { "7:agent-fix": issue(7), "8:Agent-Fix": issue(8, false) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix", actor: "someone" }), ev(2, "issues.labeled", { number: 8, label: "Agent-Fix" }), ev(3, "issues.labeled", { number: 9, label: "bug" }));
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.fired, [[7, "fix"]]);
  assert.deepEqual(w.reads, [[R, 7, "agent-fix"], [R, 8, "Agent-Fix"]]);
  w.log.push(ev(4, "issues.labeled", { number: 7, label: "agent-fix" }));
  assert.equal(await w.look(), 0, "a repeated label on a fired issue files nothing");
  assert.equal(w.logs.infoLines.length, 1);
});

test("a refused filing or a failed trust read leaves the cursor, says it once, and the next look redelivers", async () => {
  const w = world({ ones: { "7:agent-fix": issue(7) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix" }));
  const refuse = () => w.look({ fire: async () => false });
  assert.equal(await refuse(), 0);
  assert.equal(await refuse(), 0);
  assert.equal(w.state().attempts["1"].attempts, 2, "the failed event's attempt count is kept in state");
  assert.equal(w.logs.warnLines.length, 1);
  assert.equal(w.state().feed.after, 0);
  assert.equal(await w.look(), 1);
  assert.equal(w.state().attempts, undefined, "a handled event's attempt entry is deleted");
  assert.equal(w.state().feed.after, 1);
  w.log.push(ev(2, "issues.labeled", { number: 8, label: "agent-fix" }));
  assert.equal(await w.look({ one: async () => { throw new Error("github: 502"); } }), 0);
  assert.equal(w.state().feed.after, 1);
});

test("a handler that keeps throwing is skipped after three looks and the later event still commits", async () => {
  const w = world({ ones: { "8:agent-fix": issue(8) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix" }), ev(2, "issues.labeled", { number: 8, label: "agent-fix" }));
  const flaky = async (_r, n, label) => {
    if (n === 7) throw new Error("github: 502");
    return w.ones[`${n}:${label}`] ?? null;
  };
  for (let i = 0; i < 3; i++) assert.equal(await w.look({ one: flaky }), i === 0 ? 1 : 0);
  assert.deepEqual(w.fired, [[8, "fix"]], "the later event is filed while the first one is still failing");
  assert.equal(w.state().feed.after, 2, "the skipped event no longer holds the cursor");
  const warned = w.logs.warnLines.filter((l) => /skipped/.test(l.m));
  assert.equal(warned.length, 1);
  assert.equal(warned[0].o.seq, 1);
  assert.equal(warned[0].o.kind, "issues.labeled");
  assert.equal(warned[0].o.resource, R);
  assert.equal(warned[0].o.number, 7);
  assert.match(warned[0].o.err, /github: 502/);
  assert.deepEqual(w.state().skipped.map((s) => [s.seq, s.kind, s.resource, s.number]), [[1, "issues.labeled", R, 7]]);
  assert.equal(w.state().attempts, undefined);
  assert.equal(await w.look(), 0);
  assert.equal(w.boots, 2, "the skipped event's repo is bootstrapped on the next look");
  assert.equal(w.state().skipped, undefined, "the bootstrap completed and cleared the skip");
});

test("a refused filing for one issue does not hold the next labelled event", async () => {
  const w = world({ ones: { "7:agent-fix": issue(7), "8:agent-fix": issue(8) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix" }), ev(2, "issues.labeled", { number: 8, label: "agent-fix" }));
  const fire = async (_r, i, kind) => {
    if (i.number === 7) return false;
    w.fired.push([i.number, kind ?? "fix"]);
    return true;
  };
  for (let i = 0; i < 3; i++) assert.equal(await w.look({ fire }), i === 0 ? 1 : 0);
  assert.deepEqual(w.fired, [[8, "fix"]], "the refused issue's event does not stop the next labelled event");
  assert.equal(w.state().feed.after, 2);
  assert.deepEqual(w.state().skipped.map((s) => s.seq), [1]);
  assert.equal(w.logs.warnLines.filter((l) => /skipped/.test(l.m)).length, 1);
});

test("after a skip the repo is bootstrapped again and its issue is filed once", async () => {
  const w = world();
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix" }));
  w.ones["7:agent-fix"] = issue(7);
  const flaky = async () => { throw new Error("github: 502"); };
  for (let i = 0; i < 3; i++) await w.look({ one: flaky });
  assert.deepEqual(w.fired, []);
  assert.equal(w.state().feed.after, 1);
  assert.deepEqual(w.state().skipped.map((s) => s.seq), [1]);
  w.bootstrap = { repos: [{ repo: R, issues: [issue(7)], builds: [], decisions: [] }] };
  assert.equal(await w.look(), 1, "the bootstrap files the skipped issue");
  assert.deepEqual(w.fired, [[7, "fix"]], "the skipped issue is filed once");
  assert.equal(w.boots, 2);
  assert.equal(w.state().skipped, undefined);
  assert.equal(await w.look(), 0);
  assert.deepEqual(w.fired, [[7, "fix"]], "a later look does not file it twice");
});

test("a skipped unlabelled opening is retried after its repo's bootstrap", async () => {
  const w = world();
  await w.look();
  w.log.push(ev(1, "issues.opened", { number: 6, author_kind: "outside", created_at: new Date().toISOString() }, { author: "ada", labels: [] }));
  let calls = 0;
  const triage = async (_r, n) => {
    calls++;
    if (calls <= 4) return false;
    w.triaged.push(n);
    return true;
  };
  for (let i = 0; i < 3; i++) assert.equal(await w.look({ triage }), 0);
  assert.equal(w.state().feed.after, 1);
  assert.deepEqual(w.state().skipped.map((s) => s.seq), [1]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "the skipped opening is held for its triage retry");
  assert.deepEqual(w.triaged, []);
  assert.equal(await w.look({ triage }), 1, "the bootstrap completes and the held opening's triage task files");
  assert.deepEqual(w.triaged, [6]);
  assert.equal(w.boots, 2);
  assert.equal(w.state().skipped, undefined);
  assert.deepEqual(w.state().repos[R.toLowerCase()].held, []);
  assert.equal(await w.look({ triage }), 0);
  assert.deepEqual(w.triaged, [6], "the triage task is not filed twice");
});

test("a refused filing during a skip's bootstrap does not stop the row's later issues", async () => {
  const w = world();
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 7, label: "agent-fix" }), ev(2, "issues.labeled", { number: 8, label: "agent-fix" }));
  w.ones["7:agent-fix"] = issue(7);
  w.ones["8:agent-fix"] = issue(8);
  const refuse = async (_r, i, kind) => {
    if (i.number === 7) return false;
    w.fired.push([i.number, kind ?? "fix"]);
    return true;
  };
  for (let i = 0; i < 3; i++) await w.look({ fire: refuse });
  assert.deepEqual(w.fired, [[8, "fix"]], "the later event is filed while the first is refused");
  assert.deepEqual(w.state().skipped.map((s) => s.seq), [1]);
  w.bootstrap = { repos: [{ repo: R, issues: [issue(7), issue(8)], builds: [], decisions: [] }] };
  assert.equal(await w.look({ fire: refuse }), 0, "the refused issue throws only after its row's later issue is filed");
  assert.deepEqual(w.fired, [[8, "fix"]], "a fired issue is not filed twice");
  assert.equal(w.state().feed.digest[R], undefined, "the row with a refused filing is read again");
  assert.deepEqual(w.state().skipped.map((s) => s.seq), [1], "the skip stays visible until the row's bootstrap completes");
  assert.equal(await w.look({ fire: refuse }), 0);
  assert.deepEqual(w.fired, [[8, "fix"]], "a repeated bootstrap still does not duplicate the later issue");
});

test("a skipped member's openings are retried without the outside author's cap", async () => {
  const w = world();
  await w.look();
  for (let n = 1; n <= 6; n++) w.log.push(ev(n, "issues.opened", { number: n, author_kind: "owner", member: true, created_at: new Date().toISOString() }, { author: "member", labels: [] }));
  const triage = async () => false;
  for (let i = 0; i < 3; i++) await w.look({ triage });
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => [h.number, h.member]), [[1, true], [2, true], [3, true], [4, true], [5, true], [6, true]]);
  assert.deepEqual(w.triaged, []);
  assert.equal(await w.look(), 6, "every held member opening files, past the outside author's cap");
  assert.deepEqual(w.triaged, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].held, []);
});

test("a feed gap, a resync and a changed repo setting each bootstrap again, and the filed issues are not filed twice", async () => {
  const w = world({ bootstrap: { repos: [{ repo: R, issues: [issue(3)] }] } });
  await w.look();
  assert.deepEqual([w.boots, w.fired.length], [1, 1]);
  await w.look();
  assert.equal(w.boots, 1);
  w.gap = true; w.log.push(ev(1, "issues.opened"));
  await w.look();
  assert.equal(w.boots, 2);
  w.gap = false; w.log.push(ev(2, "github.resync", {}));
  await w.look();
  await w.look();
  assert.equal(w.boots, 3, "a resync marks the repo; the next look bootstraps it");
  w.repos = [repo({ features: true })];
  w.bootstrap = { repos: [{ repo: R, issues: [issue(3)], builds: [issue(4)], decisions: [9] }] };
  await w.look();
  assert.equal(w.boots, 4);
  assert.deepEqual(w.fired, [[3, "fix"], [4, "build"]]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, [9]);
});

test("a failed first bootstrap keeps the first watermark, so what was opened meanwhile is still handled; a removed repo is forgotten", async () => {
  const w = world({ log: [ev(5, "issues.opened")], repos: [repo({ triage: "new" })] });
  const opened = (seq, number) => ev(seq, "issues.opened", { number, author_kind: "outside", created_at: new Date().toISOString() }, { author: "ada", labels: [] });
  assert.equal(await w.look({ bootstrap: async () => { throw new Error("github 502"); } }), 0);
  assert.equal(w.state().feed.after, 5, "the watermark is saved before the bootstrap");
  w.log.push(opened(6, 6));
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.triaged, [6]);
  w.repos = [];
  await w.look();
  assert.deepEqual([w.state().feed.digest, w.state().repos], [{}, {}], "a repo that leaves the list leaves no digest or state behind");
});

test("a reopened issue is read afresh, an unlabelled needs-decision leaves the valid reports, and an issue opened and closed in one read is not triaged", async () => {
  const w = world({ repos: [repo({ features: true, triage: "new+backlog" })], ones: { "7:agent-fix": issue(7), "7:needs-decision": issue(7) } });
  await w.look();
  w.log.push(ev(1, "issues.reopened", { number: 7 }));
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.fired, [[7, "fix"]]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, [7]);
  w.log.push(ev(2, "issues.unlabeled", { number: 7, label: "needs-decision" }));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, []);
  const opened = (seq, number) => ev(seq, "issues.opened", { number, author_kind: "outside", created_at: new Date().toISOString() }, { author: `u${number}`, labels: [] });
  w.log.push(opened(3, 8), ev(4, "issues.closed", { number: 8 }), opened(5, 9), opened(6, 10), ev(7, "issues.closed", { number: 10 }), ev(8, "issues.reopened", { number: 10 }));
  await w.look();
  assert.deepEqual(w.triaged, [9, 10]);
  const gone = world({ log: [] });
  await gone.look();
  gone.repos = [repo(), repo({ repo: "acme/other" })];
  assert.equal(await gone.look(), 0);
  assert.equal(gone.state().feed.digest["acme/other"], undefined, "a repo the read lacks is not marked bootstrapped");
});

test("a trusted collaborator's comment on a needs-decision issue files one decision task; the reporter's, a stranger's, the fleet's and an untrusted member's do not", async () => {
  const w = world({ repos: [repo({ features: true })], ones: { "6:needs-decision": issue(6) }, comments: { 101: { trusted: true } } });
  await w.look();
  const said = (seq, number, id, kind, o = {}) => ({ seq, resource: R, id: `comment:${id}`, kind: "issue_comment.created", author: `a${id}`, data: { number, pr: false, author_kind: kind, ...o } });
  w.log.push(said(1, 6, 100, "owner"), ev(2, "issues.labeled", { number: 6, label: "needs-decision" }), said(3, 6, 101, "owner"), said(4, 6, 102, "outside"), said(5, 6, 103, "agent"), said(6, 6, 104, "owner"), said(7, 7, 105, "owner"), said(8, 6, 106, "owner", { pr: true }));
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.decided, [[6, 101]], "only the trusted comment on the labelled issue decides");
  assert.deepEqual(w.reads.filter((x) => String(x[2]).startsWith("comment:")).map((x) => x[2]), ["comment:101", "comment:104"], "one trust read per member comment on a needs-decision issue, none for the rest");
  w.ones["6:agent-fix"] = issue(6);
  w.ones["6:agent-build"] = issue(6);
  w.log.push(ev(9, "issues.labeled", { number: 6, label: "agent-fix" }), ev(10, "issues.labeled", { number: 6, label: "agent-build" }));
  await w.look();
  assert.deepEqual(w.fired, [[6, "fix"], [6, "build"]], "a build approved after the issue's fix run still files");
  const fixesOnly = world({ ones: { "6:needs-decision": issue(6) }, comments: { 101: { trusted: true } } });
  await fixesOnly.look();
  fixesOnly.log.push(ev(1, "issues.labeled", { number: 6, label: "needs-decision" }), said(2, 6, 101, "owner"));
  assert.equal(await fixesOnly.look(), 1, "fixes on, features off: a behaviour change still waits on a decision, and the answer acts");
  assert.deepEqual(fixesOnly.decided, [[6, 101]]);
  const off = world({ repos: [repo({ fixes: false })], ones: { "6:needs-decision": issue(6) }, comments: { 101: { trusted: true } } });
  await off.look();
  off.log.push(ev(1, "issues.labeled", { number: 6, label: "needs-decision" }), said(2, 6, 101, "owner"));
  assert.equal(await off.look(), 0, "fixes and features off: no decisions are read");
  assert.equal(off.decided, undefined);
});

test("a decision comment whose trust read keeps failing is kept and filed once github-mcp answers again", async () => {
  const w = world({ repos: [repo({ features: true })], ones: { "6:needs-decision": issue(6) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 6, label: "needs-decision" }), { seq: 2, resource: R, id: "comment:201", kind: "issue_comment.created", author: "boss", data: { number: 6, pr: false, author_kind: "owner" } });
  const down = { comment: async () => { throw new Error("github-mcp: 502"); } };
  for (let i = 0; i < 3; i++) await w.look(down);
  assert.deepEqual(w.state().repos[R.toLowerCase()].answers.map((a) => a.comment), [201]);
  w.comments = { 201: { trusted: true } };
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.decided, [[6, 201]]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].answers, []);
});

test("a comment on an issue whose needs-decision label could not be read is still read, and github-mcp decides", async () => {
  const w = world({ repos: [repo({ features: true })], comments: { 301: { trusted: true } } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 8, label: "needs-decision" }), { seq: 2, resource: R, id: "comment:301", kind: "issue_comment.created", author: "boss", data: { number: 8, pr: false, author_kind: "owner" } });
  const down = { one: async () => { throw new Error("github-mcp: 502"); } };
  for (let i = 0; i < 3; i++) await w.look(down);
  assert.deepEqual(w.decided, [[8, 301]]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions ?? [], [], "an unread label is never a trusted decision issue");
});

test("agent-build and needs-decision need fixes or features on; a trusted needs-decision joins the valid reports", async () => {
  const w = world({ repos: [repo({ features: true, triage: "new+backlog" })], ones: { "5:agent-build": issue(5), "6:needs-decision": issue(6) } });
  await w.look();
  w.log.push(ev(1, "issues.labeled", { number: 5, label: "agent-build" }), ev(2, "issues.labeled", { number: 6, label: "needs-decision" }));
  assert.equal(await w.look(), 1);
  assert.deepEqual(w.fired, [[5, "build"]]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, [6]);
  const off = world({ repos: [repo({ fixes: false })], ones: { "5:agent-build": issue(5) } });
  await off.look();
  off.log.push(ev(1, "issues.labeled", { number: 5, label: "agent-build" }));
  assert.equal(await off.look(), 0);
  assert.deepEqual(off.reads, []);
});

test("a labelled issue files one task for the maintainer role, keyed by its source and carrying no issue text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "maintainer-"));
  writeFileSync(join(dir, "token"), "t".repeat(32));
  const sent = [];
  mock.method(globalThis, "fetch", async (u, init) => (sent.push({ u, init }), new Response(JSON.stringify({ id: "task-12" }), { status: 201 })));
  try {
    const env = { MAINTAINER_TOKEN_FILE: join(dir, "token"), AIDENHQ_KERNEL_URL: "http://kernel:3130/" };
    assert.deepEqual(await maintainerWake(env)(R, issue(12)), { id: "task-12" });
    assert.equal(sent[0].u, "http://kernel:3130/v1/tasks");
    assert.equal(sent[0].init.headers.authorization, `Bearer ${"t".repeat(32)}`);
    const body = JSON.parse(sent[0].init.body);
    assert.deepEqual([body.role, body.source], ["maintainer", `maintainer-issue:${R}#12`]);
    assert.match(body.description, new RegExp(`^${R}#12\n`));
    assert.doesNotMatch(JSON.stringify(body), /Issue 12/, "the issue's own title never reaches the task");
    assert.deepEqual([body.deliverable, body.rubric.length], [{ kind: "issue", ref: `${R}#12` }, 3], "the labelled-issue task is graded on its issue");
    // The kernel files the rubric with the grading module, which refuses a criterion over 200 characters: the task was filed and the POST failed.
    parseFiling(body);
    await maintainerWake(env)(R, issue(13), "build");
    parseFiling(JSON.parse(sent[1].init.body));
    assert.equal(JSON.parse(sent[1].init.body).source, `maintainer-build:${R}#13`, "a build is its own task: an issue whose fix run finished as a decision can still be approved");
    sent.pop();
    await maintainerDecisionWake(env)(R, 13, 555);
    assert.equal(JSON.parse(sent[1].init.body).source, `maintainer-decision:${R}#13:555`, "each decision comment is its own task");
    sent.pop();
    assert.deepEqual(await maintainerTriageWake(env)(R, 9), { id: "task-12" });
    assert.equal(JSON.parse(sent[1].init.body).source, `maintainer-triage:${R}#9`);
    assert.equal(JSON.parse(sent[1].init.body).rubric, undefined, "a triage task has its verdict line, not an issue to resolve");
  } finally {
    mock.restoreAll();
  }
});

test("triage runs are capped a day per author by the issues rejected, the rest held until a slot frees or left to the daily run", async () => {
  const w = world();
  await w.look();
  const opened = (seq, number, author, o = {}) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString(), ...o }, { author, labels: [] });
  const closed = (seq, number, state_reason) => ev(seq, "issues.closed", { number, state_reason });
  // Issues nobody has rejected never count: a productive author's sixth issue files.
  w.log.push(...[31, 32, 33, 34, 35, 36].map((n, i) => opened(i + 1, n, "ada")));
  await w.look();
  assert.deepEqual(w.triaged, [31, 32, 33, 34, 35, 36], "pending and valid issues are not counted");
  // Five rejections a day (TRIAGE_CAP_PER_AUTHOR_DAY): closed as not planned, a duplicate or labelled invalid; a close as completed is no rejection.
  w.log.push(...[31, 32].map((n, i) => closed(7 + i, n, "not_planned")), closed(9, 33, "duplicate"), ev(10, "issues.labeled", { number: 34, label: "Invalid" }), closed(11, 35, "completed"));
  w.log.push(opened(12, 1, "ada"));
  await w.look();
  assert.deepEqual(w.triaged.slice(6), [1], "four rejections and a completed close: under the cap");
  w.log.push(closed(13, 36, "not_planned"), opened(14, 2, "Ada"), opened(15, 3, "bob"), opened(16, 4, "bob", { author_kind: "agent", member: true }), { ...opened(17, 5, "eve"), labels: ["agent-fix"] });
  await w.look();
  assert.deepEqual(w.triaged.slice(7), [3, 4], "five rejected: Ada's next issue is held; others are not");
  assert.deepEqual(w.logs.infoLines.filter((l) => /triage limit reached/.test(l.m)).map((l) => l.o.issue), [2]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [2]);
  // A rejection ages out of the day: the slot frees and #2 files on the next look.
  const st = w.state();
  st.repos[R.toLowerCase()].recent.find((x) => x.issue === 31).at -= 2 * 86_400_000;
  w.store.setMeta("maintainer_issues", JSON.stringify(st));
  await w.look();
  assert.deepEqual(w.triaged.slice(9), [2]);
  w.log.push(...[10, 11, 12, 13, 14, 15, 16].map((n) => opened(n + 100, n, "member", { author_kind: "owner", member: true })));
  await w.look();
  assert.deepEqual(w.triaged.slice(10), [10, 11, 12, 13, 14, 15, 16], "a member past the cap is never held");
  w.log.push(...[20, 21, 22, 23, 24].map((n) => opened(n + 100, n, "forger", { author_kind: "agent" })));
  await w.look();
  w.log.push(...[20, 21, 22, 23, 24].map((n) => closed(n + 200, n, "not_planned")), opened(325, 25, "forger", { author_kind: "agent" }));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [25], "a footer makes author_kind agent, not a member: the cap still holds");
  const off = world({ repos: [repo({ triage: "off" })] });
  await off.look();
  off.log.push(opened(1, 1, "ada"));
  await off.look();
  assert.deepEqual(off.triaged, [], "triage off for the repo: no triage task");
});

test("a rejection stops counting when its label comes off or a trusted fix label lands, while another rejection signal still holds", async () => {
  const w = world({ ones: { "5:agent-fix": issue(5), "6:agent-fix": issue(5, false) } });
  await w.look();
  const opened = (seq, number, author) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author, labels: [] });
  w.log.push(...[1, 2, 3, 4, 5].map((n) => opened(n, n, "ada")));
  await w.look();
  // Five rejections: #1-#4 labelled invalid, #5 closed as not planned.
  w.log.push(...[1, 2, 3, 4].map((n) => ev(n + 10, "issues.labeled", { number: n, label: "Invalid" })), ev(15, "issues.closed", { number: 5, state_reason: "not_planned" }));
  w.log.push(opened(16, 6, "ada"));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "five rejections hold the sixth");
  // #1's invalid label is removed (its basis reversed) and #5 is reopened: four rejections, one slot free.
  w.log.push(ev(20, "issues.unlabeled", { number: 1, label: "invalid" }), ev(21, "issues.reopened", { number: 5 }));
  await w.look();
  const recent = w.state().repos[R.toLowerCase()].recent;
  assert.equal(recent.filter((x) => x.issue === 1)[0].reject_labels, undefined, "a reversed rejection stops counting");
  assert.equal(recent.filter((x) => x.issue === 5)[0].closed_reject, undefined, "a reopened issue is no longer closed as not planned");
  assert.deepEqual(w.triaged, [1, 2, 3, 4, 5, 6], "the freed slots release the held sixth and the reopened issue files no new triage");
  // A report with both signals keeps counting when only one is reversed.
  w.log.push(ev(30, "issues.labeled", { number: 2, label: "duplicate" }), ev(31, "issues.closed", { number: 2, state_reason: "duplicate" }));
  await w.look();
  w.log.push(ev(32, "issues.unlabeled", { number: 2, label: "duplicate" }));
  await w.look();
  const two = w.state().repos[R.toLowerCase()].recent.find((x) => x.issue === 2);
  assert.deepEqual(two.reject_labels, ["invalid"], "the duplicate label came off, the invalid one still stands");
  assert.equal(two.closed_reject, true, "the duplicate close still stands, so it still counts as a rejection");
});

test("spam that never gets a verdict still stops at the admission ceiling; accepted reports settle and do not", async () => {
  const w = world();
  await w.look();
  const opened = (seq, number, author) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author, labels: [] });
  // Twenty pending issues (spam takes no GitHub action, so nothing is ever rejected): each files, up to the ceiling.
  w.log.push(...Array.from({ length: 20 }, (_, i) => opened(i + 1, i + 1, "spam")));
  await w.look();
  assert.equal(w.triaged.length, 20, "a burst under the admission ceiling still files");
  w.log.push(opened(21, 21, "spam"));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [21], "the ceiling holds the twenty-first unanswered issue");
  assert.equal(w.logs.infoLines.filter((l) => /admission ceiling/.test(l.m)).length, 1);
  // A productive author's reports settle on their fix label, so the ceiling never counts them.
  const p = world({ ones: { "1:agent-fix": issue(1), "2:agent-fix": issue(2), "3:agent-fix": issue(3) } });
  await p.look();
  p.log.push(...Array.from({ length: 18 }, (_, i) => opened(i + 1, i + 1, "prolific")));
  await p.look();
  p.log.push(ev(40, "issues.labeled", { number: 1, label: "agent-fix" }), ev(41, "issues.labeled", { number: 2, label: "agent-fix" }), ev(42, "issues.labeled", { number: 3, label: "agent-fix" }));
  await p.look();
  assert.ok(p.state().repos[R.toLowerCase()].recent.filter((x) => x.issue === 1)[0].answered, "a trusted fix label settles the run");
  p.log.push(opened(50, 40, "prolific"), opened(51, 41, "prolific"));
  await p.look();
  assert.ok(p.triaged.includes(40) && p.triaged.includes(41), "15 unanswered plus 2 more stays under the ceiling of 20");
});

test("a completed close does not clear a standing rejection label, and the run's state does not depend on event order", async () => {
  const w = world();
  await w.look();
  const opened = (seq, number) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author: "ada", labels: [] });
  w.log.push(...[1, 2, 3, 4, 5].map((n) => opened(n, n)));
  await w.look();
  // Five rejections: labelled invalid, then closed as completed (GitHub's default) — the label still stands.
  w.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 10, "issues.labeled", { number: n, label: "invalid" })));
  w.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 20, "issues.closed", { number: n, state_reason: "completed" })));
  w.log.push(opened(40, 6));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "a completed close leaves the standing rejection labels counting");
  // The same actions in the other order (closed as completed first, then labelled invalid) reach the same result.
  const t = world();
  await t.look();
  t.log.push(...[1, 2, 3, 4, 5].map((n) => opened(n, n)));
  await t.look();
  t.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 10, "issues.closed", { number: n, state_reason: "completed" })));
  t.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 20, "issues.labeled", { number: n, label: "invalid" })));
  t.log.push(opened(40, 6));
  await t.look();
  assert.deepEqual(t.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "label after a completed close still holds the cap");
});

test("a run the previous build rejected stays rejected after the deploy, and counts as neither a new rejection nor an unanswered burst", async () => {
  const w = world();
  await w.look();
  // The state an older build saved: five runs with the single `rejected` flag, none answered.
  const st = w.state();
  const at = Date.now() - 3600_000;
  st.repos[R.toLowerCase()] = { recent: [1, 2, 3, 4, 5].map((issue) => ({ at, author: "ada", issue, rejected: true })) };
  w.store.setMeta("maintainer_issues", JSON.stringify(st));
  w.log.push(ev(50, "issues.opened", { number: 6, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author: "ada", labels: [] }));
  await w.look();
  const migrated = w.state().repos[R.toLowerCase()].recent;
  assert.deepEqual(migrated.map((x) => x.closed_reject), [true, true, true, true, true], "the legacy flag migrates to the close's signal");
  assert.deepEqual(migrated.map((x) => x.rejected), [undefined, undefined, undefined, undefined, undefined], "the old flag is gone");
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "five pre-deploy rejections still hold the sixth");
});

test("an author who self-closes issues as completed still hits the admission ceiling", async () => {
  const w = world();
  await w.look();
  const opened = (seq, number) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author: "spam", labels: [] });
  w.log.push(...Array.from({ length: 20 }, (_, i) => opened(i + 1, i + 1)));
  await w.look();
  assert.equal(w.triaged.length, 20);
  // The spammer closes each itself: GitHub records `completed`, which must not settle the run.
  w.log.push(...Array.from({ length: 20 }, (_, i) => ev(i + 21, "issues.closed", { number: i + 1, state_reason: "completed" })));
  await w.look();
  w.log.push(opened(50, 21));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [21], "a self-close as completed does not lift the ceiling");
  assert.ok(w.state().repos[R.toLowerCase()].recent.every((x) => !x.answered), "no run settled on a completed close");
  // The `fixed` verdict label is a validity signal and does settle it; the hold then frees.
  w.log.push(ev(51, "issues.labeled", { number: 1, label: "fixed" }));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].recent.find((x) => x.issue === 1).answered, true, "the fixed label settles a run");
});

test("one author's flood never evicts another author's held issue", async () => {
  const w = world();
  await w.look();
  const opened = (seq, number, author) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author, labels: [] });
  // A legitimate reporter's issue is held first (its author is over the rejection cap).
  w.log.push(...[1, 2, 3, 4, 5].map((n) => opened(n, n, "legit")));
  await w.look();
  w.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 10, "issues.closed", { number: n, state_reason: "not_planned" })), opened(20, 100, "legit"));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [100], "the legitimate reporter's issue is held");
  // A spammer floods well past the old KEEP: it must not drop the legitimate hold.
  w.log.push(...Array.from({ length: 600 }, (_, i) => opened(1000 + i, 1000 + i, "spam")));
  await w.look();
  const held = w.state().repos[R.toLowerCase()].held;
  assert.ok(held.some((h) => h.number === 100), "the other author's hold survives the flood");
  assert.ok(held.filter((h) => h.author === "spam").length <= 20 + 50, "the spammer's own holds are bounded, past the ceiling plus the per-author cap");
  assert.equal(w.logs.infoLines.filter((l) => /per-author bound/.test(l.m)).length > 0, true, "an eviction is logged");
});

test("a filed fix issue emits issue.triaged at its label time, on the filed task", async () => {
  const facts = [];
  const labelled = { ...issue(7), labeled_at: "2026-01-02T03:04:05Z", created_at: "2026-01-01T00:00:00Z", labels: ["fix"] };
  const w = world({ bootstrap: { repos: [{ repo: R, issues: [labelled, issue(8, false)] }] } });
  await w.look({ fire: async () => ({ id: "task-7" }), emit: (f) => facts.push(f) });
  w.repos = [repo({ trusted: ["admin"] })];
  await w.look({ fire: async () => ({ id: "task-7" }), emit: (f) => facts.push(f) });
  assert.deepEqual(facts, [{ type: "issue.triaged", subject: `issue:${R}#7`, version: "1", at: "2026-01-02T03:04:05Z", task: "task-7",
    data: { issue_url: `https://github.com/${R}/issues/7`, issue_created_at: "2026-01-01T00:00:00Z", labels: ["fix"], trusted: true } }]);
});

test("one repo's incomplete bootstrap files what it read and is read again, and holds up no other repo's events", async () => {
  const w = world({ repos: [repo(), repo({ repo: "acme/other" })], ones: { "9:agent-fix": { ...issue(9) } } });
  w.bootstrap = { repos: [{ repo: R, issues: [issue(1)], incomplete: "1 issue(s) whose label events couldn't be read" }, { repo: "acme/other", issues: [issue(2)] }] };
  await w.look();
  assert.deepEqual(w.fired.map((f) => f[0]).sort(), [1, 2]);
  assert.equal(w.state().feed.digest[R], undefined, "not committed: read again");
  assert.ok(w.state().feed.digest["acme/other"]);
  w.log.push({ ...ev(1, "issues.labeled", { number: 9, label: "agent-fix" }), resource: "acme/other" }, ev(2, "github.resync", {}, { resource: "acme/other" }));
  w.bootstrap = { repos: [{ repo: R, issues: [issue(1)] }, { repo: "acme/other", issues: [issue(2)] }] };
  w.ones["9:agent-fix"] = issue(9);
  assert.equal(await w.look(), 1, "the other repo's label is handled while the first repo is still pending");
  assert.ok(w.state().feed.digest[R], "the next look's bootstrap finished it");
  assert.equal(w.state().feed.after, 2);
});

test("new-issue triage follows the repo's triage setting alone, and with `new` a held issue waits for a slot instead of expiring", async () => {
  const w = world({ repos: [repo({ fixes: false, triage: "new" })] });
  await w.look();
  const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
  // Five rejected a day per outside author (TRIAGE_CAP_PER_AUTHOR_DAY): the sixth is held.
  for (let n = 1; n <= 5; n++) w.log.push(ev(n, "issues.opened", { number: n, author_kind: "outside", created_at: new Date().toISOString() }, { author: "ada", labels: [] }));
  await w.look();
  for (let n = 1; n <= 5; n++) w.log.push(ev(n + 10, "issues.closed", { number: n, state_reason: "not_planned" }));
  w.log.push(ev(20, "issues.opened", { number: 6, author_kind: "outside", created_at: old }, { author: "ada", labels: [] }));
  await w.look();
  assert.deepEqual(w.triaged, [1, 2, 3, 4, 5]);
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [6], "held past a day, since `new` has no daily pass to take it");
  w.repos = [repo({ fixes: false, triage: "new+backlog" })];
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held, [], "with the backlog on, the daily run has an issue held over a day");
});

test("a long silence bootstraps again, an old mixed-case state is kept, fixes and features off clear the valid reports, and an author's held issues are released oldest first", async () => {
  const w = world({ repos: [repo({ features: true })], bootstrap: { repos: [{ repo: R, issues: [], builds: [], decisions: [4] }] } });
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, [4]);
  const at = w.state();
  at.feed.at = Date.now() - 2 * 3600_000;
  w.store.setMeta("maintainer_issues", JSON.stringify({ ...at, repos: { [R]: at.repos[R.toLowerCase()] } }));
  await w.look();
  assert.equal(w.boots, 2, "silent for hours: read afresh");
  assert.deepEqual(Object.keys(w.state().repos), [R.toLowerCase()], "the mixed-case key is normalised, not dropped");
  w.repos = [repo({ fixes: false })];
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].decisions, [], "fixes and features off: no decision exemptions");
  const t = world();
  await t.look();
  const o = (seq, n) => ev(seq, "issues.opened", { number: n, author_kind: "outside", created_at: new Date().toISOString() }, { author: "ada", labels: [] });
  t.log.push(...[1, 2, 3, 4, 5].map((n) => o(n, n)));
  await t.look();
  t.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 10, "issues.closed", { number: n, state_reason: "not_planned" })), o(16, 6), o(17, 7));
  await t.look();
  assert.deepEqual(t.state().repos[R.toLowerCase()].held.map((h) => h.number), [6, 7]);
  const st = t.state();
  st.repos[R.toLowerCase()].recent.find((x) => x.issue === 1).at -= 2 * 86_400_000;
  t.store.setMeta("maintainer_issues", JSON.stringify(st));
  await t.look();
  assert.deepEqual(t.triaged, [1, 2, 3, 4, 5, 6, 7], "a freed slot releases the held queue oldest first, until the author is back at the cap");
});

test("a repo's triage_cap_per_author_day sets how many rejections a day hold an outside author's next issue", async () => {
  const w = world({ repos: [repo({ triage_cap_per_author_day: 6 })] });
  await w.look();
  const opened = (seq, number) => ev(seq, "issues.opened", { number, author_kind: "outside", member: false, created_at: new Date().toISOString() }, { author: "ada", labels: [] });
  w.log.push(...[1, 2, 3, 4, 5].map((n) => opened(n, n)));
  await w.look();
  w.log.push(...[1, 2, 3, 4, 5].map((n) => ev(n + 10, "issues.closed", { number: n, state_reason: "not_planned" })), opened(20, 6));
  await w.look();
  assert.deepEqual(w.triaged, [1, 2, 3, 4, 5, 6], "five rejections are under a cap of six");
  w.log.push(ev(21, "issues.closed", { number: 6, state_reason: "not_planned" }), opened(22, 7));
  await w.look();
  assert.deepEqual(w.state().repos[R.toLowerCase()].held.map((h) => h.number), [7], "the sixth rejection holds the next");
  assert.throws(() => repo({ triage_cap_per_author_day: 0 }), /triage_cap_per_author_day/);
});
