// Connections the owner adds from the form (listed-connections.ts): his save reaches the next job's frozen tools and routes; the
// proxy lists their confirmed tools itself, checks the grant as it stands now, files every write for review (a session's too)
// bound to the revision, and a change before an approved write runs refuses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobServers } from "../../services/computer/lib.ts";
import { createListedConnections, LISTED_KIND_DECL } from "../src/listed-connections.ts";
import { openRecords } from "../src/records.ts";
import { validate } from "../src/writes.ts";
import { kernel, moduleServer } from "./helpers.ts";

const AGENTS = { "ag-aiden": { key: "aiden", roles: ["kernel.fleet-admin"] }, "ag-res": { key: "researcher", roles: ["kernel.researcher"] }, "ag-other": { key: "other", roles: [] } };

test("a saved connection reaches the next job's frozen tools and routes, by the owner's grants and classes", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const staged: [string, string][] = [];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({ glean: { remote: { kind: "mcp" } } as never }), reserved: () => ["glean"], agents: () => AGENTS, stage: async (f, t) => void staged.push([f, t]), call: async () => ({ status: 500, body: "{}" }) });
  assert.deepEqual(listed.defaults().map((a) => [a.id, a.default]), [["ag-aiden", "read"], ["ag-res", "write"], ["ag-other", null]]);
  // A name an installed module holds is refused; so is a save against a revision that isn't current.
  assert.throws(() => listed.prepare({ name: "glean", kind: "mcp", url: "https://x.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false), /taken/);
  const body = { name: "acme", label: "Acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "header", header: "X-Api-Key", value: "k1" },
    tools: [{ name: "search", class: "read" }, { name: "create", class: "write" }, { name: "wipe", class: "destructive" }, { name: "noisy", class: "read", on: false }],
    grants: { "ag-aiden": { access: "read" }, "ag-res": { access: "write" } } };
  const args = listed.prepare(body, false);
  assert.ok(!JSON.stringify(args).includes("k1"), "the key never rides in the record");
  assert.match(listed.card(args as never).details, /search \(read\), create \(write\), wipe \(destructive\), noisy \(read, off\)/);
  assert.deepEqual(await listed.execute({ id: "k-1", args } as never), { ok: true, text: "Saved acme (revision 1)." });
  // A revision's key lives in its own file: a later save never overwrites what a write approved at revision 1 still reads.
  assert.equal(staged.length, 1);
  assert.match(staged[0]![0], /^acme\.1\.[0-9a-f]{32}\.secret$/);
  assert.equal(staged[0]![1], "k1");
  const firstFile = `/state/${staged[0]![0]}`;
  assert.throws(() => listed.prepare(body, false), /changed since you opened it/);

  const grants = listed.withGrants(AGENTS);
  assert.deepEqual(grants["ag-aiden"].tools, { acme: ["search"] });
  assert.deepEqual(grants["ag-res"].tools, { acme: ["search", "create"] });
  assert.equal(grants["ag-other"].tools?.acme, undefined);
  // A module's grant (`acme?: …` in module.yaml, compiled into `listed`) joins the owner's by the same classes, live too.
  const modules = { ...AGENTS, "ag-other": { key: "other", roles: [], listed: { acme: ["wipe"] } }, "ag-aiden": { ...AGENTS["ag-aiden"], listed: { acme: "write" } } } as never;
  const both = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => modules, stage: async () => {}, call: async () => ({ status: 500, body: "{}" }) });
  assert.deepEqual([both.withGrants(modules)["ag-aiden"].tools?.acme, both.withGrants(modules)["ag-other"].tools?.acme], [["search", "create"], ["wipe"]]);
  assert.deepEqual([...both.live("ag-other", "acme")!], ["wipe"]);
  const conns = listed.asConnections();
  assert.deepEqual(conns.acme, { url: "http://connector:8080/c/acme/mcp", auth_secret: "connections_service_key", module: "connections", returns: "untrusted", tools: { read: ["search"], write: ["create"], destructive: ["wipe"] }, revision: 1 });
  assert.deepEqual(jobServers(grants["ag-res"].tools, { acme: {} }, "http://gw").map((s) => [s.name, s.url, s.tools]), [["acme", "http://gw/c/acme/mcp", ["search", "create"]]]);
  // The connector reads its definition with the key as a file path only.
  const served = listed.served().connections.find((c) => c.name === "acme")!;
  assert.deepEqual(served.auth, { mode: "header", header: "X-Api-Key", secret_file: firstFile });

  // A change (a new key) stages into the next revision's file; revision 1 keeps naming its own, so nothing overwrites it.
  const next = listed.prepare({ ...body, revision: 1, auth: { mode: "header", header: "X-Api-Key", value: "k2" } }, false);
  assert.match(String((next as { staged?: string }).staged), /^[0-9a-f]{32}$/);
  assert.deepEqual(listed.served().connections.find((c) => c.name === "acme")!.auth, { mode: "header", header: "X-Api-Key", secret_file: firstFile });

  // An HTTP API: `get` reads, `request` writes; "review every call" makes `get` a write too.
  // The form's classes for them are ignored: a `request` sent as a read is still a write.
  const http = { name: "billing", kind: "http", url: "https://api.billing.example/v2", auth: { mode: "none" }, tools: [{ name: "get", class: "read" }, { name: "request", class: "read" }], grants: { "ag-aiden": { access: "read" } } };
  await listed.execute({ id: "k-2", args: listed.prepare(http, false) } as never);
  assert.deepEqual(listed.withGrants(AGENTS)["ag-aiden"].tools?.billing, ["get"]);
  await listed.execute({ id: "k-3", args: listed.prepare({ ...http, review_all: true, revision: 1 }, false) } as never);
  assert.equal(listed.withGrants(AGENTS)["ag-aiden"].tools?.billing, undefined);
  assert.deepEqual(listed.asConnections().billing.tools, { read: [], write: ["get", "request"], destructive: [] });
  assert.deepEqual(listed.schemas("billing")?.map((t) => t.name), ["get", "request"]);

  // A removed and re-added name never takes an old revision (a write filed under it can't run on the new one); a sign-in bumps it too.
  await listed.execute({ id: "k-4", args: listed.prepare({ name: "acme", revision: 1 }, true) } as never);
  await listed.execute({ id: "k-5", args: listed.prepare({ ...body, revision: 0 }, false) } as never);
  assert.equal(listed.asConnections().acme.revision, 3);
  listed.signedIn("acme");
  assert.equal(listed.asConnections().acme.revision, 4);
});

