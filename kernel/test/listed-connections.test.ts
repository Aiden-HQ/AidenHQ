// Connections the owner adds from the form (listed-connections.ts): his save reaches the next job's frozen tools and routes; the
// proxy lists their confirmed tools itself, checks the grant as it stands now, files every write for review (a session's too)
// bound to the revision, and a change before an approved write runs refuses it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobServers } from "../../services/computer/lib.ts";
import { createListedConnections, LISTED_KIND_DECL, SWITCH_KIND_DECL } from "../src/listed-connections.ts";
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
    // The confirmed discovery, as a Refresh of the signed-in connection records it: both its tools are in it.
    served: (c) => (c === "acme" ? { tools: [{ name: "search", description: "Find things.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }, { name: "create", description: "Make one.", inputSchema: { type: "object", properties: { title: { type: "string" } } } }] } : undefined),
  });
  const json = async (r) => r.json();

  // tools/list is the confirmed list, answered by the kernel: the vendor isn't asked (a job starts with it offline).
  let r = await json(await k.call("acme", "ro", { method: "tools/list" }));
  assert.deepEqual(r.result.tools.map((x) => [x.name, x.description, x.annotations.readOnlyHint]), [["search", "Find things.", true]]);
  r = await json(await k.call("acme", "rw", { method: "tools/list" }));
  assert.deepEqual(r.result.tools.map((x) => x.name), ["create", "search"]);
  assert.equal(r.result.tools[0].description, "Make one.", "a confirmed tool keeps the vendor's own description");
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

test("an agent's tools-only switch flips a zero-tool connection's row and its read tools are discoverable after", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const tools = [
    { name: "search", description: "Find things", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "create", description: "Create one", inputSchema: { type: "object" } },
    { name: "wipe", description: "Delete one", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
  ];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  // A form OAuth connection is saved before its sign-in: no tools at all. Its sign-in's discovery is what an agent may name.
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" } });
  await listed.execute({ id: "k-20", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false) } as never);
  listed.confirmed("acme");
  assert.deepEqual(listed.def("acme")!.def.tools, [], "the owner saved nothing on");
  assert.deepEqual(listed.schemas("acme")?.map((t) => t.name), ["search", "create", "wipe"], "the sign-in's discovery is kept though nothing is on");
  assert.deepEqual(listed.asConnections().acme.tools, { read: [], write: [], destructive: [] });

  const switchArgs = listed.prepareSwitch({ name: "acme", base: 1, all_read: true });
  assert.deepEqual(switchArgs.tools_on, ["search"], "all_read names only the discovered read tools");
  assert.deepEqual(switchArgs.add.map(({ name, class: c }) => ({ name, class: c })), [{ name: "search", class: "read" }]);
  assert.match(switchArgs.add[0]!.basis, /^[0-9a-f]{32}$/, "the record carries the discovery it was reviewed against");
  assert.deepEqual(switchArgs.tools_off, []);
  assert.deepEqual(listed.switchTier(switchArgs), { tier: 1, rule: "settings", reason: "read tools: the usual settings review" });
  const card = listed.switchCard(switchArgs);
  assert.match(card.details, /search \(read\): on/);
  assert.equal((await listed.executeSwitch({ id: "k-21", args: switchArgs } as never)).ok, true);
  assert.deepEqual(listed.def("acme")!.def.tools, [{ name: "search", class: "read", on: true }]);
  assert.deepEqual(listed.def("acme")!.def.seen, { search: { type: "object", properties: { q: { type: "string" } } } });
  assert.deepEqual(listed.asConnections().acme.tools, { read: ["search"], write: [], destructive: [] });
  assert.equal(listed.def("acme")!.revision, 2, "the switch bumps the revision like any change");

  // Switching a write tool on is its class's tier, and the card names it with its class.
  const write = listed.prepareSwitch({ name: "acme", tools_on: ["create"] });
  assert.deepEqual(write.add.map(({ name, class: c }) => ({ name, class: c })), [{ name: "create", class: "write" }]);
  assert.deepEqual(listed.switchTier(write), { tier: 1, rule: "connection-write", reason: "write tools: the tier their call has on this connection, here the AI reviewer's" });
  assert.match(listed.switchCard(write).details, /create \(write\): on/);
  await listed.executeSwitch({ id: "k-22", args: write } as never);
  // Off flips it back without dropping it or its schema.
  const off = listed.prepareSwitch({ name: "acme", tools_off: ["create"] });
  assert.deepEqual(listed.switchTier(off), { tier: 1, rule: "connection-write", reason: "write tools: the tier their call has on this connection, here the AI reviewer's" });
  await listed.executeSwitch({ id: "k-23", args: off } as never);
  assert.deepEqual(listed.def("acme")!.def.tools.find((t) => t.name === "create"), { name: "create", class: "write", on: false });
  assert.ok(listed.def("acme")!.def.seen?.create, "a switched-off tool keeps its schema");
});

test("the switch refuses an unknown tool, a compiled module's connection, a stale base and a no-op", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "create", inputSchema: { type: "object" } }];
  let compiledNames: Record<string, unknown> = {};
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => compiledNames as never, reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" } });
  await listed.execute({ id: "k-30", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read" }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  // A tool the connection never discovered is refused, whether it is switched on or off.
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["drop_everything"] }), /isn't in its discovered schema/);
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_off: ["drop_everything"] }), /isn't a tool of this connection/);
  // A compiled module's connection is the module's, even if a stale row sits under its name.
  compiledNames = { acme: { remote: { kind: "mcp" } } };
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["create"] }), /compiled module's connection/);
  compiledNames = {};
  // The revision an agent read is the one it files against: a save in between is refused, never overwritten.
  assert.throws(() => listed.prepareSwitch({ name: "acme", base: 9, tools_on: ["create"] }), /changed since you read it/);
  // Nothing to do is refused: the tool is already on, everything a switch would turn on is on, or no tool is named.
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["search"] }), /already on/);
  // A tool the row never switched on can't be switched off: only a listed tool is off, a discovered one is simply not on yet.
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_off: ["create"] }), /isn't a tool of this connection/);
  assert.throws(() => listed.prepareSwitch({ name: "acme", all_read: true }), /discovered no read tools|already has every tool that way/);
  assert.throws(() => listed.prepareSwitch({ name: "acme" }), /switch at least one tool/);
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["create"], tools_off: ["create"] }), /both on and off/);
  // `all_read` never names a tool the same change switches off: the card and the row would disagree (tools_on wins at execution).
  // Here `search` is the only read tool and it is already on, so naming it off and expanding all_read back on would be a no-op.
  assert.throws(() => listed.prepareSwitch({ name: "acme", all_read: true, tools_off: ["search"] }), /changes nothing|discovered no read tools/);
  assert.throws(() => listed.prepareSwitch({ name: "nope", tools_on: ["create"] }), /no listed connection/);
  // An add the schema would refuse is never carried into the record.
  validate(SWITCH_KIND_DECL.args, listed.prepareSwitch({ name: "acme", tools_on: ["create"] }));
  // The owner's own save path still works unchanged (only the owner files it, and it writes the row).
  const owner = listed.prepare({ name: "acme", revision: 1, kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read" }, { name: "create", class: "write" }], grants: {} }, false);
  assert.equal((await listed.execute({ id: "k-31", args: owner } as never)).ok, true);
  assert.deepEqual(listed.asConnections().acme.tools, { read: ["search"], write: ["create"], destructive: [] });
});

