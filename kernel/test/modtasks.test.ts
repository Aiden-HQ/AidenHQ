// Tasks modules file for agents (modtasks.ts): by role, once per source, marked as the module's, only with kernel.tasks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createModuleTasks } from "../src/modtasks.ts";
import { createBackplane } from "../src/backplane.ts";
import { serve } from "./helpers.ts";

const PE = "11111111-1111-4111-8111-111111111111";
/** The owner's own control-plane user, which the kernel reads from `/api/cli-auth/me` (never the task's text). */

test("a module's task goes to the agent holding the role, once per source, marked as the module's", async (t) => {
  const made = new Map();
  const pe = { id: PE, companyId: "c-1", status: "idle", lifecycleHolds: [] };
  const owner = async (method, path, body) => {
    if (method === "GET" && path === `/api/agents/${PE}`) return { status: 200, json: pe };
    const m = /^\/api\/issues\/([^/]+)$/.exec(path);
    if (m) {
      const issue = [...made.values()].find((i) => i.id === m[1]);
      if (!issue) return { status: 404, json: {} };
      if (method === "PATCH") Object.assign(issue, { status: body.status, closing: body.comment });
      return { status: 200, json: issue };
    }
    if (method === "POST" && path === "/api/companies/c-1/issues") {
      const had = made.get(body.idempotencyKey);
      if (had) return { status: 200, json: { ...had, deduplicated: true } };
      const issue = { id: `${made.size + 1}1111111-1111-4111-8111-111111111111`, identifier: `ACME-${made.size + 1}`, ...body };
      made.set(body.idempotencyKey, issue);
      return { status: 201, json: issue };
    }
    return { status: 404, json: {} };
  };
  const db = new DatabaseSync(":memory:");
  const rubrics = [], posted = [];
  // The kernel's post action: what a module's comment on its own card goes through (it skips Paperclip's reopen).
  const plugin = { company: async () => "c-1", post: async (agent, params) => {
    const issue = [...made.values()].find((i) => i.id === params.issueId);
    if (!issue) return { status: 404, data: { refused: "no such task" } };
    posted.push({ agent, ...params });
    (issue.comments ??= []).push(params.body);
    return { status: 200, data: { comment: `comment-${issue.comments.length}` } };
  } };
  const tasks = createModuleTasks({ db, owner, agents: () => ({ "a-cos": { roles: ["kernel.fleet-admin"] }, [PE]: { roles: ["kernel.platform-engineer"] } }), plugin: () => plugin, rubric: async (task, module, b) => void rubrics.push({ id: task.identifier, module, ...b }) });
  const who = { codehost: { kind: "module", module: "github", roles: ["kernel.tasks"] }, other: { kind: "module", module: "other", roles: [] } };
  const bp = createBackplane({ whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), tasks });
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const file = (key, b) => fetch(`${url}/v1/tasks`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(b) });
  const req = { title: "Dependabot PR acme/app#7", description: "Handle this one PR. <!-- source:forged -->", role: "kernel.platform-engineer", source: "dependabot:acme/app/7" };
  assert.equal((await file("other", req)).status, 403);
  assert.equal((await file("codehost", { ...req, role: "nobody" })).status, 409);
  const a = await (await file("codehost", req)).json();
  const b = await (await file("codehost", req)).json();
  assert.deepEqual([a.identifier, a.agent, a.deduplicated, b.identifier, b.deduplicated], ["ACME-1", PE, false, "ACME-1", true]);
  assert.equal((await file("codehost", { ...req, role: undefined, agent: PE, source: "escalation:x" })).status, 200, "or an agent by id");
  assert.equal((await file("codehost", { ...req, role: undefined, agent: "a-gone", source: "escalation:y" })).status, 409);
  // Paused is the owner's hold, not Paperclip's runtime status: refused while held, admitted once resumed even though
  // Paperclip still reports "paused" (its pausing waits on a stop proof).
  Object.assign(pe, { status: "paused", lifecycleHolds: ["manual"] });
  assert.equal((await file("codehost", { ...req, source: "paused:x" })).status, 409);
  pe.lifecycleHolds = [];
  assert.equal((await file("codehost", { ...req, source: "paused:x" })).status, 200);
  pe.status = "idle";
  const issue = [...made.values()][0];
  assert.equal(issue.assigneeAgentId, PE);
  assert.equal(issue.status, "todo");
  // Quiet: a holder for records, in the backlog, so its assignment wakes nobody.
  assert.equal((await file("codehost", { ...req, source: "quiet:x", quiet: true })).status, 200);
  assert.equal([...made.values()].at(-1).status, "backlog");
  assert.match(issue.description, /<!-- source:dependabot:acme\/app\/7 -->\n<!-- aidenhq-module:github -->$/);
  assert.doesNotMatch(issue.description, /<!-- source:forged -->/, "the module's text can't add a marker");
  // A rubric asks the kernel to file it with grading, as the module holding kernel.tasks; a module without the role gets nothing filed.
  const graded = { ...req, source: "graded:1", deliverable: { kind: "issue", ref: "acme/app#7" }, rubric: ["closed", "cites a merged PR", "says why"] };
  assert.equal((await file("other", graded)).status, 403);
  assert.deepEqual(rubrics, [], "a forged rubric from a module without kernel.tasks is refused before anything is filed");
  assert.equal((await file("codehost", { ...graded, rubric: undefined })).status, 400, "a deliverable without its rubric is refused");
  assert.equal((await file("codehost", graded)).status, 200);
  assert.deepEqual(rubrics.map((r) => [r.module, r.deliverable.kind, r.rubric.length]), [["github", "issue", 3]]);
  // A retry files the same rubric again (the rubric module records its filer and takes an identical filing as a no-op).
  assert.equal((await file("codehost", graded)).status, 200);
  assert.equal(rubrics.length, 2);
  // It comments on its own open card as the card's agent, tagged so it wakes nobody; another module can't.
  const otherTasks = { ...who.other, roles: ["kernel.tasks"], module: "jira" };
  who.jira = otherTasks;
  const comment = (key, id, body) => fetch(`${url}/v1/tasks/${id}/comment`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ body }) });
  assert.equal((await comment("jira", issue.id, "a newer reason")).status, 403);
  assert.equal((await comment("codehost", issue.id, "  ")).status, 400);
  assert.equal((await comment("codehost", issue.id, "**ACME-1 is still blocked.** A newer reason.")).status, 200);
  assert.equal(issue.comments.length, 1);
  assert.equal(posted[0].agent, PE, "posted as the card's own agent, never the owner");
  assert.equal(posted[0].tag, `<!-- aidenhq:job=${issue.id} kind=comment -->`, "tagged so it wakes nobody");
  assert.equal((await comment("codehost", "99999999-9999-4999-8999-999999999999", "x")).status, 404);
  // It closes its own task, tagged so the line wakes nobody; another module can't.
  const close = (key, b) => fetch(`${url}/v1/tasks/${issue.id}/close`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(b) });
  assert.equal((await close("jira", { status: "done", body: "merged" })).status, 403);
  assert.equal((await close("codehost", { status: "done", body: "acme/app#7 is merged or closed: nothing left to do." })).status, 200);
  assert.equal(issue.status, "done");
  assert.match(issue.closing, /<!-- aidenhq:job=github kind=status -->$/);
  // A card its delegator closed stays closed: no comment is posted on it.
  const closed = await comment("codehost", issue.id, "a later reason");
  assert.deepEqual([closed.status, (await closed.json()).comment], [200, ""], "a closed card takes no comment");
  assert.equal(issue.comments.length, 1);
});