test("a save after a confirmed tool list keeps its schemas and passes the kind's own args check", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, tools: [{ name: "search", description: "Find one", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }) }) });
  const body = { name: "acme", label: "Acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read" }], grants: { "ag-aiden": { access: "read" } } };
  assert.equal((await listed.test(body)).ok, true);
  const first = listed.prepare(body, false);
  // The record's args are strict: a field the definition doesn't carry is refused before it is filed.
  validate(LISTED_KIND_DECL.args, first);
  await listed.execute({ id: "k-10", args: first } as never);
  listed.confirmed("acme");
  assert.deepEqual(Object.keys(listed.def("acme")!.def.seen ?? {}), ["search"]);

  // A later save that only moves a grant (no Test) keeps the confirmed schema, and its args still validate.
  const next = listed.prepare({ ...body, revision: 1, grants: { "ag-aiden": { access: "read" }, "ag-res": { access: "read" } } }, false);
  validate(LISTED_KIND_DECL.args, next);
  assert.deepEqual(Object.keys((next as { def: { seen?: object } }).def.seen ?? {}), ["search"]);
  await listed.execute({ id: "k-11", args: next } as never);
  assert.deepEqual(listed.schemas("acme")?.map((t) => t.name), ["search"]);
  assert.equal(listed.def("acme")!.revision, 2);
});