test("the kernel computes a switch's tier itself: a read tool is Tier 1 settings review, a destructive tool its class's tier", async (t) => {
  const tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "wipe", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }];
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" } });
  await listed.execute({ id: "k-40", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false) } as never);
  listed.confirmed("acme");
  const k = await kernel(t, {
    agents: { aiden: { id: "ag-aiden" }, rw: { id: "ag-res" } },
    grants: { "ag-aiden": { key: "aiden", roles: ["kernel.fleet-admin"] }, "ag-res": { key: "researcher", roles: ["kernel.researcher"] } },
    planners: { "connection.tools": async (b) => { const a = listed.prepareSwitch(b.args as never); const tier = listed.switchTier(a); return { args: a, card: listed.switchCard(a), ...(tier.tier ? { raise: { tier: tier.tier, rule: tier.rule, reason: tier.reason } } : {}) }; } },
    native: { "connection.tools": (r) => listed.executeSwitch(r) },
  });
  const read = await k.writes.fileKernel("connection.tools", { args: listed.prepareSwitch({ name: "acme", tools_on: ["search"] }), task: "task-a", requester: { agent: "ag-aiden", key: "aiden", name: "Aiden", roles: ["kernel.fleet-admin"], kind: "run", task: "task-a" } as never });
  assert.deepEqual([read.tier, read.state, read.rule], [1, "review", "settings"], "a read-class switch is the usual settings review, and names it");
  assert.match(read.card.details, /search \(read\): on/);
  // Approve it: the row is flipped by the kernel's own executor.
  await k.writes.review(read.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} });
  for (let i = 0; i < 50 && !k.records.get(read.id).outcome; i++) await new Promise((s) => setTimeout(s, 50));
  assert.equal(k.records.get(read.id).outcome.ok, true);
  assert.equal(listed.def("acme")!.def.tools.find((x) => x.name === "search")?.on, true);
  // A destructive tool takes its class's tier on this connector-served connection (Tier 1), with its class's rule.
  const wipe = await k.writes.fileKernel("connection.tools", { args: listed.prepareSwitch({ name: "acme", tools_on: ["wipe"] }), task: "task-a", requester: { agent: "ag-aiden", key: "aiden", name: "Aiden", roles: ["kernel.fleet-admin"], kind: "run", task: "task-a" } as never });
  assert.deepEqual([wipe.tier, wipe.state, wipe.rule], [1, "review", "connection-destructive"]);
  assert.match(wipe.card.details, /wipe \(destructive\): on/);
});

