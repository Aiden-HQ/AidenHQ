// Apps as callers, end to end through the apps' listener (app-principal.ts): an app calls exactly its `calls:` as itself, its
// credential is nothing on the backplane and goes with the app, and its writes are records on its app task through the same gates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyCaller } from "../sdk/src/caller.ts";
import { serveExecutor } from "../sdk/src/executor.ts";
import { kernel, moduleServer, serve } from "./helpers.ts";

const APP = { owner: "ag-owner", task: "TASK-APP", calls: { gh: ["pull_request_read", "issue_write", "issue_delete"] } };
const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(fn()); };

async function rig(t: Parameters<typeof kernel>[0], answer?: (msg: { params: { name: string } }) => unknown) {
  const mod = await moduleServer(t, { key: "gh-key", tools: ["pull_request_read", "get_me", "issue_write", "issue_delete"], answer: answer ?? ((msg) => ({ content: [{ type: "text", text: `${msg.params.name} ran` }] })) });
  const verdicts: unknown[] = [];
  const k = await kernel(t, {
    secrets: { gh_key: "gh-key" }, reviewer: () => verdicts.shift(), socketTimeoutMs: () => 300,
    connections: { gh: { url: `${mod.url}/mcp`, auth_secret: "gh_key", module: "github", returns: "untrusted", tools: { read: ["pull_request_read", "get_me"], write: ["issue_write"], destructive: ["issue_delete"], app: ["pull_request_read", "get_me", "issue_write", "issue_delete"] } } },
    apps: { acme: APP },
  });
  const { token } = k.appPrincipal.issue("acme");
  const call = (body: unknown, as = token, url = k.appsUrl) => fetch(`${url}/c/gh/mcp`, { method: "POST", headers: { authorization: `Bearer ${as}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body as object) }) });
  const tool = (name: string, args = {}, key?: string) => call({ method: "tools/call", params: { name, arguments: args, ...(key ? { _meta: { idempotency_key: key } } : {}) } });
  const calls = () => mod.seen.filter((s) => s.method === "tools/call").map((s) => s.name);
  return { k, mod, token, call, tool, calls, verdicts };
}

test("an app lists and calls exactly its calls, as itself; its token is nothing on the backplane, and goes with the app", async (t) => {
  const { k, mod, token, call, tool } = await rig(t);
  const listed = await (await call({ method: "tools/list" })).json();
  assert.deepEqual(listed.result.tools.map((x: { name: string }) => x.name).sort(), ["issue_delete", "issue_write", "pull_request_read"]);
  assert.match((await (await tool("get_me")).json()).error.message, /no-grant/);
  const read = await (await tool("pull_request_read", { number: 1 })).json();
  assert.equal(read.result.content[0].text, "pull_request_read ran"); // an app's own code reads the answer unfenced
  const caller = await verifyCaller({ headers: { "x-aidenhq-caller": mod.seen.at(-1)!.caller } }, k.jwks, "github");
  assert.deepEqual([caller.kind, caller.name, caller.agent, caller.key, caller.task], ["app", "acme", "", "", "TASK-APP"]);
  // Only the apps' listener knows it: the backplane's proxy and routes refuse it.
  assert.equal((await call({ method: "tools/list" }, token, k.url)).status, 401);
  // A new credential (a redeploy) ends the old one once the app uses it; until then (its install may have failed) the old works.
  const next = k.appPrincipal.issue("acme").token;
  assert.equal((await call({ method: "tools/list" }, token)).status, 200);
  assert.equal((await call({ method: "tools/list" }, next)).status, 200);
  assert.equal((await call({ method: "tools/list" }, token)).status, 401);
  // The app removed (its module off): refused at once, and its credential dropped on the next tick.
  writeFileSync(k.grantsFile, JSON.stringify({ agents: {}, apps: {} }));
  assert.equal((await call({ method: "tools/list" }, next)).status, 401);
  assert.equal(k.appPrincipal.prune(), 1);
});

test("an app's write is a record on its app task, tiered as an agent's; one idempotency key runs it once; a lost answer reads unknown", async (t) => {
  let hang = false;
  const { k, tool, calls } = await rig(t, (msg) => (hang ? new Promise(() => {}) : { content: [{ type: "text", text: `${msg.params.name} ran` }] }));
  assert.match((await (await tool("issue_write", { title: "x" })).json()).error.message, /idempotency_key/);
  const first = await tool("issue_write", { title: "x" }, "click-0001");
  const id = first.headers.get("x-aidenhq-record")!;
  assert.equal((await first.json()).result.content[0].text, "issue_write ran");
  const rec = k.records.get(id)!;
  assert.deepEqual([rec.task, rec.tier, rec.state, rec.requester.kind, rec.requester.name], ["TASK-APP", 0, "done", "app", "acme"]);
  // The retry is that record: nothing runs twice. The same key for another call is refused.
  const again = await tool("issue_write", { title: "x" }, "click-0001");
  assert.equal(again.headers.get("x-aidenhq-record"), id);
  assert.equal(again.headers.get("x-aidenhq-repeat"), "1"); // its record's status, never posing as the tool's own answer
  assert.equal(JSON.parse((await again.json()).result.content[0].text).state, "done");
  assert.deepEqual(calls(), ["issue_write"]);
  assert.match((await (await tool("issue_write", { title: "y" }, "click-0001")).json()).result.content[0].text, /names another call/);
  // Sent, and its answer lost: the app reads unknown, never done.
  hang = true;
  const lost = await tool("issue_write", { title: "z" }, "click-0002");
  const status = await (await fetch(`${k.appsUrl}/records/${lost.headers.get("x-aidenhq-record")}`, { headers: { authorization: `Bearer ${k.appPrincipal.issue("acme").token}` } })).json();
  assert.equal(status.state, "unknown");
});

test("an app's destructive write waits for the AI reviewer, and its approved replay re-checks the app's calls", async (t) => {
  const { k, tool, calls, verdicts } = await rig(t);
  const r = await tool("issue_delete", { number: 3 }, "drop-0003");
  assert.ok(r.headers.get("x-aidenhq-pending"));
  const rec = k.records.get(r.headers.get("x-aidenhq-record")!)!;
  assert.deepEqual([rec.tier, rec.state], [1, "review"]);
  // The app loses that call before the reviewer approves: the replay refuses it, nothing reaches the module.
  writeFileSync(k.grantsFile, JSON.stringify({ agents: {}, apps: { acme: { ...APP, calls: { gh: ["pull_request_read"] } } } }));
  verdicts.push({ decision: "approve", reason: "ok", model: "~acme/model-a" });
  await k.writes.review(rec.id, { input: { model: "~acme/model-a", tier: 1 }, request: { card: {} } } as never);
  await until(() => ["done", "failed"].includes(k.records.get(rec.id)!.state));
  assert.match(k.records.get(rec.id)!.outcome!.text, /no longer granted to the app acme/);
  assert.deepEqual(calls(), []);
});

test("an app's write whose stream ends with no answer to it reads unknown", async (t) => {
  // The connection takes the call, sends only a progress notification and closes: it may have run.
  const mod = await serve((req, res) => void req.resume().on("end", () => res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`)));
  t.after(() => mod.s.close());
  const k = await kernel(t, { secrets: { gh_key: "gh-key" }, connections: { gh: { url: `${mod.url}/mcp`, auth_secret: "gh_key", module: "github", returns: "untrusted", tools: { read: [], write: ["issue_write"], destructive: [], app: ["issue_write"] } } }, apps: { acme: { ...APP, calls: { gh: ["issue_write"] } } } });
  const r = await fetch(`${k.appsUrl}/c/gh/mcp`, { method: "POST", headers: { authorization: `Bearer ${k.appPrincipal.issue("acme").token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "issue_write", arguments: {}, _meta: { idempotency_key: "click-0009" } } }) });
  await r.text();
  assert.match(k.records.get(r.headers.get("x-aidenhq-record")!)!.outcome!.text, /^outcome unknown:/);
});

test("an app's write of a kind files that kind's record on its app task, signed as the app; a retry is that record; an approved one re-checks its calls", async (t) => {
  const executes: { kind: string; args: { text?: string } }[] = [];
  let handler: (req: unknown, res: unknown) => Promise<boolean> | boolean = () => false;
  const ex = await serve(async (req, res) => { if (!(await handler(req, res))) res.writeHead(404).end(); });
  t.after(() => { ex.s.closeAllConnections?.(); ex.s.close(); });
  const mod = await moduleServer(t, { key: "gh-key", tools: ["post", "ping", "note"] });
  const executor = { url: `${ex.url}/aidenhq/v1/executor`, auth_secret: "gh_key" };
  const verdicts: unknown[] = [];
  const k = await kernel(t, {
    secrets: { gh_key: "gh-key" }, reviewer: () => verdicts.shift(),
    connections: { gh: { url: `${mod.url}/mcp`, auth_secret: "gh_key", module: "github", returns: "untrusted", tools: { read: [], write: ["post", "ping", "note"], destructive: [], signed: { note: "text" } } } },
    writes: { "github.post": { module: "github", floor: 1, tools: ["gh.post"], signs: "text", executor }, "github.ping": { module: "github", floor: 0, tools: ["gh.ping"], executor } },
    apps: { acme: { ...APP, calls: { gh: ["post", "ping", "note"] } } },
  });
  const grant = (tools: string[]) => writeFileSync(k.grantsFile, JSON.stringify({ agents: {}, apps: { acme: { ...APP, calls: { gh: tools } } } }));
  // The plan rewrites what it was asked (as executors do): a retry is still the same call.
  // A plan asked to (`revoke`) takes the app's ping away while it plans.
  handler = serveExecutor({ plan: async (req) => { if ((req.args as { revoke?: boolean }).revoke) grant(["post", "note"]); return { args: { ...(req.args as object), planned: true } }; }, execute: async (rec) => (executes.push(rec as never), { ok: true, text: `${rec.kind} ran` }) }, { key: "gh-key", kernelUrl: k.url });
  const token = k.appPrincipal.issue("acme").token;
  const tool = (name: string, args: unknown, key: string) => fetch(`${k.appsUrl}/c/gh/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { idempotency_key: key } } }) });
  // Tier 0 runs at once; its retry is that record.
  const ping = await tool("ping", { n: 1 }, "ping-0001");
  assert.equal((await ping.json()).result.content[0].text.includes("github.ping ran"), true);
  const rec = k.records.get(ping.headers.get("x-aidenhq-record")!)!;
  assert.deepEqual([rec.kind, rec.task, rec.requester.kind, rec.requester.name], ["github.ping", "TASK-APP", "app", "acme"]);
  const again = await tool("ping", { n: 1 }, "ping-0001");
  assert.deepEqual([again.headers.get("x-aidenhq-record"), again.headers.get("x-aidenhq-repeat"), JSON.parse((await again.json()).result.content[0].text).state], [rec.id, "1", "done"]);
  assert.match((await (await tool("ping", { n: 2 }, "ping-0001")).json()).result.content[0].text, /names another call/);
  // A record keyed before `asked` was kept: a retry under its key is that record, whatever it carries.
  k.records.db.prepare("UPDATE records SET asked = NULL WHERE id = ?").run(rec.id);
  assert.equal((await tool("ping", { n: 1 }, "ping-0001")).headers.get("x-aidenhq-repeat"), "1");
  assert.equal(executes.length, 1);
  // A signed tool's retry is the same call after the owner changes the signature: keyed on what the app sent.
  const note = await tool("note", { text: "hi" }, "note-0001");
  assert.equal(note.headers.get("x-aidenhq-repeat"), null);
  writeFileSync(join(dirname(k.grantsFile), "modules.json"), JSON.stringify({ signature: "Posted by {agent}" }));
  const noteAgain = await tool("note", { text: "hi" }, "note-0001");
  assert.deepEqual([noteAgain.headers.get("x-aidenhq-record"), noteAgain.headers.get("x-aidenhq-repeat")], [note.headers.get("x-aidenhq-record"), "1"]);
  // The grant taken away while a Tier 0 write plans: it never runs.
  const gone = await tool("ping", { revoke: true }, "ping-0002");
  assert.match((await gone.json()).result.content[0].text, /no longer granted to the app acme/);
  assert.equal(executes.length, 1);
  grant(["post", "ping", "note"]);
  // A connected system's write goes to the AI reviewer, its text signed in the app's name.
  const post = await tool("post", { text: "hello" }, "post-0001");
  assert.ok(post.headers.get("x-aidenhq-pending"));
  const filed = k.records.get(post.headers.get("x-aidenhq-record")!)!;
  assert.deepEqual([filed.tier, filed.state, filed.requester.via], [1, "review", "gh.post"]);
  assert.match(String((filed.args as { text: string }).text), /^hello\n\nPosted by acme$/);
  // The app loses the tool that filed it before the reviewer approves: it never runs.
  writeFileSync(k.grantsFile, JSON.stringify({ agents: {}, apps: { acme: { ...APP, calls: { gh: ["ping"] } } } }));
  verdicts.push({ decision: "approve", reason: "ok", model: "~acme/model-a" });
  await k.writes.review(filed.id, { input: { model: "~acme/model-a", tier: 1 }, request: { card: {} } } as never);
  await until(() => ["done", "failed"].includes(k.records.get(filed.id)!.state));
  assert.match(k.records.get(filed.id)!.outcome!.text, /no longer granted to the app acme/);
  assert.deepEqual(executes.map((e) => e.kind), ["github.ping"]);
});
