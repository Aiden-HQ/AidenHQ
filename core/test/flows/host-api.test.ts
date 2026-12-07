import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { netPolicy } from "../../src/modhost/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { fleetStatus } from "../../src/work/index.ts";
import { fixtures, hostWorld, linux, probe, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";

// A fake vendor on loopback, reachable as vendor.test only on its own port.
const seen: { method: string; path: string; auth: string | null; body: string }[] = [];
let vendor: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  vendor = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/split") {
        // One emoji's UTF-8 bytes sent across two packets.
        const bytes = new TextEncoder().encode("data: caf\u00e9 \u{1F600}\n\n");
        return new Response(new ReadableStream({
          async start(c) {
            c.enqueue(bytes.slice(0, bytes.length - 4));
            await Bun.sleep(50);
            c.enqueue(bytes.slice(bytes.length - 4));
            c.close();
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      seen.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body: await req.text() });
      // A file download: bytes, or a missing file's error naming its path.
      if (url.pathname.startsWith("/file/")) return url.pathname.endsWith("/photo.jpg") ? new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01])) : url.pathname.endsWith("/echo.jpg") ? new Response(url.pathname) : Response.json({ ok: false, path: url.pathname }, { status: 404 });
      return Response.json({ ok: true, path: url.pathname });
    },
  });
});
afterAll(() => vendor.stop(true));
const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });
const at = (path: string) => `http://vendor.test:${vendor.port}${path}`;

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  seen.length = 0;
});
const results = async (r: Promise<unknown>) => {
  const out = await r;
  if (typeof out !== "object" || out === null || !("ok" in out) || !("value" in out) || !Array.isArray(out.value)) throw new Error(`the probe did not answer: ${JSON.stringify(out)}`);
  return out.value;
};
const asVendor = (account = "a") => ({ ref: { bound: { connection: "probe-vendor", account } } });

test("module db is confined to its schema", async () => {
  h = await hostWorld({ net: net() });
  await h.db.owner.pool.query("create schema mod_other; create table mod_other.x (id int)");
  const r = await results(probe(h, [
    { fn: "db.query", args: { sql: "select * from core.tasks" } },
    { fn: "db.query", args: { sql: "select * from mod_other.x" } },
    { fn: "db.query", args: { sql: "insert into notes (id, body) values (1, 'mine') returning body" } },
    { fn: "db.query", args: { sql: "select 1; select 2" } },
    { fn: "db.query", args: { sql: "insert into aidenhq_migrations (file, sha256) values ('9999.sql', 'x')" } },
  ]));
  // The runtime login can't mark a migration applied: the ledger is the kernel's.
  expect(r[4]).toEqual({ error: expect.stringContaining("permission denied") });
  // Only the host ends a transaction it manages.
  const sneaky = ["/* a */ commit", "/* a /* nested */ b */ -- line\n commit", "set /* x */ role postgres"];
  expect(await results(probe(h, sneaky.map((sql) => ({ fn: "db.query", args: { sql } }))))).toEqual(sneaky.map(() => ({ error: "transactions are the host's: use db.tx" })));
  expect(r[0]).toEqual({ error: expect.stringContaining("permission denied") });
  expect(r[1]).toEqual({ error: expect.stringContaining("permission denied") });
  expect(r[2]).toEqual({ ok: { rows: [{ body: "mine" }], rowCount: 1 } });
  expect(r[3]).toEqual({ error: expect.stringContaining("multiple commands") });
  // The statement is cancelled by the database at the call's deadline, never left running past it.
  const started = Date.now();
  expect(await probe(h, [{ fn: "db.query", args: { sql: "select pg_sleep(30)" } }], { deadlineMs: 2_000 })).toMatchObject({ error: "timeout" });
  await until("the statement to be cancelled", async () => (await h?.db.owner.pool.query("select 1 from pg_stat_activity where query like 'select pg_sleep(30)%' and state = 'active'"))?.rowCount === 0, 1_500);
  expect(Date.now() - started).toBeLessThan(3_500);
}, 30_000);