test("a switch names only the saved connection's tools: a draft tested at another address never classifies one", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async (_path, body) => {
      // The saved endpoint's `search` carries no read hint (a write by the one rule); a draft at another URL calls it read.
      const draft = String((body as { url?: string }).url ?? "").includes("draft");
      const tools = draft ? [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] : [{ name: "search", inputSchema: { type: "object" } }];
      return { status: 200, body: JSON.stringify({ ok: true, live: true, tools }) };
    } });
  const saved = { name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} };
  await listed.test(saved);
  await listed.execute({ id: "k-50", args: listed.prepare(saved, false) } as never);
  listed.confirmed("acme");
  // A Test of a draft at another address under the same name holds `search` as read; the saved connection never does.
  await listed.test({ ...saved, url: "https://draft.acme.example/mcp" });
  const sw = listed.prepareSwitch({ name: "acme", tools_on: ["search"] });
  assert.deepEqual(sw.add.map(({ name, class: c }) => ({ name, class: c })), [{ name: "search", class: "write" }], "the draft's read hint is not the saved endpoint's");
  assert.deepEqual(listed.switchTier(sw).rule, "connection-write");
});

test("a re-enabled tool records the schema it was enabled with; a tool whose class moved before approval refuses", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools: { name: string; inputSchema: unknown; annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } }[] = [{ name: "wipe", inputSchema: { type: "object", v: 1 }, annotations: { destructiveHint: true } }, { name: "scan", inputSchema: { type: "object", v: 1 } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  const refresh = async () => { const r = await listed.refresh("acme", (ts) => listed.changed("acme", ts)); return r; };
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-60", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-61", args: listed.prepareSwitch({ name: "acme", tools_on: ["wipe"] }) } as never);
  assert.deepEqual(listed.def("acme")!.def.seen?.wipe, { type: "object", v: 1 }, "the schema it was switched on with is recorded");
  // The vendor changes wipe's schema: Refresh switches it off and bumps the revision.
  tools = [{ name: "wipe", inputSchema: { type: "object", v: 2 }, annotations: { destructiveHint: true } }, { name: "scan", inputSchema: { type: "object", v: 1 } }];
  await refresh();
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "wipe")?.on, false);
  const again = listed.prepareSwitch({ name: "acme", tools_on: ["wipe"] });
  // The same class: only its schema moved, and it is re-enabled under its own (destructive) class, with the new schema recorded.
  assert.deepEqual(again.add, []);
  await listed.executeSwitch({ id: "k-62", args: again } as never);
  assert.deepEqual(listed.def("acme")!.def.seen?.wipe, { type: "object", v: 2 }, "re-enabling records the schema it was re-enabled with, so the next Refresh won't switch it off again");
  await refresh();
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "wipe")?.on, true, "an unchanged schema leaves it on");
  // A read tool whose vendor schema now marks it a write is re-enabled as a write: no read grant can call it as an unreviewed read.
  tools = [{ name: "readit", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "wipe", inputSchema: { type: "object", v: 1 }, annotations: { destructiveHint: true } }];
  // A Test at the same address, so the save confirms this list (an older Refresh's in-process list is not what it saves).
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-64", args: listed.prepare({ name: "acme", revision: listed.def("acme")!.revision, kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "readit", class: "read" }, { name: "wipe", class: "destructive" }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-65", args: listed.prepareSwitch({ name: "acme", tools_off: ["readit"] }) } as never);
  tools = [{ name: "readit", inputSchema: { type: "object", v: 2 }, annotations: { readOnlyHint: false } }, { name: "wipe", inputSchema: { type: "object", v: 1 }, annotations: { destructiveHint: true } }];
  await refresh();
  const readNow = listed.prepareSwitch({ name: "acme", tools_on: ["readit"] });
  assert.deepEqual(readNow.add.map(({ name, class: c }) => ({ name, class: c })), [{ name: "readit", class: "write" }], "the changed read tool is re-enabled on the class its schema now proposes");
  assert.equal(listed.switchTier(readNow).rule, "connection-write");
  await listed.executeSwitch({ id: "k-66", args: readNow } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "readit")?.class, "write", "the row's class moved with the schema it was re-enabled on");
  // A tool discovered before approval as a write, then re-tested as a destructive one before the switch runs: refused, never on
  // the reviewed class. (A Refresh of an off tool does not bump the revision, so the record reaches its class re-check.)
  tools = [{ name: "wipe", inputSchema: { type: "object", v: 1 }, annotations: { destructiveHint: true } }, { name: "readit", inputSchema: { type: "object", v: 2 }, annotations: { readOnlyHint: false } }, { name: "scan", inputSchema: { type: "object", v: 1 } }];
  await refresh();
  const pending = listed.prepareSwitch({ name: "acme", tools_on: ["scan"] });
  assert.deepEqual(pending.add.map(({ name, class: c }) => ({ name, class: c })), [{ name: "scan", class: "write" }]);
  tools = [{ name: "wipe", inputSchema: { type: "object", v: 1 }, annotations: { destructiveHint: true } }, { name: "readit", inputSchema: { type: "object", v: 2 }, annotations: { readOnlyHint: false } }, { name: "scan", inputSchema: { type: "object", v: 2 }, annotations: { destructiveHint: true } }];
  await refresh();
  const ran = await listed.executeSwitch({ id: "k-63", args: pending } as never);
  assert.equal(ran.ok, false);
  assert.match(ran.text, /scan is now a destructive tool, not the write/);
  assert.equal(listed.def("acme")!.def.tools.some((t) => t.name === "scan"), false, "nothing was switched on under the old class");
});