test("the proxy: confirmed tools listed locally, a read grant reaches no write, writes reviewed (a session's too), a change or revocation holds at once", async (t) => {
  // `awaiting`: the next create is taken and its answer lost (the connector's reply never comes), as a vendor timeout is.
  let awaiting = false;
  const acme = await moduleServer(t, { key: "conn-key", tools: ["search", "create"], answer: (_m, req) => (awaiting ? (req.socket.destroy(), new Promise(() => {})) : { content: [{ type: "text", text: "ran" }] }) });
  let revision = 1, granted = { "ag-ro": ["search"], "ag-rw": ["search", "create"], "ag-sess": ["search", "create"] } as Record<string, string[]>;
  const conn = () => ({ acme: { url: `${acme.url}/mcp`, auth_secret: "connections_service_key", module: "connections", returns: "untrusted", tools: { read: ["search"], write: ["create"], destructive: [] }, revision } });
  const k = await kernel(t, {
    agents: { ro: { id: "ag-ro" }, rw: { id: "ag-rw" }, sess: { id: "ag-sess" } },
    grants: { "ag-ro": { key: "ro", tools: { acme: ["search"] } }, "ag-rw": { key: "rw", tools: { acme: ["search", "create"] } }, "ag-sess": { key: "sess", roles: ["kernel.session"], tools: { acme: ["search", "create"] } } },
    secrets: { connections_service_key: "conn-key" }, connections: conn(),
    live: (agent, c) => (c === "acme" ? new Set(granted[agent] ?? []) : undefined),
    served: (c) => (c === "acme" ? { tools: [{ name: "search", description: "Find things.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] } : undefined),
  });
  const json = async (r) => r.json();

  // tools/list is the confirmed list, answered by the kernel: the vendor isn't asked (a job starts with it offline).
  let r = await json(await k.call("acme", "ro", { method: "tools/list" }));
  assert.deepEqual(r.result.tools.map((x) => [x.name, x.description, x.annotations.readOnlyHint]), [["search", "Find things.", true]]);
  r = await json(await k.call("acme", "rw", { method: "tools/list" }));
  assert.deepEqual(r.result.tools.map((x) => x.name), ["create", "search"]);
  assert.match(r.result.tools[0].description, /isn't confirmed yet/);
  assert.equal(acme.seen.filter((s) => s.method === "tools/list").length, 0);

  // A read grant can't call a write.
  r = await json(await k.call("acme", "ro", { method: "tools/call", params: { name: "create", arguments: {} } }));
  assert.deepEqual(r.error, { code: -32602, message: "no-grant" });
  // A read goes through, with the revision the kernel checked it against.
  r = await json(await k.call("acme", "ro", { method: "tools/call", params: { name: "search", arguments: { q: "x" } } }));
  assert.match(r.result.content[0].text, /ran/);
  assert.equal(acme.seen.at(-1).headers["x-aidenhq-revision"], "1");

  // Every write is the reviewer's (Tier 1), a session's included; it carries the revision.
  for (const who of ["rw", "sess"]) {
    const res = await k.call("acme", who, { method: "tools/call", params: { name: "create", arguments: { title: who } } });
    assert.ok(res.headers.get("x-aidenhq-pending"), who);
    const rec = k.records.get(res.headers.get("x-aidenhq-pending"));
    assert.equal(rec.tier, 1, who);
    assert.equal(rec.args.revision, 1);
    if (who === "rw") {
      // Approve this one against a connector whose answer for it is lost after the request: the record says the outcome is
      // unknown, never that the write failed (it may have run at the vendor).
      awaiting = true;
      await k.writes.review(rec.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} });
      for (let i = 0; i < 50 && !k.records.get(rec.id).outcome; i++) await new Promise((s) => setTimeout(s, 50));
      assert.match(k.records.get(rec.id).outcome.text, /^outcome unknown:/);
    }
  }
  // The owner changes the connection before a reviewed write runs: it doesn't run.
  const reached = acme.seen.filter((s) => s.method === "tools/call" && s.name === "create").length;
  const pending = k.records.list(["review"], 10, {}).find((x) => x.args.connection === "acme");
  revision = 2;
  writeFileSync(join(k.dir, "connections.json"), JSON.stringify(conn()));
  await new Promise((s) => setTimeout(s, 1200));
  assert.equal((await k.writes.review(pending.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} })).record.state, "approved");
  for (let i = 0; i < 50 && !k.records.get(pending.id).outcome; i++) await new Promise((s) => setTimeout(s, 50));
  assert.match(k.records.get(pending.id).outcome.text, /changed or was removed since this was filed/);
  assert.equal(acme.seen.filter((s) => s.method === "tools/call" && s.name === "create").length, reached);

  // A compiled connection's write binds to its address too: once its host moves (an apply, a redeploy), the queued one refuses.
  const lightdash = () => ({ lightdash: { url: "http://connector:8080/c/lightdash/mcp", auth_secret: "connections_service_key", module: "connections", returns: "untrusted", tools: { read: [], write: ["run_sql"], destructive: [] }, remote: { kind: "mcp", url: "https://ld.example/mcp" } } });
  const kc = await kernel(t, {
    agents: { rw: { id: "ag-rw" } }, grants: { "ag-rw": { key: "rw", tools: { lightdash: ["run_sql"] } } },
    secrets: { connections_service_key: "conn-key" }, connections: lightdash(), live: () => undefined,
  });
  const filed = await kc.call("lightdash", "rw", { method: "tools/call", params: { name: "run_sql", arguments: { sql: "select 1" } } });
  const lrec = kc.records.get(filed.headers.get("x-aidenhq-pending")!);
  assert.equal(lrec.args.revision, undefined);
  // The vendor address, not the connector route that stays put: the file and the dispatch compare the same value.
  assert.equal(lrec.args.destination, "https://ld.example/mcp");
  const moved = lightdash();
  moved.lightdash.remote = { kind: "mcp", url: "https://ld2.example/mcp" };
  writeFileSync(join(kc.dir, "connections.json"), JSON.stringify(moved));
  await new Promise((s) => setTimeout(s, 1200));
  await kc.writes.review(lrec.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} });
  for (let i = 0; i < 50 && !kc.records.get(lrec.id).outcome; i++) await new Promise((s) => setTimeout(s, 50));
  assert.match(kc.records.get(lrec.id).outcome.text, /moved since this was filed/);

  // A compiled connection whose address is a vault file binds the value the kernel reads there: the vendor URL, not the path.
  const byFile = () => ({ glean: { url: "http://connector:8080/c/glean/mcp", auth_secret: "connections_service_key", module: "connections", returns: "untrusted", tools: { read: [], write: ["create_doc"], destructive: [] }, remote: { kind: "mcp", url_file: "/run/secrets/glean_mcp_url" } } });
  const kf = await kernel(t, {
    agents: { rw: { id: "ag-rw" } }, grants: { "ag-rw": { key: "rw", tools: { glean: ["create_doc"] } } },
    secrets: { connections_service_key: "conn-key", glean_mcp_url: "https://glean.example/mcp" }, connections: byFile(), live: () => undefined,
  });
  const viaFile = await kf.call("glean", "rw", { method: "tools/call", params: { name: "create_doc", arguments: {} } });
  const frec = kf.records.get(viaFile.headers.get("x-aidenhq-pending")!);
  assert.equal(frec.args.destination, "https://glean.example/mcp");

  // A grant taken away mid-job holds at once: listed no more, refused on call.
  granted = { "ag-ro": [] };
  r = await json(await k.call("acme", "ro", { method: "tools/list" }));
  assert.deepEqual(r.result.tools, []);
  r = await json(await k.call("acme", "ro", { method: "tools/call", params: { name: "search", arguments: {} } }));
  assert.deepEqual(r.error, { code: -32602, message: "no-grant" });
});