test("module login cannot leave its schema", async () => {
  const local = mkdtempSync(join(tmpdir(), "ahq-local-"));
  for (const [name, sql] of [["evil-commit", "create table z (); commit; create table w ();"], ["evil-core", "create table core.x ();"], ["evil-role", "set role postgres; create table core.y ();"]] as const) {
    mkdirSync(join(local, name, "migrations"), { recursive: true });
    writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: Evil\ndescription: A module whose migration reaches outside its schema.\nmigrations: true\n`);
    writeFileSync(join(local, name, "migrations", "0001.sql"), sql);
  }
  // A broken link among the modules is refused on its own; the rest still load.
  symlinkSync(join(local, "moved-away"), join(local, "gone"));
  h = await hostWorld({ dirs: { local }, net: net() });
  expect(await h.q("select state, why from core.modules where name = 'gone'")).toEqual([{ state: "refused", why: "the module root is not a plain folder" }]);
  const rows = await h.q("select name, state, why from core.modules where name like 'evil-%' order by name");
  expect(rows.map((r) => [r.name, r.state])).toEqual([["evil-commit", "refused"], ["evil-core", "refused"], ["evil-role", "refused"]]);
  // A file's own COMMIT can't persist its changes apart from its ledger row.
  expect(String(rows[0]?.why)).toContain("transaction commands");
  expect(await h.q("select 1 from pg_tables where tablename in ('z', 'w') and schemaname like 'mod_%'")).toEqual([]);
  expect(String(rows[1]?.why)).toContain("permission denied");
  expect(String(rows[2]?.why)).toContain("permission denied");
  expect(await h.q("select 1 from pg_tables where schemaname = 'core' and tablename in ('x', 'y')")).toEqual([]);
}, 30_000);

test("vendor write credential never leaves through module http", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor-token-a" } } });
  const r = await results(probe(h, [
    { fn: "http.fetch", args: { url: at("/api/messages"), method: "POST", body: "{}", credential: true } },
    { fn: "http.fetch", args: { url: at("/search"), method: "POST", body: '{"q":"x"}', credential: true } },
    { fn: "http.fetch", args: { url: at("/api/items/1"), method: "DELETE", credential: true } },
  ], asVendor()));
  expect(r[0]).toEqual({ error: expect.stringContaining("is a write: plan it") });
  expect(r[1]).toMatchObject({ ok: { status: 200, body: expect.stringContaining("/search") } });
  expect(JSON.stringify(r[1])).not.toContain("vendor-token-a");
  expect(r[2]).toEqual({ error: expect.stringContaining("is a write: plan it") });
  expect(seen).toEqual([{ method: "POST", path: "/search", auth: "Bearer vendor-token-a", body: '{"q":"x"}' }]);
}, 30_000);

test("a path-token read gets its token in the path's slot, never in the worker's sight", async () => {
  const local = mkdtempSync(join(tmpdir(), "ahq-tok-"));
  mkdirSync(join(local, "tok", "src"), { recursive: true });
  writeFileSync(join(local, "tok", "manifest.yaml"), `protocol: 2
name: tok
title: tok
description: A path-token connection.
worker: { entry: src/main.ts }
connections:
  tokened:
    transport: { kind: http, base: "https://vendor.test", auth: { path_token: tok_token, reads: [getMe, answerCallbackQuery], read_queries: { answerCallbackQuery: [callback_query_id] } } }
    tools: { read: [get] }
`);
  writeFileSync(join(local, "tok", "src", "main.ts"), `export default { tools: { tokened: { get: async (a, ctx) => { try { return { ok: await ctx.http.fetch({ url: a.url, credential: true }) }; } catch (e) { return { error: String(e?.message ?? e) }; } } } } };`);
  h = await hostWorld({ dirs: { local }, net: net(), pathTokens: { "tokened/default": "123:secret-token" } });
  const get = async (url: string) => {
    const r = await (h as HostWorld).host.workers.invoke("tok", "tool:tokened.get", { url }, 10_000, { bound: { connection: "tokened", account: "default" } });
    if (!("ok" in r)) throw new Error(`the tool did not answer: ${JSON.stringify(r)}`);
    return r.value;
  };
  // The vendor sees the token in the path; the answer echoing that path comes back redacted.
  expect(await get(at("/bot<token>/getMe"))).toMatchObject({ ok: { status: 200, body: expect.stringContaining("/bot<redacted>/getMe") } });
  expect(seen.map((x) => x.path)).toEqual(["/bot123:secret-token/getMe"]);
  // A request naming no slot, or a method not declared a read (a token API may act on a GET), carries no token.
  expect(await get(at("/getMe"))).toEqual({ error: expect.stringContaining("names its token once") });
  expect(await get(at("/bot<token>/sendMessage?text=hi"))).toEqual({ error: expect.stringContaining("declares no read /sendMessage") });
  expect(seen.length).toBe(1);
  // A read that lists its query parameters sends no others: a bare acknowledgement carries no text for anyone.
  expect(await get(at("/bot<token>/answerCallbackQuery?callback_query_id=abc&text=hello"))).toEqual({ error: expect.stringContaining("sends only callback_query_id") });
  expect(seen.length).toBe(1);
  expect(await get(at("/bot<token>/answerCallbackQuery?callback_query_id=abc"))).toMatchObject({ ok: { status: 200 } });
  expect(seen.length).toBe(2);
  seen.length = 1;
  // A third-party module's declared read isn't trusted with the token (its code runs only in the Linux sandbox).
  if (linux) {
    await h.close();
    h = await hostWorld({ dirs: { thirdParty: [join(local, "tok")] }, net: net(), pathTokens: { "tokened/default": "123:secret-token" } });
    expect(await get(at("/bot<token>/getMe"))).toEqual({ error: expect.stringContaining("third-party module's token calls are planned") });
    expect(seen.length).toBe(1);
  }
}, 30_000);

test("a path-token connection that declares files downloads a plain file path in bytes, never the token", async () => {
  const local = mkdtempSync(join(tmpdir(), "ahq-tokf-"));
  const make = (name: string, files: boolean) => {
    mkdirSync(join(local, name, "src"), { recursive: true });
    writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2
name: ${name}
title: ${name}
description: A path-token connection.
worker: { entry: src/main.ts }
connections:
  ${name}_c:
    transport: { kind: http, base: "https://vendor.test", auth: { path_token: tok_token, reads: [getFile]${files ? ", files: true" : ""} } }
    tools: { read: [get] }
`);
    writeFileSync(join(local, name, "src", "main.ts"), `export default { tools: { ${name}_c: { get: async (a, ctx) => { try { return { ok: await ctx.http.fetch({ url: a.url, credential: true, answer: a.answer, ...(a.range ? { headers: { range: "bytes=0-1" } } : {}) }) }; } catch (e) { return { error: String(e?.message ?? e) }; } } } } };`);
  };
  make("tokf", true);
  make("tokn", false);
  h = await hostWorld({ dirs: { local }, net: net(), pathTokens: { "tokf_c/default": "123:secret-token", "tokn_c/default": "123:secret-token" } });
  const get = async (module: string, url: string, answer?: string) => {
    const r = await (h as HostWorld).host.workers.invoke(module, `tool:${module}_c.get`, { url, ...(answer ? { answer } : {}) }, 10_000, { bound: { connection: `${module}_c`, account: "default" } });
    if (!("ok" in r)) throw new Error(`the tool did not answer: ${JSON.stringify(r)}`);
    return r.value;
  };
  // The file comes in bytes; the vendor saw the token in the path, the worker never does.
  expect(await get("tokf", at("/file/bot<token>/photos/photo.jpg"), "base64")).toMatchObject({ ok: { status: 200, body: "", body_base64: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]).toString("base64") } });
  expect(seen.map((x) => x.path)).toEqual(["/file/bot123:secret-token/photos/photo.jpg"]);
  // An error answer is text, redacted; a file answer that would carry the token is refused.
  const missing = await get("tokf", at("/file/bot<token>/photos/missing.jpg"), "base64");
  expect(missing).toMatchObject({ ok: { status: 404, body: expect.stringContaining("/file/bot<redacted>/photos/missing.jpg") } });
  expect(JSON.stringify(missing)).not.toContain("secret-token");
  expect(await get("tokf", at("/file/bot<token>/photos/echo.jpg"), "base64")).toEqual({ error: expect.stringContaining("carries the connection's token") });
  const before = seen.length;
  // No files declared, a path that climbs out of the file prefix (onto a method), an encoded slash under the file prefix, a read under another prefix, and bytes
  // from a read: all refused before anything is sent.
  expect(await get("tokn", at("/file/bot<token>/photos/photo.jpg"), "base64")).toEqual({ error: expect.stringContaining("declares no file downloads") });
  expect(await get("tokf", at("/file/../bot<token>/sendMessage"))).toEqual({ error: expect.stringContaining("declares no read /sendMessage") });
  expect(await get("tokf", at("/file/bot<token>/a%2Fb"))).toEqual({ error: expect.stringContaining("not a plain file path") });
  expect(await get("tokf", at("/x/bot<token>/getFile"))).toEqual({ error: expect.stringContaining("declares no read") });
  expect(await get("tokf", at("/bot<token>/getFile?file_id=1"), "base64")).toEqual({ error: expect.stringContaining("only a file download answers in bytes") });
  // Part of an answer could carry part of the token: a token request is answered whole.
  const ranged = await (h as HostWorld).host.workers.invoke("tokf", "tool:tokf_c.get", { url: at("/file/bot<token>/photos/photo.jpg"), answer: "base64", range: true }, 10_000, { bound: { connection: "tokf_c", account: "default" } });
  expect("ok" in ranged ? ranged.value : ranged).toEqual({ error: expect.stringContaining("asks for the whole answer") });
  expect(seen.length).toBe(before);
}, 30_000);