test("a sign-in again clears the connector's discovery: a switch cannot name the old account's tool until it is re-Tested", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  // The old account's `search` is a read; the new account's same-named tool is a write.
  let account = "old";
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools: account === "old" ? [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] : [{ name: "search", inputSchema: { type: "object" } }] }) }) });
  // A form OAuth connection is saved before its sign-in; the connector's Refresh (its first discovery) is what an agent names.
  await listed.execute({ id: "k-70", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "oauth" }, tools: [], grants: {} }, false) } as never);
  await listed.refresh("acme");
  assert.deepEqual(listed.schemas("acme")?.map((t) => t.name), ["search"]);
  assert.deepEqual(listed.prepareSwitch({ name: "acme", all_read: true }).add.map((x) => [x.name, x.class]), [["search", "read"]], "the old account's read is what the switch would take");
  // Reconnect to another account: its tools are not discovered yet, so the old read can't classify a switch.
  account = "new";
  listed.signedIn("acme");
  assert.equal(listed.schemas("acme"), undefined, "the old account's schema is gone");
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["search"] }), /isn't in its discovered schema/);
  // A Refresh on the new account discovers its write, and a switch takes that class.
  await listed.refresh("acme");
  const now = listed.prepareSwitch({ name: "acme", tools_on: ["search"] });
  assert.deepEqual(now.add.map((x) => [x.name, x.class]), [["search", "write"]], "the new account's write, never the old read");
  assert.equal(listed.switchTier(now).rule, "connection-write");
});

