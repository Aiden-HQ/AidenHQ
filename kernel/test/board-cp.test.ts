// The board reaches the control plane only through the kernel (cp.ts createBoardCp): its key on the kernel, its own lists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { kernel } from "./helpers.ts";

test("the board reads and writes as the owner through the kernel, only on its lists, with the admin logged", async (t) => {
  const k = await kernel(t);
  const at = (method, path, { token = "the-boards-key", body, headers = {} } = {}) =>
    fetch(`${k.url}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body } : {}) });

  // A comment an admin other than the owner wrote: posted with the owner key only the kernel holds, the admin logged.
  const c = await at("POST", "/v1/cp/owner/api/issues/issue-1/comments", { body: JSON.stringify({ body: "hi" }), headers: { "x-aidenhq-account": "acct_2" } });
  assert.equal(c.status, 200);
  const sent = k.control.at(-1);
  assert.deepEqual([sent.method, sent.url, sent.auth, JSON.parse(sent.body).body], ["POST", "/api/issues/issue-1/comments", "board-key", "hi"]);
  assert.ok(k.log.some((l) => l.msg === "cp owner" && l.account === "acct_2" && l.path === "/api/issues/issue-1/comments"));

  // A read passes its query; an upload passes its own content type.
  assert.equal((await at("GET", "/v1/cp/read/api/companies/co-1/issues?status=todo")).status, 200);
  assert.equal(k.control.at(-1).url, "/api/companies/co-1/issues?status=todo");
  const form = new FormData();
  form.append("file", new Blob(["x"], { type: "text/plain" }), "a.txt");
  assert.equal((await fetch(`${k.url}/v1/cp/owner/api/companies/co-1/issues/issue-1/attachments`, { method: "POST", headers: { authorization: "Bearer the-boards-key" }, body: form })).status, 200);
  assert.match(k.control.at(-1).body, /filename="a.txt"/);

  const before = k.control.length;
  // Off its lists, or the wrong method for the lane: refused before the control plane hears of it.
  assert.equal((await at("POST", "/v1/cp/owner/api/agents/a-1/keys", { body: "{}" })).status, 403);
  assert.equal((await at("PATCH", "/v1/cp/owner/api/agents/a-1", { body: "{}" })).status, 403);
  assert.equal((await at("GET", "/v1/cp/owner/api/issues/issue-1")).status, 403);
  assert.equal((await at("GET", "/v1/cp/read/api/companies/co-1/secrets")).status, 403);
  // No key, or another's: refused.
  assert.equal((await at("POST", "/v1/cp/owner/api/issues/issue-1/comments", { token: "", body: "{}" })).status, 401);
  assert.equal((await at("POST", "/v1/cp/owner/api/issues/issue-1/comments", { token: "the-runners-key", body: "{}" })).status, 401);
  assert.equal(k.control.length, before);
  // (A read with another bearer is a module's read: the module routes refuse it.)
  assert.equal((await at("GET", "/v1/cp/read/api/issues/issue-1", { token: "the-runners-key" })).status, 401);
});

test("a task the owner files on the board is recorded as the owner's (admission's platform authority); a comment is not", async () => {
  const { createBoardCp } = await import("../src/cp.ts");
  const { Readable } = await import("node:stream");
  const filed: string[] = [];
  const fetch = async (url: string | URL, init: RequestInit) => new Response(JSON.stringify(String(url).endsWith("/issues") ? { id: "t-new" } : { id: "c-1" }), { status: 200, headers: { "content-type": "application/json" } });
  const cp = createBoardCp({ controlUrl: "http://cp", key: () => "k", fetch: fetch as never, ownerFiled: (id) => void filed.push(id) });
  const call = (path: string, body: object) => cp(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", headers: { "content-type": "application/json" } }) as never, { writeHead: () => ({ end: () => {} }), end: () => {} } as never, "owner", path, "");
  await call("/api/companies/co-1/issues", { title: "Do it", assigneeAgentId: "a-1", status: "todo" });
  await call("/api/issues/t-new/comments", { body: "hi" });
  assert.deepEqual(filed, ["t-new"]);
  // The board's routines are recurring tasks' alone: any other title is refused before the control plane hears of it.
  await assert.rejects(call("/api/companies/co-1/routines", { title: "Prepare daily brief" }), /Repeats: /);
  await call("/api/companies/co-1/routines", { title: "Repeats: ACME-1" });
});

test("the board's batch read: sub-tasks down the asked levels and the newest comments of each, a few reads at a time, the board's lists only", async () => {
  const { createBoardCp } = await import("../src/cp.ts");
  const { Readable } = await import("node:stream");
  // t0 holds t1..t12; t1 holds t13. Each task has a deleted comment and two live ones.
  const parent = (id: string) => (id === "t0" ? undefined : id === "t13" ? "t1" : "t0");
  const tasks = Array.from({ length: 14 }, (_, n) => ({ id: `t${n}`, parentId: parent(`t${n}`) }));
  let flying = 0, peak = 0;
  const seen: string[] = [];
  const fetch = async (url: string | URL) => {
    const u = new URL(String(url));
    seen.push(u.pathname + u.search);
    peak = Math.max(peak, ++flying);
    await new Promise((r) => setTimeout(r, 2));
    flying--;
    const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname.endsWith("/issues")) return json(tasks.filter((t) => t.parentId === u.searchParams.get("parentId")));
    return json([{ id: "c3", createdAt: "3", body: "new" }, { id: "c2", createdAt: "2", body: "old" }, { id: "c1", createdAt: "1", deletedAt: "9", body: "gone" }]);
  };
  const cp = createBoardCp({ controlUrl: "http://cp", key: () => "k", fetch: fetch as never });
  const ask = async (body: object) => {
    let out = "", status = 0;
    const res = { writeHead: (s: number) => ((status = s), { end: (b: Buffer) => (out = b.toString()) }), end: () => {} };
    await cp(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", headers: {} }) as never, res as never, "tasks", "/tasks", "");
    return { status, json: JSON.parse(out) };
  };
  const two = await ask({ company: "co-1", ids: ["t0"], depth: 2, comments: 2 });
  assert.equal(two.status, 200);
  assert.equal(two.json.children.t0.length, 12);
  assert.deepEqual(two.json.children.t1.map((t) => t.id), ["t13"]);
  assert.equal(two.json.children.t13, undefined); // a third level was not asked for
  assert.deepEqual(two.json.comments.t13.map((c) => c.id), ["c2", "c3"]); // oldest first, the deleted one dropped
  assert.equal(two.json.comments.t0, undefined); // the asked tasks' own comments are not read
  assert.equal(Object.keys(two.json.comments).length, 13);
  assert.ok(peak <= 8);
  assert.equal(seen.filter((p) => p.endsWith("/issues") || p.includes("parentId")).length, 13); // t0 and its 12 sub-tasks' lists

  seen.length = 0;
  const one = await ask({ company: "co-1", ids: ["t0"] });
  assert.deepEqual([Object.keys(one.json.children), Object.keys(one.json.comments), seen.length], [["t0"], [], 1]);
  for (const bad of [{ ids: ["t0"] }, { company: "co-1", ids: "t0" }, { company: "co-1", ids: ["../x"] }, { company: "co-1", ids: [], depth: 99 }, { company: "co-1", ids: [], comments: 11 }])
    await assert.rejects(ask(bad), /send \{company/);
});

test("the board's batch read stops when the board disconnects: no read is issued after the answer's client leaves", async () => {
  const { createBoardCp } = await import("../src/cp.ts");
  const { Readable, PassThrough } = await import("node:stream");
  // t0 holds 40 sub-tasks: more than one BATCH_PARALLEL batch of reads.
  const kids = Array.from({ length: 40 }, (_, n) => ({ id: `k${n}`, parentId: "t0" }));
  let issued = 0;
  const fetch = async (url: string | URL) => {
    issued++;
    await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify(kids.filter((k) => new URL(String(url)).searchParams.get("parentId") === "t0")), { status: 200, headers: { "content-type": "application/json" } });
  };
  const cp = createBoardCp({ controlUrl: "http://cp", key: () => "k", fetch: fetch as never });
  // A response the board's connection closed: "close" fires as the first batch's reads are still in flight.
  const res = Object.assign(new PassThrough(), { writeHead: () => ({ end: () => {} }), end: () => {} });
  const req = Readable.from([Buffer.from(JSON.stringify({ company: "co-1", ids: ["t0"], depth: 1 }))]) as never;
  const run = cp(req, res as never, "tasks", "/tasks", "");
  setTimeout(() => res.emit("close"), 2);
  await run;
  // The first batch of 8 reads went out; the rest were never issued into the shared queue.
  assert.ok(issued <= 8, `issued ${issued} reads after the board left`);
});