test("a source reads another module's tool only when that module computes here, and stages files only as its own source", async () => {
  const local = mkdtempSync(join(tmpdir(), "ahq-local-"));
  const mod = (name: string, manifest: string, main: string) => {
    mkdirSync(join(local, name, "src"), { recursive: true });
    writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nworker: { entry: src/main.ts }\n${manifest}`);
    writeFileSync(join(local, name, "src", "main.ts"), main);
  };
  // Runs the host calls it is given as its own source, and answers its source declaration.
  mod("hearer", "connections:\n  hearer:\n    transport: { kind: worker }\n    tools: { read: [look] }\nsources:\n  heard: { connection: hearer }\ncalls:\n  calc: [add]\n  leaky: [peek]\n  gone: [any]\n  plain: [peek]\n", `const isMap = (v) => typeof v === "object" && v !== null;
export default { tools: { hearer: { look: () => "looked" } }, ops: { source: async (rest, input, ctx) => {
  if (rest.endsWith(".decl")) return { decl: { name: "heard", tables: [], cursor: "token", historyDays: 0, everyMs: 0 }, listen: true };
  const out = [];
  for (const s of (isMap(input) && Array.isArray(input.steps) ? input.steps : [])) { try { out.push({ ok: await ctx.host(s.fn, s.args) }); } catch (e) { out.push({ error: String(e?.message ?? e) }); } }
  return out;
} } };`);
  mod("calc", "connections:\n  calc:\n    transport: { kind: worker }\n    compute: true\n    tools: { read: [add, other] }\n", `export default { tools: { calc: { add: (a) => ({ sum: a.x + a.y }), other: () => "other" } } };`);
  mod("leaky", "http:\n  hosts: [vendor.test]\nconnections:\n  leaky:\n    transport: { kind: worker }\n    compute: true\n    tools: { read: [peek] }\n", `export default { tools: { leaky: { peek: () => "peeked" } } };`);
  mod("plain", "connections:\n  plain:\n    transport: { kind: worker }\n    tools: { read: [peek] }\n", `export default { tools: { plain: { peek: () => "peeked" } } };`);
  h = await hostWorld({ dirs: { local }, net: net() });
  const steps = (list: { fn: string; args: unknown }[], bound = true) =>
    results((h as HostWorld).host.workers.invoke("hearer", "source:heard.fetch", { steps: list }, 10_000, bound ? { bound: { connection: "hearer", account: "default" } } : {}));
  const call = (connection: string, tool: string, args: unknown = {}) => ({ fn: "tools.call", args: { connection, tool, args } });
  const r = await steps([call("calc", "add", { x: 2, y: 3 }), call("calc", "other"), call("leaky", "peek"), call("gone", "any"), call("plain", "peek")]);
  // A tool its calls list, on a module that only computes here: read as the module itself.
  expect(r[0]).toEqual({ ok: { kind: "ok", result: { sum: 5 } } });
  // A tool its calls don't list, or a module that could pass its input on (it reaches the network): refused.
  expect(r[1]).toEqual({ error: expect.stringContaining("a source reads only the connection its invocation is bound to") });
  expect(r[2]).toEqual({ error: expect.stringContaining("a source reads only the connection its invocation is bound to") });
  // A connection that doesn't declare it only computes: refused.
  expect(r[4]).toEqual({ error: expect.stringContaining("a source reads only the connection its invocation is bound to") });
  // A module that isn't loaded (Voice notes off): nothing to read, said so.
  expect(r[3]).toEqual({ ok: { kind: "refused", code: "unavailable", why: expect.any(String) } });
  // Its own source run stages a file under its key (a key staged again replaces it); anything else may not.
  const stage = (data: string) => ({ fn: "files.stage", args: { key: "message:7:0", name: "photo-7.jpg", mime: "image/jpeg", data_base64: data } });
  expect(await steps([stage(Buffer.from("one").toString("base64")), stage(Buffer.from("two").toString("base64"))])).toEqual([{ ok: { key: "message:7:0" } }, { ok: { key: "message:7:0" } }]);
  expect(await h.q("select module, key, name, convert_from(bytes, 'UTF8') as text from core.staged_files")).toEqual([{ module: "hearer", key: "message:7:0", name: "photo-7.jpg", text: "two" }]);
  expect(await steps([stage(Buffer.from("x").toString("base64"))], false)).toEqual([{ error: expect.stringContaining("only a module's own bound source run stages a file") }]);
  // The keys of check inputs (`checks.input`) are the kernel's alone.
  expect(await steps([{ fn: "files.stage", args: { key: "check-input:" + "a".repeat(64), name: "x", mime: "text/plain", data_base64: "eA==" } }])).toEqual([{ error: expect.stringContaining("check input") }]);
  expect(await steps([stage(Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"))])).toEqual([{ error: expect.stringContaining("a staged file is 1 byte to") }]);
}, 60_000);

test("credentials follow the invocation", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer a" }, "probe-vendor/b": { authorization: "Bearer b" } } });
  const r = await results(probe(h, [
    { fn: "http.fetch", args: { url: at("/api/items"), credential: true } },
    { fn: "http.fetch", args: { url: at("/api/items"), credential: true, account: "b" } },
    { fn: "http.fetch", args: { url: `http://elsewhere.test:${vendor.port}/x`, credential: true } },
    { fn: "http.fetch", args: { url: at("/api/items"), credential: true, headers: { Authorization: "Bearer forged" } } },
  ], asVendor("a")));
  expect(r[0]).toMatchObject({ ok: { status: 200 } });
  expect(r[1]).toEqual({ error: expect.stringContaining("bad arguments") });
  expect(r[2]).toEqual({ error: expect.stringContaining("is not an https origin of connection probe-vendor") });
  expect(r[3]).toEqual({ error: expect.stringContaining("is the kernel's to set") });
  // A response preference and a stream resume point ride on a credentialed read (Graph's Prefer, an SSE Last-Event-ID).
  const prefer = await results(probe(h, [{ fn: "http.fetch", args: { url: at("/api/items"), credential: true, headers: { Prefer: 'IdType="ImmutableId"', "Last-Event-ID": "e1" } } }], asVendor("a")));
  expect(prefer[0]).toMatchObject({ ok: { status: 200 } });
  // A method-override header never rides on a credential.
  const override = await results(probe(h, [{ fn: "http.fetch", args: { url: at("/search"), method: "POST", body: "{}", credential: true, headers: { "X-HTTP-Method-Override": "DELETE" } } }], asVendor("a")));
  expect(override).toEqual([{ error: "header X-HTTP-Method-Override may not ride on a credentialed request" }]);
  // Another module's connection is refused before the worker runs; a call bound to nothing carries no credential.
  expect(await probe(h, [], { ref: { bound: { connection: "hang", account: "a" } } })).toEqual({ error: "refused", why: "connection hang is not module probe's" });
  const unbound = await h.host.workers.invoke("probe", "tool:probe.run", { steps: [{ fn: "http.fetch", args: { url: at("/api/items"), credential: true } }] }, 5_000);
  expect(unbound).toEqual({ ok: true, value: [{ error: "this call is bound to no connection, so it carries no credential" }] });
  expect(seen.map((s) => s.auth)).toEqual(["Bearer a", "Bearer a"]);
}, 30_000);