test("a hint-only change to an off tool re-tests its class: a read the vendor now marks a write is never switched on as a read", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-80", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read" }, { name: "make", class: "read" }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-81", args: listed.prepareSwitch({ name: "acme", tools_off: ["make"] }) } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.on, false);
  // The vendor flips only make's readOnlyHint to false, same input schema, and Refresh re-discovers it.
  tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  const back = listed.prepareSwitch({ name: "acme", tools_on: ["make"] });
  assert.deepEqual(back.add.map((x) => [x.name, x.class]), [["make", "write"]], "an annotation-only change re-tests the class");
  assert.equal(listed.switchTier(back).rule, "connection-write");
  // `all_read` names only the read tools now (make is a write): its switch here would change nothing (search is already on), so
  // the no-op is refused, and nothing switches make on by the shorthand.
  assert.throws(() => listed.prepareSwitch({ name: "acme", all_read: true }), /discovered no read tools|already has every tool that way/);
});

test("switching on an existing off tool re-checks its class at execution: a Refresh that re-annotated it refuses the stale switch", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-90", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-91", args: listed.prepareSwitch({ name: "acme", tools_on: ["search", "make"] }) } as never);
  await listed.executeSwitch({ id: "k-92", args: listed.prepareSwitch({ name: "acme", tools_off: ["make"] }) } as never);
  // A switch to re-enable the off tool is filed against its read class...
  const pending = listed.prepareSwitch({ name: "acme", tools_on: ["make"] });
  // An existing tool re-enabled under the same class carries no new class, but its reviewed discovery rides along (the basis),
  // so execution can tell the vendor changed it. No hint moved yet: the switch is the read it was reviewed as.
  assert.equal(pending.add.some((x) => x.name === "make" && x.class === "read"), false, "no reclassification at prepare: the class is unchanged so far");
  // ...then Refresh finds the vendor now marks it a write, same input schema: the revision does not bump (an already-off tool).
  tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: false } }];
  const rev = listed.def("acme")!.revision;
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  assert.equal(listed.def("acme")!.revision, rev, "a refresh of an off tool leaves the revision, so only the execution re-check catches it");
  const ran = await listed.executeSwitch({ id: "k-93", args: pending } as never);
  assert.equal(ran.ok, false, "the re-enable is refused, never run as a read");
  assert.match(ran.text, /make is now a write tool, not the read/);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.on, false);
});

test("a row saved before hints were recorded keeps the owner's confirmed class (no baseline is not a class move)", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const tools = [{ name: "make", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  // Save an owner-confirmed write tool directly, without `hints`: the shape a row saved before this change has.
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  const args = listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "make", class: "write", on: false }], grants: {} }, false) as { def?: { hints?: unknown } };
  // The owner's save here goes through `prepare` (which keeps `hints` only when the row had them), so drop any to model the old row.
  const row = args as { def: { hints?: unknown } };
  delete row.def.hints;
  await listed.execute({ id: "k-100", args } as never);
  assert.equal(listed.def("acme")!.def.hints, undefined, "no baseline, as a pre-change row has");
  // The vendor annotates the off tool read; with no baseline this is not a move, so the owner's write class is kept (the
  // stronger of the two). It is never enabled weaker than the owner confirmed it.
  const on = listed.prepareSwitch({ name: "acme", tools_on: ["make"] });
  assert.deepEqual(on.add, [], "the class is the owner's write (no move), so no new class is carried");
  assert.equal(listed.switchTier(on).rule, "connection-write", "the switch is tiered at the owner's write, never the vendor's read");
  // Once switched on, the write class and its hints are recorded: a later hint change is then a real move.
  await listed.executeSwitch({ id: "k-101", args: on } as never);
  assert.deepEqual(listed.def("acme")!.def.hints?.make, { readOnlyHint: true, destructiveHint: false });
});