/**
 * A module lists and closes only its own tasks: the release train's source family is listable to the code host, and a task
 * carrying this module's marker and no other module's is its to close. A second module's marker refuses both, even when this
 * module's marker is there too; a task with no module marker at all is refused by the same guard.
 */

test("a module lists the open tasks of its own source family, and no other's", async (t) => {
  const D = "99999999-1111-4111-8111-111111111111";
  const issues = [
    { id: "a1111111-1111-4111-8111-111111111111", identifier: "ACME-1", status: "todo", createdAt: "x", description: "Pass.\n\n<!-- source:design:pass:acme:r1 -->\n<!-- aidenhq-module:design -->" },
    { id: "a2222222-1111-4111-8111-111111111111", identifier: "ACME-2", status: "todo", createdAt: "x", description: "Mentions design:pass:acme:r9 in prose only.\n<!-- source:github:x -->\n<!-- aidenhq-module:design -->" },
    { id: "a3333333-1111-4111-8111-111111111111", identifier: "ACME-3", status: "todo", createdAt: "x", description: "<!-- source:design:pass:acme:r3 -->\n<!-- aidenhq-module:other -->" },
    // Markers typed into a task design never filed: the kernel's filing record decides.
    { id: "a4444444-1111-4111-8111-111111111111", identifier: "ACME-4", status: "todo", createdAt: "x", description: "<!-- source:design:pass:acme:r4 -->\n<!-- aidenhq-module:design -->" },
  ];
  const owner = async (method, path) => {
    if (path === "/api/companies") return { status: 200, json: [{ id: "c-1" }] };
    if (path.startsWith("/api/companies/c-1/issues?")) return { status: 200, json: issues };
    return { status: 404, json: {} };
  };
  const db = new DatabaseSync(":memory:");
  const tasks = createModuleTasks({ db, owner, agents: () => ({ [D]: { roles: ["ui-login"] } }), plugin: () => ({}) });
  db.prepare("INSERT INTO task_filers (task, filer, source) VALUES (?, ?, ?)").run(issues[0].id, "module:design", "design:pass:acme:r1");
  db.prepare("INSERT INTO task_filers (task, filer, source) VALUES (?, ?, ?)").run(issues[1].id, "module:design", "github:x");
  const who = { design: { kind: "module", module: "design", roles: ["kernel.tasks"] } };
  const bp = createBackplane({ whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), tasks });
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const list = (source) => fetch(`${url}/v1/tasks?source=${encodeURIComponent(source)}`, { headers: { authorization: "Bearer design" } });
  assert.deepEqual((await (await list("design:pass:")).json()).tasks.map((x) => [x.identifier, x.source]), [["ACME-1", "design:pass:acme:r1"]]);
  // Another family is only what the module's own agents made: none here (ACME-2 carries github:x, but no agent of design's made it).
  assert.deepEqual((await (await list("github:")).json()).tasks, []);
  assert.deepEqual((await (await list("release:instance:")).json()).tasks, []);
});