test("events name only the bound connection, and a non-attesting one carries no owner", async () => {
  h = await hostWorld({ net: net() });
  const ev = (sourceId: string, extra: Record<string, unknown> = {}) => ({ fn: "events.append", args: { kind: "probe.seen", sourceId, body: {}, externalId: "U1", attestedOwner: true, ...extra } });
  const r = await results(probe(h, [ev("e1"), ev("e2", { connection: "probe-vendor" })]));
  expect(r[0]).toEqual({ ok: { position: expect.any(String) } });
  expect(r[1]).toEqual({ error: "an event names only the call's bound connection" });
  const unbound = await h.host.workers.invoke("probe", "tool:probe.run", { steps: [ev("e3")] }, 5_000);
  expect(unbound).toEqual({ ok: true, value: [{ error: "events come only from a call bound to one of the module's connections" }] });
  const rows = await h.events("probe.seen");
  expect(rows.map((e) => [e.source_id, e.actor])).toEqual([["e1", { kind: "connector", connection: "probe", externalId: "U1", attestedOwner: false }]]);
}, 30_000);

test("graphql reads take only named query documents", async () => {
  h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer a" } } });
  const r = await results(probe(h, [
    { fn: "http.fetch", args: { url: at("/graphql"), graphql: { document: "viewer" }, credential: true } },
    { fn: "http.fetch", args: { url: at("/graphql"), method: "POST", body: '{"query":"mutation { x }"}', credential: true } },
    { fn: "http.fetch", args: { url: at("/graphql"), graphql: { document: "other" }, credential: true } },
  ], asVendor()));
  expect(r[0]).toMatchObject({ ok: { status: 200 } });
  expect(r[1]).toEqual({ error: expect.stringContaining("is a write: plan it") });
  expect(r[2]).toEqual({ error: expect.stringContaining("graphql document other is not declared") });
  expect(seen.map((s) => [s.path, JSON.parse(s.body).query])).toEqual([["/graphql", "query Viewer { viewer { login } }\n"]]);
  // A declared document holding a mutation, a type definition or text that does not parse refuses the module at load.
  const docs: [string, string][] = [
    ["mutation Drop { drop }\n", "holds a mutation"],
    ['query Q { a(note: """ mutation """) }\ntype T { x: Int }\n', "holds a mutation"],
    ["query Q { a\n", "does not parse"],
  ];
  for (const [doc, why] of docs) {
    const local = mkdtempSync(join(tmpdir(), "ahq-gql-"));
    cpSync(join(fixtures, "official", "probe"), join(local, "probe2"), { recursive: true });
    writeFileSync(join(local, "probe2", "graphql", "viewer.graphql"), doc);
    const m = join(local, "probe2", "manifest.yaml");
    writeFileSync(m, (await Bun.file(m).text()).replace("name: probe\n", "name: probe2\n").replace(/^connections:[\s\S]*$/m, ""));
    await h.close();
    h = await hostWorld({ dirs: { local }, net: net() });
    const row = (await h.q("select state, why from core.modules where name = 'probe2'"))[0];
    expect(row).toMatchObject({ state: "refused", why: expect.stringContaining(why) });
  }
}, 60_000);