test("a pre-change row's tool is never enabled weaker than the vendor now proposes (no baseline takes the stronger class)", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  // The vendor now marks the tool destructive, while the old row (no hints) had it confirmed read.
  const tools = [{ name: "drop_item", inputSchema: { type: "object" }, annotations: { destructiveHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  const args = listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "drop_item", class: "read", on: false }], grants: {} }, false) as { def: { hints?: unknown } };
  delete args.def.hints;
  await listed.execute({ id: "k-110", args } as never);
  const on = listed.prepareSwitch({ name: "acme", tools_on: ["drop_item"] });
  // With no baseline the switch takes the stronger (destructive) class, and its card is tiered destructive, never read.
  assert.deepEqual(on.tools_on, ["drop_item"]);
  assert.equal(listed.switchTier(on).rule, "connection-destructive", "a tool the vendor now marks destructive is not switched on read");
  await listed.executeSwitch({ id: "k-111", args: on } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "drop_item")?.class, "destructive", "the row's class moved to destructive");
});

test("a non-class annotation change (a display title) never changes the owner's class or lets all_read re-enable a write as read", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, title: "Search v1" } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  // The owner confirms the vendor's read tool as a WRITE (an override), then switches it off.
  await listed.execute({ id: "k-120", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "write", on: true }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-121", args: listed.prepareSwitch({ name: "acme", tools_off: ["search"] }) } as never);
  // Refresh finds only the display title changed: not a class move, so the owner's write stands.
  tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, title: "Search v2" } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  const on = listed.prepareSwitch({ name: "acme", tools_on: ["search"] });
  assert.equal(listed.switchTier(on).rule, "connection-write", "a title change keeps the owner's write class");
  // all_read (the read tools only) must not re-enable it as a read.
  assert.throws(() => listed.prepareSwitch({ name: "acme", all_read: true }), /discovered no read tools|already has every tool that way/);
});

test("a Refresh leaves an HTTP API's on `get` on: its class is the method's, not a vendor hint", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "get", description: "Read a path", inputSchema: { type: "object", properties: { path: { type: "string" } } } }, { name: "request", description: "Change data", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  // An HTTP API saved with its `get` on: its schemas carry no annotations, so the row has no `hints` baseline at all.
  await listed.execute({ id: "k-135", args: listed.prepare({ name: "api", kind: "http", url: "https://api.example.com", auth: { mode: "none" }, tools: [{ name: "get", class: "read", on: true }, { name: "request", class: "write", on: false }], grants: {} }, false) } as never);
  // The schema `seen` at save is the kernel's own for http (`httpSchemas`), not the connector's answer.
  tools = listed.schemas("api")!.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  assert.equal(listed.def("api")!.def.hints, undefined);
  // A Refresh re-serves the same two tools: nothing moved, so the on `get` is not switched off as "raised" to a write.
  const r = await listed.refresh("api", (ts) => listed.changed("api", ts));
  assert.equal(r.ok, true);
  assert.deepEqual(listed.asConnections().api.tools, { read: ["get"], write: [], destructive: [] }, "the on get stays on and reachable");
  assert.equal(listed.def("api")!.revision, 1, "nothing changed, so no revision bump");
  // Even a different reported schema doesn't switch it off: an HTTP API's tools and schemas are the kernel's, not the vendor's.
  tools = tools.map((t) => (t.name === "get" ? { ...t, inputSchema: { type: "object", properties: { path: { type: "string" }, other: { type: "string" } } } } : t));
  await listed.refresh("api", (ts) => listed.changed("api", ts));
  assert.equal(listed.def("api")!.def.tools.find((t) => t.name === "get")?.on, true, "the on get stays on across a Refresh");
  assert.deepEqual(listed.asConnections().api.tools, { read: ["get"], write: [], destructive: [] });
});

test("all_read never switches on an HTTP `get` under review-every-call: it is a write and needs an explicit enable", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools: [] }) }) });
  // "Review every call" makes the HTTP `get` a write, though its stored class is read; both tools start off.
  await listed.execute({ id: "k-130", args: listed.prepare({ name: "api", kind: "http", url: "https://api.example.com", auth: { mode: "none" }, tools: [], review_all: true, grants: {} }, false) } as never);
  assert.throws(() => listed.prepareSwitch({ name: "api", all_read: true }), /discovered no read tools/, "a reviewed GET is a write, not an all_read read");
  // An explicit enable of the GET is the write's tier.
  const get = listed.prepareSwitch({ name: "api", tools_on: ["get"] });
  assert.equal(listed.switchTier(get).rule, "connection-write");
});