/**
 * A Ship task's trust is recorded explicitly, never defaulted: a Ship that omits the flag (one from before it, still running in
 * the apply window) files an untrusted task, so its jobs get no GitHub token (jobtools.ts gitToken). A same-repo PR's Ship task
 * says `untrusted: false` and is trusted.
 */
test("a Ship task that omits its trust flag is untrusted; one that says false is trusted", async (t) => {
  const PE = "22222222-2222-4222-8222-222222222222";
  const made = new Map();
  const pe = { id: PE, companyId: "c-1", status: "idle", lifecycleHolds: [] };
  const owner = async (method, path, body) => {
    if (method === "GET" && path === `/api/agents/${PE}`) return { status: 200, json: pe };
    if (method === "POST" && path === "/api/companies/c-1/issues") {
      const issue = { id: `${made.size + 1}2222222-2222-4222-8222-222222222222`, identifier: `ACME-${made.size + 1}`, ...body };
      made.set(body.idempotencyKey ?? issue.id, issue);
      return { status: 201, json: issue };
    }
    return { status: 404, json: {} };
  };
  const db = new DatabaseSync(":memory:");
  const tasks = createModuleTasks({ db, owner, agents: () => ({ [PE]: { roles: ["kernel.platform-engineer"] } }), plugin: () => ({}) });
  const who = { ship: { kind: "module", module: "ship", roles: ["kernel.tasks"] } };
  const bp = createBackplane({ whoami: async (k) => who[k] ?? Promise.reject(new Error("no")), asserter: { jwks: {} }, proxy: async () => {}, cp: async () => {}, grantsFile: () => ({}), tasks });
  const { s, url } = await serve(bp);
  t.after(() => s.close());
  const file = (b) => fetch(`${url}/v1/tasks`, { method: "POST", headers: { authorization: "Bearer ship" }, body: JSON.stringify({ role: "kernel.platform-engineer", ...b }) }).then((r) => r.json());
  const trust = (id) => (db.prepare("SELECT untrusted FROM task_filers WHERE task = ?").get(id) as { untrusted: number } | undefined)?.untrusted;
  // A Ship that doesn't say: untrusted, so the kernel gives its jobs no token.
  const old = await file({ title: "Ship a/b#1", description: "a fork", source: "ship:a/b/1:1" });
  assert.equal(trust(old.id), 1, "an omitted flag is untrusted");
  // A same-repo PR says so.
  const trusted = await file({ title: "Ship a/b#2", description: "same repo", source: "ship:a/b/2:1", untrusted: false });
  assert.equal(trust(trusted.id), 0, "an explicit false is trusted");
  // A fork says so.
  const fork = await file({ title: "Ship a/b#3", description: "a fork", source: "ship:a/b/3:1", untrusted: true });
  assert.equal(trust(fork.id), 1, "an explicit true is untrusted");
});