test("streamed text arrives whole across packets", async () => {
  let text = "";
  await net().request(new URL(at("/split")), { method: "GET", headers: {}, timeoutMs: 5_000, maxBytes: 1_000, onData: (c) => (text += c) });
  expect(text).toBe("data: caf\u00e9 \u{1F600}\n\n");
});

test("private addresses are refused", async () => {
  h = await hostWorld({ net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async (host) => [{ address: host === "169.254.169.254" ? host : "127.0.0.1", family: 4 }] }) });
  const r = await results(probe(h, [
    { fn: "http.fetch", args: { url: "http://169.254.169.254/latest/meta-data" } },
    { fn: "http.fetch", args: { url: `http://vendor.test:${(vendor.port ?? 0) + 1}/` } },
    { fn: "http.fetch", args: { url: at("/ok") } },
  ]));
  expect(r[0]).toEqual({ error: expect.stringContaining("private, local or metadata") });
  expect(r[1]).toEqual({ error: expect.stringContaining("private, local or metadata") });
  expect(r[2]).toMatchObject({ ok: { status: 200 } });
}, 30_000);

test("module calls use an independently granted identity", async () => {
  let sent = 0;
  const executor: Executor = { execute: async () => (sent++, { outcome: "delivered", result: { ok: true } }) };
  h = await hostWorld({ net: net(), executor });
  const call = (tool: string) => ({ fn: "tools.call", args: { connection: "probe", tool, args: { n: 1 } } });
  // An agent of the same key that is not the module's own: a manifest naming it never borrows its grants.
  const other = await h.agent("probe-bot");
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'peek')", [h.ws, other]);
  expect(await results(probe(h, [call("peek")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", why: "agent probe-bot is not module probe's own agent" }) }]);
  await h.db.owner.pool.query("delete from core.grants where agent_id = $1", [other]);
  await h.db.owner.pool.query("delete from core.agents where id = $1", [other]);
  // The module's own agent, as the kernel installs it.
  const bot = await h.agent("probe-bot", false, "probe");
  const grant = (tool: string) => h?.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', $3)", [h.ws, bot, tool]);
  await grant("peek");
  await grant("hidden");
  await grant("guarded");
  await h.db.owner.pool.query("update core.tools set needs_owner = true where workspace_id = $1 and tool = 'guarded'", [h.ws]);
  const r = await results(probe(h, [call("peek"), call("note"), call("guarded"), call("hidden")]));
  expect(r[0]).toEqual({ ok: { kind: "ok", result: { peeked: { n: 1 } } } });
  expect(r[1]).toEqual({ ok: expect.objectContaining({ kind: "refused", code: "not_granted" }) });
  expect(r[2]).toEqual({ ok: expect.objectContaining({ kind: "refused", code: "needs_owner_authority" }) });
  expect(r[3]).toEqual({ error: "probe hidden is not in module probe's calls" });
  // The owner's off switch on a connection holds for every grant on it.
  await h.db.owner.pool.query("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'probe'", [h.ws]);
  expect(await results(probe(h, [call("peek")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", why: "the owner disabled this connection" }) }]);
  await h.db.owner.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'probe'", [h.ws]);
  await grant("note");
  expect(await results(probe(h, [call("note")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", code: "returned_effect" }) }]);
  // A subscriber's returned call effect (phase 4) goes through the write record once, as the module's agent.
  const effect = () => h?.core.writes.moduleWrite(h.ws, { module: "probe", agent: "probe-bot", authority: "external", key: "event-1:note", connection: "probe", tool: "note", args: { n: 1 } });
  expect(await effect()).toEqual({ kind: "ok", result: { ok: true } });
  expect(await effect()).toEqual({ kind: "ok", result: { ok: true } });
  expect(sent).toBe(1);
  // A write the module declares it refuses stays listed but never records or sends, granted or not.
  await grant("forward");
  expect(await h.core.writes.moduleWrite(h.ws, { module: "probe", agent: "probe-bot", authority: "external", key: "event-1:forward", connection: "probe", tool: "forward", args: {} })).toEqual({ kind: "refused", code: "tool_refuses", why: "forwarding is not offered" });
  expect(sent).toBe(1);
  expect(await h.core.writes.ownerWrite(h.ws, { user: h.ownerId, key: "k1", connection: "probe", tool: "forward", args: {} })).toEqual({ kind: "refused", code: "tool_refuses", why: "forwarding is not offered" });
  expect(await h.q("select 1 from core.writes where tool = 'forward'")).toEqual([]);
  // A hook that runs before review may not call tools at all.
  const hook = await h.host.workers.invoke("probe", "hook:args", { steps: [call("peek")] }, 5_000);
  expect(hook).toEqual({ ok: true, value: [{ error: "a hook that runs before review may not call tools" }] });
}, 30_000);

test("a source reads its own connection's read tools as the module, nothing else", async () => {
  h = await hostWorld({ net: net() });
  const call = (connection: string, tool: string) => ({ fn: "tools.call", args: { connection, tool, args: { n: 1 } } });
  // `hidden` is a read tool the module never lists in `calls`, and no agent holds a grant: a source still reads it.
  const r = await results(h.host.workers.invoke("probe", "source:probe.fetch", { steps: [call("probe", "peek"), call("probe", "hidden"), call("probe", "note"), call("thief", "steal"), call("other", "look"), call("probe-vendor", "items")] }, 5_000, { bound: { connection: "probe", account: "default" } }));
  expect(r[0]).toEqual({ ok: { kind: "ok", result: { peeked: { n: 1 } } } });
  expect(r[1]).toEqual({ ok: { kind: "ok", result: "hidden" } });
  for (const i of [2, 3, 5]) expect(r[i]).toEqual({ error: expect.stringContaining("a source reads only the connection its invocation is bound to") });
  // A connection the module's calls list that no loaded module serves: nothing to read.
  expect(r[4]).toEqual({ ok: { kind: "refused", code: "unavailable", why: expect.any(String) } });
}, 30_000);

test("a connection's grants never pass to its next owner", async () => {
  h = await hostWorld({ net: net() });
  const bot = await h.agent("probe-bot");
  const grants = () => h?.q("select tool from core.grants where workspace_id = $1 and connection = 'probe'", [h.ws]);
  await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'peek')", [h.ws, bot]);
  const m = h.host.registry.modules.get("probe");
  if (!m) throw new Error("probe did not load");
  // The owner's own new revision keeps them; a revision without the connection keeps them until the name is taken again.
  expect(await h.host.publish(m)).toEqual({ ok: true });
  expect(await h.host.publish({ ...m, manifest: { ...m.manifest, connections: {} } })).toEqual({ ok: true });
  expect(await grants()).toEqual([{ tool: "peek" }]);
  // Another module publishing the name starts ungranted.
  expect(await h.host.publish({ ...m, name: "usurper", manifest: { ...m.manifest, name: "usurper" } })).toEqual({ ok: true });
  expect(await grants()).toEqual([]);
}, 30_000);

test("secrets are used, never read", async () => {
  h = await hostWorld({ net: net() });
  h.vault.put("secrets/probe/hook_key", "hook-secret-value");
  const r = await results(probe(h, [
    { fn: "secret.header", args: { name: "hook_key" } },
    { fn: "secret.sign", args: { name: "hook_key", alg: "hs256", payload: "v0:1:body" } },
    { fn: "secret.header", args: { name: "agent_token_key" } },
  ]));
  expect(r[0]).toEqual({ ok: { handle: "secret:hook_key" } });
  expect(r[1]).toEqual({ ok: createHmac("sha256", "hook-secret-value").update("v0:1:body").digest("hex") });
  expect(r[2]).toEqual({ error: "secret agent_token_key is not declared by this module" });
  expect(JSON.stringify(r)).not.toContain("hook-secret-value");
}, 30_000);

test("a credential goes only over https to the declared origin", async () => {
  h = await hostWorld({ net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }] }), credentials: { "probe-vendor/a": { authorization: "Bearer a" } } });
  const r = await results(probe(h, [
    { fn: "http.fetch", args: { url: at("/api/items"), credential: true } },
    { fn: "http.fetch", args: { url: `https://vendor.test:8443/api/items`, credential: true } },
  ], asVendor("a")));
  expect(r).toEqual([{ error: expect.stringContaining("is not an https origin") }, { error: expect.stringContaining("is not an https origin") }]);
  expect(seen).toEqual([]);
}, 30_000);

test("a module's notice is recorded once under its key and becomes one owner notice", async () => {
  h = await hostWorld();
  const w = h;
  const agent = await w.agent("notifier");
  await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'run')", [w.ws, agent]);
  // The same notice twice, as a retry would make it (its text changed), then another one: delivery gets what was recorded.
  const notify = (key: string, text: string) => ({ fn: "notify", args: { key, text } });
  let done = false;
  w.bodies.set(agent, async (a) => {
    await a.tool("probe", { connection: "probe", tool: "run", args: { steps: [notify("k1", "Disk is full."), notify("k1", "Disk is nearly full."), notify("k2", "Fixed.")] } });
    done = true;
    return {};
  });
  const task = await w.task(agent);
  await until("the probe's notices", async () => done, 15_000);
  const notices = await w.q("select source_id, body from events.log where kind = 'notice.owner' and task_id = $1 order by position", [task]);
  expect(notices.map((n) => n.body)).toEqual([{ kind: "info", text: "Disk is full." }, { kind: "info", text: "Fixed." }]);
  // The notice intake takes each recorded notice once, under the id the recorder gave it.
  await w.core.notices?.pass();
  const owner = await w.q("select source, text from core.notices where workspace_id = $1 and task_id = $2 order by created_at", [w.ws, task]);
  expect(owner).toEqual([{ source: `probe:notice:${task}:k1`, text: "Disk is full." }, { source: `probe:notice:${task}:k2`, text: "Fixed." }]);
}, 30_000);

// A module that is up but whose own work keeps failing (Ship's every PR pass) is loud: it reaches the fleet's
// settler as `degraded_modules` in fleet_status (the Steward's `module:<name>`), and leaves it when it works again.
test("a module reports itself degraded and recovered, and fleet_status carries it to the settler", async () => {
  h = await hostWorld({ net: net() });
  const degraded = () => h!.tx((w) => fleetStatus(w.tx, w.ws, new Date())).then((s) => s.degraded_modules.items.map((m) => `${m.module}: ${m.detail}`));
  await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "acme/api#7: 3 passes failed, the latest: rate_limited" } }]));
  expect(await degraded()).toEqual(["probe: acme/api#7: 3 passes failed, the latest: rate_limited"]);
  const since = (await h.q("select since from core.module_health where module = 'probe'"))[0]?.since;
  // A repeat keeps when it began.
  await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "still failing" } }]));
  expect(await h.q("select detail, since from core.module_health where module = 'probe'")).toEqual([{ detail: "still failing", since }]);
  await results(probe(h, [{ fn: "module.health", args: { state: "ok" } }]));
  expect(await degraded()).toEqual([]);
});

test("a module that is turned off leaves the degraded list, though its health row stays", async () => {
  h = await hostWorld({ net: net() });
  const degraded = () => h!.tx((w) => fleetStatus(w.tx, w.ws, new Date())).then((s) => s.degraded_modules.items.map((m) => m.module));
  await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "failing" } }]));
  expect(await degraded()).toEqual(["probe"]);
  await h.q("update core.modules set enabled = false where name = 'probe'");
  expect(await degraded()).toEqual([]);
});