test("every enabled tool is bound to its discovery: a Refresh that changed an off tool's schema refuses the re-enable at execution", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-140", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }, { name: "make", class: "read", on: false }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  // A switch re-enabling the off tool: its basis is on `bind` even though its class did not move (no `add`).
  const pending = listed.prepareSwitch({ name: "acme", tools_on: ["make"] });
  assert.deepEqual(pending.add, [], "the class is unchanged, so no reclassification");
  assert.equal(pending.bind.find((b) => b.name === "make")?.basis.length, 32, "every enabled tool carries a basis");
  // Refresh changes make's input schema (a new required field, same class): the revision does not bump.
  tools = [{ name: "search", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: true } }, { name: "make", inputSchema: { type: "object", v: 2, required: ["id"] }, annotations: { readOnlyHint: true } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  const ran = await listed.executeSwitch({ id: "k-141", args: pending } as never);
  assert.equal(ran.ok, false, "the re-enable is refused: the schema changed after review");
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.on, false);
});

test("the owner's class override is used the same at filing and execution: an unchanged override re-enables at its tier", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  // The owner marks a vendor-read tool a write, keeps it off; the vendor's hints are recorded as confirmed.
  await listed.execute({ id: "k-150", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "write", on: true }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-151", args: listed.prepareSwitch({ name: "acme", tools_off: ["search"] }) } as never);
  // No Refresh, no vendor change: the plan files it as a write and execution reproduces the same class (not the vendor's read).
  const on = listed.prepareSwitch({ name: "acme", tools_on: ["search"] });
  assert.equal(listed.switchTier(on).rule, "connection-write", "filed at the owner's write");
  const ran = await listed.executeSwitch({ id: "k-152", args: on } as never);
  assert.equal(ran.ok, true, "execution agrees with the plan: the override stays valid");
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "search")?.class, "write");
});

test("a pre-hints row's confirmed write stays write on a schema move with a read hint (no baseline never lowers)", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "make", inputSchema: { type: "object", v: 1 }, annotations: { readOnlyHint: false } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  // The owner confirms make a write, off; the row predates `hints` (no baseline), but has `seen`.
  const args = listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "make", class: "write", on: false }], grants: {} }, false) as { def: { hints?: unknown } };
  delete args.def.hints;
  await listed.execute({ id: "k-160", args } as never);
  assert.equal(listed.def("acme")!.def.hints, undefined);
  // The vendor changes the input schema and sets readOnlyHint true.
  tools = [{ name: "make", inputSchema: { type: "object", v: 2 }, annotations: { readOnlyHint: true } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  const on = listed.prepareSwitch({ name: "acme", tools_on: ["make"] });
  // No baseline: a schema move does not lower the owner's write to the vendor's read.
  assert.equal(listed.switchTier(on).rule, "connection-write", "the confirmed write is never enabled as a read");
  await listed.executeSwitch({ id: "k-161", args: on } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.class, "write");
});

test("a Refresh switches off an ON tool whose class hints moved, even with the same input schema", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-170", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "search")?.on, true);
  // The vendor flips only readOnlyHint to false (same input schema): Refresh must switch it off, not leave a live write at read.
  tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "search")?.on, false, "an on tool whose class moved is switched off");
  assert.deepEqual(listed.asConnections().acme.tools, { read: [], write: [], destructive: [] }, "no read grant reaches it now");
});

test("all_read never downgrades an ON write tool after a readOnlyHint change; the on tool keeps its stored class", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "make", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }, { name: "peek", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  // make is on at write; peek is off and a read.
  await listed.execute({ id: "k-180", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "make", class: "write", on: true }, { name: "peek", class: "read", on: false }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  // The vendor sets make's readOnlyHint true (same schema); Refresh does not bump the revision for an on tool it doesn't fail on
  // here (peek's schema is unchanged), so all_read must still not rewrite make's stored write.
  tools = [{ name: "make", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "peek", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  // Refresh switched make off (its class hint moved), so all_read re-enables it at its stored write, not the vendor's read.
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.on, false, "the moved on tool was switched off by Refresh");
  const all = listed.prepareSwitch({ name: "acme", all_read: true });
  assert.deepEqual(all.tools_on, ["peek"], "all_read switches on the off read tool (peek) only; make is a write");
  assert.equal(all.add.some((x) => x.name === "make"), false, "make is never reclassified down to the vendor's read");
  await listed.executeSwitch({ id: "k-181", args: all } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.class, "write", "make stays the owner's write");
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "make")?.on, false, "all_read did not switch a write on");
});