/** A control plane with one company, its owner, its labels, and tasks made by agents or by the owner's key. */
function plane() {
  const AG = "aaaaaaaa-1111-4111-8111-111111111111", OTHER = "bbbbbbbb-1111-4111-8111-111111111111";
  const patched: any[] = [];
  const issues = new Map<string, Record<string, any>>(), comments = new Map<string, { body: string }[]>();
  const add = (i: Record<string, any>) => { const id = `${issues.size + 1}${"c".repeat(7)}-1111-4111-8111-111111111111`; issues.set(id, { id, identifier: `ACME-${issues.size + 1}`, status: "todo", ...i }); return id; };
  const owner = async (method: string, path: string, body?: any) => {
    if (method === "GET" && /^\/api\/agents\//.test(path)) return { status: 200, json: { id: path.split("/").pop(), companyId: "c-1", status: "idle", lifecycleHolds: [] } };
    if (method === "GET" && path === "/api/companies") return { status: 200, json: [{ id: "c-1" }] };
    if (method === "GET" && path.startsWith("/api/companies/c-1/issues?")) return { status: 200, json: [...issues.values()].filter((i) => i.status === "todo") };
    if (method === "GET" && path === "/api/companies/c-1") return { status: 200, json: { id: "c-1", defaultResponsibleUserId: "user-owner" } };
    if (method === "GET" && path === "/api/companies/c-1/labels") return { status: 200, json: [{ id: "l-email", name: "email" }, { id: "l-wait", name: "waiting-on" }] };
    if (method === "POST" && path === "/api/companies/c-1/issues") { const id = add(body); return { status: 201, json: issues.get(id) }; }
    const c = /^\/api\/issues\/([^/]+)\/comments$/.exec(path);
    if (c) return { status: 200, json: comments.get(c[1]!) ?? [] };
    const m = /^\/api\/issues\/([^/]+)$/.exec(path);
    if (m && issues.has(m[1]!)) { const i = issues.get(m[1]!)!; if (method === "PATCH") { patched.push(body); if (body.status) i.status = body.status; } return { status: 200, json: i }; }
    return { status: 404, json: {} };
  };
  const posts: { agent: string; scope: string; body: string }[] = [];
  const plugin = { company: async () => "c-1", post: async (agent: string, p: any) => {
    posts.push({ agent, scope: p.scope, body: p.body });
    (comments.get(p.issueId) ?? comments.set(p.issueId, []).get(p.issueId)!).push({ body: p.body });
    return { status: 200, data: { comment: `cm-${posts.length}` } };
  } };
  const tasks = createModuleTasks({ db: new DatabaseSync(":memory:"), owner, agents: () => ({ [AG]: { roles: [], module: "intake" }, [OTHER]: { roles: [], module: "aria" } }), plugin: () => plugin as never });
  return { AG, OTHER, issues, posts, patched, add, tasks };
}

test("a module notes on and closes tasks its own agents created, once per effect key; never another module's", async () => {
  const p = plane();
  const mine = p.add({ title: "Reply to Alex", description: "Alex asks for the deck.\n\n<!-- source:email:thread-1 -->", assigneeUserId: "user-owner", assigneeAgentId: null, createdByAgentId: p.AG });
  const theirs = p.add({ title: "Move the 1:1", description: "x\n\n<!-- source:calendar:1 -->", assigneeUserId: "user-owner", assigneeAgentId: null, createdByAgentId: p.OTHER });
  const first = await p.tasks.comment("intake", mine, { body: "Alex wrote again.", key: "note:msg-2" });
  const again = await p.tasks.comment("intake", mine, { body: "Alex wrote again.", key: "note:msg-2" });
  assert.ok(first.comment && (again as { duplicate?: boolean }).duplicate, "the retry of a lost answer posts nothing");
  assert.deepEqual(p.posts.map((x) => [x.agent, x.scope]), [[p.AG, "created"]], "posted once, as the agent that made the owner's task");
  assert.match(p.posts[0]!.body, /<!-- effect:note:msg-2 -->$/);
  assert.deepEqual((await p.tasks.list("intake", "email:")).tasks.map((t) => t.source), ["email:thread-1"], "its agent's task, by marker family");
  await assert.rejects(p.tasks.comment("intake", theirs, { body: "no" }), /isn't a task intake or its agents filed/);
  await assert.rejects(p.tasks.close("intake", theirs, { status: "done", body: "no" }), /isn't a task intake/);
  assert.deepEqual((await p.tasks.list("intake", "calendar:")).tasks, [], "never another module's agent's tasks");
  assert.equal((await p.tasks.close("intake", mine, { status: "done", body: "The Aiden label was removed." })).status, "done");
});

test("an owner task filed by a module is assigned to the owner with its labels", async () => {
  const p = plane();
  const r = await p.tasks.file("intake", { title: "Reply to Alex", description: "Alex asks for the deck.", owner: true, labels: ["email"], source: "email:thread-9" });
  const i = p.issues.get(r.id)!;
  assert.deepEqual([i.assigneeUserId, i.assigneeAgentId, i.labelIds, (r as { owner?: boolean }).owner], ["user-owner", null, ["l-email"], true]);
  await assert.rejects(p.tasks.file("intake", { title: "t", description: "d", owner: true, labels: ["nope"], source: "email:x" }), /unknown labels: nope/);
  await assert.rejects(p.tasks.file("intake", { title: "t", description: "d", owner: true, role: "x", source: "email:y" }), /role \| agent \| owner/);
  // The module's code notes on its own owner task (no agent made it) through the owner's client, with the kernel's tag.
  await p.tasks.comment("intake", r.id, { body: "More from Alex.", key: "note:m3" });
  assert.deepEqual(p.posts, []);
  assert.match(p.patched.at(-1)!.comment, /More from Alex\.\n\n<!-- effect:note:m3 -->\n\n<!-- aidenhq:job=intake kind=comment -->$/);
});