test("a test path without its leading / is refused, and a save keeps no tools confirmed at another address", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const calls: { path: string; body: any }[] = [];
  const listed = createListedConnections({
    db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS,
    stage: async () => {},
    call: async (path, body) => { calls.push({ path, body }); return { status: 200, body: JSON.stringify({ ok: true, live: true, tools: [{ name: "search", class: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] }) }; },
  });
  const http = { name: "billing", kind: "http", url: "https://api.billing.example/v2", auth: { mode: "none" }, tools: [{ name: "get", class: "read" }, { name: "request", class: "write" }], grants: {} };
  // A path the owner typed without its leading slash is refused, never quietly replaced by the base: nothing was tested.
  await assert.rejects(() => listed.test({ ...http, test_path: "status" }), /begins with \//);
  assert.equal(calls.length, 0);
  await listed.test({ ...http, test_path: "/status" });
  assert.equal(calls[0]!.body.test_path, "/status");

  // Tools were confirmed at one MCP address; saving those classes for another is refused until it is tested there.
  const mcp = { name: "acme", kind: "mcp", url: "https://staging.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read" }], grants: {} };
  await listed.test(mcp);
  assert.equal(calls.at(-1)!.body.url, "https://staging.acme.example/mcp");
  // Refused when filed, before any card is made: the classes were confirmed elsewhere.
  assert.throws(() => listed.prepare({ ...mcp, url: "https://prod.acme.example/mcp" }, false), /tested at another address/);
  // The same address saves as tested.
  const ok = listed.prepare(mcp, false);
  assert.deepEqual((await listed.execute({ id: "k-2", args: ok } as never)).ok, true);
});