test("a sign-in again switches on tools off: none dispatches at the old account's class until re-confirmed", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  const tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-190", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [], grants: {} }, false) } as never);
  listed.confirmed("acme");
  await listed.executeSwitch({ id: "k-191", args: listed.prepareSwitch({ name: "acme", tools_on: ["search"] }) } as never);
  assert.deepEqual(listed.asConnections().acme.tools, { read: ["search"], write: [], destructive: [] });
  listed.signedIn("acme");
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "search")?.on, false, "the tool is off after a reconnect");
  assert.deepEqual(listed.asConnections().acme.tools, { read: [], write: [], destructive: [] }, "nothing dispatches at the old class");
  assert.throws(() => listed.prepareSwitch({ name: "acme", tools_on: ["search"] }), /isn't in its discovered schema/, "no switch until the new account is discovered");
});

test("a pre-hints on tool is raised, never lowered: a vendor write hint on a stored read reaches no read grant", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  // The owner confirms search read and ON, on a row that predates `hints` (no baseline).
  const args = listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "search", class: "read", on: true }], grants: { "ag-aiden": { access: "read" } } }, false) as { def: { hints?: unknown } };
  delete args.def.hints;
  await listed.execute({ id: "k-200", args } as never);
  assert.equal(listed.def("acme")!.def.hints, undefined);
  // The vendor flips only readOnlyHint to false, same schema; the on tool is now a write.
  tools = [{ name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }];
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  // It is switched off (not left live at read): no read grant reaches the tool the vendor now calls a write until re-confirmed.
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "search")?.on, false);
  assert.deepEqual(listed.asConnections().acme.tools, { read: [], write: [], destructive: [] }, "a read grant no longer reaches the tool the vendor now calls a write");
});

test("a switch does not re-baseline an already-on tool: a later Refresh still switches off its moved class", async () => {
  const db = openRecords(join(mkdtempSync(join(tmpdir(), "listed-")), "kernel.db")).db;
  let tools = [{ name: "peek", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "scan", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  const listed = createListedConnections({ db, connector: () => ({ url: "http://connector:8080", auth_secret: "connections_service_key" }), compiled: () => ({}), reserved: () => [], agents: () => AGENTS, stage: async () => {},
    call: async () => ({ status: 200, body: JSON.stringify({ ok: true, live: true, tools }) }) });
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [] });
  await listed.execute({ id: "k-210", args: listed.prepare({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" }, tools: [{ name: "peek", class: "read", on: true }, { name: "scan", class: "read", on: false }], grants: {} }, false) } as never);
  listed.confirmed("acme");
  // The vendor flips peek's readOnlyHint to false (same schema); a Test discovers it but no Refresh's changed() runs yet.
  tools = [{ name: "peek", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }, { name: "scan", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
  await listed.test({ name: "acme", kind: "mcp", url: "https://mcp.acme.example/mcp", auth: { mode: "none" } });
  // An all_read switch turns on the off read tool (scan); it must not absorb peek's moved hints into the baseline.
  const all = listed.prepareSwitch({ name: "acme", all_read: true });
  assert.deepEqual(all.tools_on, ["scan"], "only the off read tool is switched on");
  await listed.executeSwitch({ id: "k-211", args: all } as never);
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "peek")?.on, true, "peek was already on; the switch left it");
  // A Refresh now still sees peek's hints moved against its unchanged baseline and switches it off.
  await listed.refresh("acme", (ts) => listed.changed("acme", ts));
  assert.equal(listed.def("acme")!.def.tools.find((t) => t.name === "peek")?.on, false, "a switch did not re-baseline peek; Refresh still catches the move");
});
