import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { AgentId, AttemptId, TaskId, type ModuleServiceSpec, placement, serviceName } from "../../src/kinds/index.ts";
import { type AppMint, moduleServices, netPolicy, ownServiceUrl } from "../../src/modhost/index.ts";
import type { HostConfig, HostResult, UpdaterClient } from "../../src/settings/index.ts";
import { comment, fleetStatus } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { fakeMcp } from "../fakes/mcp-server.ts";
import { linux } from "../gates.ts";
import { fixtures, hostWorld, type HostWorld, probe } from "../modhost-world.ts";
import { moduleFacts, settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

describe("the host API", () => {
  // A fake vendor on loopback, reachable as vendor.test only on its own port.
  const seen: { method: string; path: string; auth: string | null; body: string }[] = [];
  let vendor: ReturnType<typeof Bun.serve>;
  const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });
  const at = (path: string) => `http://vendor.test:${vendor.port}${path}`;

  // One world with every module this file needs (a test reads its own module or its own rows), and one with a strict policy
  // (no http under a credential, private addresses refused). Each test leaves the state the next one starts from.
  let h: HostWorld;
  let strict: HostWorld;
  let sent = 0;
  const appMints: string[] = [];
  const appMint: AppMint = {
    // The code host's API origin: the fake vendor's, where the App connections' base points.
    get api() {
      return `http://vendor.test:${vendor.port}`;
    },
    token: async (target) => {
      appMints.push(`mint ${target}`);
      return { token: "app-minted-token", app: "12345" };
    },
    forget: (target) => void appMints.push(`forget ${target}`),
  };
  const vendorToken = (a: string) => `Bearer vendor-token-${a}`;
  const credentials = { "probe-vendor/a": { authorization: vendorToken("a") }, "probe-vendor/b": { authorization: vendorToken("b") } };
  const local = mkdtempSync(join(tmpdir(), "ahq-local-"));
  const writeIn = (dir: string, name: string, manifest: string, main: string) => {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: ${name}\ndescription: A test module.\nworker: { entry: src/main.ts }\n${manifest}`);
    writeFileSync(join(dir, name, "src", "main.ts"), main);
  };
  const write = (name: string, manifest: string, main: string) => writeIn(local, name, manifest, main);
  const tokenModule = (name: string, reads: string, files: boolean) => {
    write(name, `connections:\n  ${name}_c:\n    transport: { kind: http, base: "https://vendor.test", auth: { kind: path_token, path_token: tok_token, reads: ${reads}${files ? ", files: true" : ""} } }\n    tools: { read: [get] }\n`,
      `export default { tools: { ${name}_c: { get: async (a, ctx) => { try { return { ok: await ctx.http.fetch({ url: a.url, credential: true, answer: a.answer, ...(a.range ? { headers: { range: "bytes=0-1" } } : {}) }) }; } catch (e) { return { error: String(e?.message ?? e) }; } } } } };`);
  };
  beforeAll(async () => {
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
              await Bun.sleep(50); // sleep: the split is the behaviour under test: the second packet arrives later
              c.enqueue(bytes.slice(bytes.length - 4));
              c.close();
            },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        seen.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization"), body: await req.text() });
        // A file download: bytes, or a missing file's error naming its path.
        if (url.pathname.startsWith("/file/")) return url.pathname.endsWith("/photo.jpg") ? new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01])) : url.pathname.endsWith("/echo.jpg") ? new Response(url.pathname) : Response.json({ ok: false, path: url.pathname }, { status: 404 });
        const auth = req.headers.get("authorization");
        // An App's token is refused where the test says so; the same read as an owner's sign-in answers, echoing the credential.
        if (url.pathname === "/repos/acme/api/issues/1") {
          return auth === "Bearer app-minted-token"
            ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
            : Response.json({ number: 1, saw: auth }, { headers: { "x-debug-auth": auth ?? "" } });
        }
        if (url.pathname === "/repos/acme/api/issues/2") return new Response(JSON.stringify({ message: "API rate limit exceeded for 140.82.112.1" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" } });
        if (url.pathname === "/repos/acme/api/issues/3") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
        if (url.pathname === "/repos/acme/api/issues/4") return new Response(JSON.stringify({ message: "Please slow down." }), { status: 403, headers: { "content-type": "application/json", "retry-after": "30", "x-ratelimit-remaining": "55" } });
        if (url.pathname === "/api/refused") return Response.json({ message: "Forbidden" }, { status: 403 });
        if (url.pathname === "/api/unauthorized") return Response.json({ message: "Bad credentials" }, { status: 401 });
        return Response.json({ ok: true, path: url.pathname });
      },
    });
    // Modules whose migration reaches outside its schema, and a broken link among them (refused on its own; the rest load).
    for (const [name, sql] of [["evil-commit", "create table z (); commit; create table w ();"], ["evil-core", "create table core.x ();"], ["evil-role", "set role postgres; create table core.y ();"]] as const) {
      mkdirSync(join(local, name, "migrations"), { recursive: true });
      writeFileSync(join(local, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: ${name}\ntitle: Evil\ndescription: A module whose migration reaches outside its schema.\nmigrations: true\n`);
      writeFileSync(join(local, name, "migrations", "0001.sql"), sql);
    }
    symlinkSync(join(local, "moved-away"), join(local, "gone"));
    // Path-token connections: one that reads, one that downloads files, one that declares none.
    write("tok", `connections:\n  tokened:\n    transport: { kind: http, base: "https://vendor.test", auth: { kind: path_token, path_token: tok_token, reads: [getMe, answerCallbackQuery], read_queries: { answerCallbackQuery: [callback_query_id] } } }\n    tools: { read: [get] }\n`,
      `export default { tools: { tokened: { get: async (a, ctx) => { try { return { ok: await ctx.http.fetch({ url: a.url, credential: true }) }; } catch (e) { return { error: String(e?.message ?? e) }; } } } } };`);
    tokenModule("tokf", "[getFile]", true);
    tokenModule("tokn", "[getFile]", false);
    // App connections: the fake vendor refuses the App's token where a test asks, and answers the owner's sign-in.
    // Two load from an official-tier dir beside a copy of the probe fixture; `elsewhere` is a local module's App connection whose
    // base is another host than the code host's API.
    const official = mkdtempSync(join(tmpdir(), "ahq-official-"));
    cpSync(join(fixtures, "official", "probe"), join(official, "probe"), { recursive: true });
    const appConnection = (connection: string, only: boolean, host = "vendor.test") =>
      `connections:\n  ${connection}:\n    transport: { kind: http, base: "http://${host}:${vendor.port}", auth: { kind: none } }\n    app:\n      target: /repos/([^/]+/[^/]+)(?:/.*)?\n      routes:\n        - { path: "/repos/[^/]+/[^/]+/issues/[0-9]+", permission: issues }${only ? "\n      only: true" : ""}\n    tools: { read: [get] }\n`;
    const appMain = (connection: string) =>
      `export default { tools: { ${connection}: { get: async (a, ctx) => { try { return { ok: await ctx.http.fetch({ url: a.url, credential: true }) }; } catch (e) { return { error: String(e?.message ?? e) }; } } } } };`;
    writeIn(official, "appread", appConnection("gh", false), appMain("gh"));
    writeIn(official, "apponly", appConnection("ghonly", true), appMain("ghonly"));
    write("elsewhere", appConnection("ghelse", true, "elsewhere.test"), appMain("ghelse"));
    // Sources: one runs the host calls it is given as its own source; the others are what it may read.
    write("hearer", "connections:\n  hearer:\n    transport: { kind: worker }\n    tools: { read: [look] }\nsources:\n  heard: { connection: hearer }\ncalls:\n  tools:\n    calc: [add]\n    leaky: [peek]\n    gone: [any]\n    plain: [peek]\n", `const isMap = (v) => typeof v === "object" && v !== null;
  export default { tools: { hearer: { look: () => "looked" } }, ops: { source: async (rest, input, ctx) => {
    if (rest.endsWith(".decl")) return { decl: { name: "heard", tables: [], cursor: "token", historyDays: 0, everyMs: 0 }, listen: true };
    const out = [];
    for (const s of (isMap(input) && Array.isArray(input.steps) ? input.steps : [])) { try { out.push({ ok: await ctx.host(s.fn, s.args) }); } catch (e) { out.push({ error: String(e?.message ?? e) }); } }
    return out;
  } } };`);
    write("calc", "connections:\n  calc:\n    transport: { kind: worker }\n    compute: true\n    tools: { read: [add, other] }\n", `export default { tools: { calc: { add: (a) => ({ sum: a.x + a.y }), other: () => "other" } } };`);
    write("leaky", "http:\n  hosts: [vendor.test]\nconnections:\n  leaky:\n    transport: { kind: worker }\n    compute: true\n    tools: { read: [peek] }\n", `export default { tools: { leaky: { peek: () => "peeked" } } };`);
    write("plain", "connections:\n  plain:\n    transport: { kind: worker }\n    tools: { read: [peek] }\n", `export default { tools: { plain: { peek: () => "peeked" } } };`);
    // A declared graphql document holding a mutation, a type definition or text that does not parse refuses the module at load.
    const docs: [string, string][] = [
      ["mutation Drop { drop }\n", "holds a mutation"],
      ['query Q { a(note: """ mutation """) }\ntype T { x: Int }\n', "holds a mutation"],
      ["query Q { a\n", "does not parse"],
    ];
    for (const [i, [doc]] of docs.entries()) {
      cpSync(join(fixtures, "official", "probe"), join(local, `probe${i + 2}`), { recursive: true });
      writeFileSync(join(local, `probe${i + 2}`, "graphql", "viewer.graphql"), doc);
      const m = join(local, `probe${i + 2}`, "manifest.yaml");
      writeFileSync(m, (await Bun.file(m).text()).replace("name: probe\n", `name: probe${i + 2}\n`).replace(/^connections:[\s\S]*$/m, ""));
    }
    const executor: Executor = { execute: async () => (sent++, { outcome: "delivered", result: { ok: true } }) };
    h = await hostWorld({
      dirs: { official, local },
      net: net(),
      credentials: { ...credentials, "gh/default": { authorization: "Bearer token-gh" }, "ghonly/default": { authorization: "Bearer token-gh" } },
      mints: { install: appMint },
      executor,
      pathTokens: { "tokened/default": "123:secret-token", "tokf_c/default": "123:secret-token", "tokn_c/default": "123:secret-token" },
    });
    strict = await hostWorld({
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async (host) => [{ address: host === "169.254.169.254" ? host : "127.0.0.1", family: 4 }] }),
      credentials: { "probe-vendor/a": { authorization: vendorToken("a") } },
    });
  }, 90_000);
  afterAll(async () => {
    await h.close();
    await strict?.close();
    vendor?.stop(true);
  });
  const results = async (r: Promise<unknown>) => {
    const out = await r;
    if (typeof out !== "object" || out === null || !("ok" in out) || !("value" in out) || !Array.isArray(out.value)) throw new Error(`the probe did not answer: ${JSON.stringify(out)}`);
    return out.value;
  };
  const asVendor = (account = "a") => ({ ref: { bound: { connection: "probe-vendor", account } } });
  const invokeApp = (world: HostWorld, module: string, connection: string, path: string) =>
    world.host.workers.invoke(module, `tool:${connection}.get`, { url: at(path) }, 10_000, { bound: { connection, account: "default" } });

  beforeEach(() => {
    seen.length = 0;
    appMints.length = 0;
  });
  test("module db is confined to its schema", async () => {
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
    await until("the statement to be cancelled", async () => (await h.db.owner.pool.query("select 1 from pg_stat_activity where query like 'select pg_sleep(30)%' and state = 'active'"))?.rowCount === 0, 1_500);
    expect(Date.now() - started).toBeLessThan(3_500);
  }, 30_000);

  test("module login cannot leave its schema", async () => {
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

  test("an event delivery does database work only: the first other host call is refused and fails the whole call, caught or not", async () => {
    const fetch = { fn: "http.fetch", args: { url: at("/api/items") } };
    const tool = { fn: "tools.call", args: { connection: "probe", tool: "peek", args: {} } };
    const dbOnly = { ref: { dbOnly: true } };
    // The probe catches each refusal and answers; the call still ends db_only, naming the first refused function.
    expect(await probe(h, [{ fn: "db.query", args: { sql: "select 1 as one" } }, fetch, tool], dbOnly)).toEqual({ error: "db_only", why: expect.stringContaining("http.fetch belongs in the module's work pass") });
    expect(await probe(h, [tool], dbOnly)).toEqual({ error: "db_only", why: expect.stringContaining("tools.call belongs in the module's work pass") });
    expect(await results(probe(h, [{ fn: "db.query", args: { sql: "select 1 as one" } }], dbOnly))).toEqual([{ ok: { rows: [{ one: 1 }], rowCount: 1 } }]);
    // Outside an event delivery the same calls run.
    expect(await results(probe(h, [fetch]))).toEqual([{ ok: expect.objectContaining({ status: expect.any(Number) }) }]);
  });
  test("vendor write credential never leaves through module http", async () => {
    const r = await results(probe(h, [
      { fn: "http.fetch", args: { url: at("/api/messages"), method: "POST", body: "{}", credential: true } },
      { fn: "http.fetch", args: { url: at("/search"), method: "POST", body: '{"q":"x"}', credential: true } },
      { fn: "http.fetch", args: { url: at("/api/items/1"), method: "DELETE", credential: true } },
    ], asVendor()));
    expect(r[0]).toEqual({ error: expect.stringContaining("is a write: plan it") });
    expect(r[1]).toMatchObject({ ok: { status: 200, body: expect.stringContaining("/search") } });
    expect(JSON.stringify(r[1])).not.toContain("vendor-token-a");
    expect(r[2]).toEqual({ error: expect.stringContaining("is a write: plan it") });
    expect(seen).toEqual([{ method: "POST", path: "/search", auth: vendorToken("a"), body: '{"q":"x"}' }]);
  }, 30_000);

  test("a path-token read gets its token in the path's slot, never in the worker's sight", async () => {
    const get = async (url: string, world = h) => {
      const r = await world.host.workers.invoke("tok", "tool:tokened.get", { url }, 10_000, { bound: { connection: "tokened", account: "default" } });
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
      const third = await hostWorld({ dirs: { thirdParty: [join(local, "tok")] }, net: net(), pathTokens: { "tokened/default": "123:secret-token" } });
      try {
        expect(await get(at("/bot<token>/getMe"), third)).toEqual({ error: expect.stringContaining("third-party module's token calls are planned") });
      } finally {
        await third.close();
      }
      expect(seen.length).toBe(1);
    }
  }, 30_000);

  test("a path-token connection that declares files downloads a plain file path in bytes, never the token", async () => {
    const get = async (module: string, url: string, answer?: string) => {
      const r = await h.host.workers.invoke(module, `tool:${module}_c.get`, { url, ...(answer ? { answer } : {}) }, 10_000, { bound: { connection: `${module}_c`, account: "default" } });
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
    const ranged = await h.host.workers.invoke("tokf", "tool:tokf_c.get", { url: at("/file/bot<token>/photos/photo.jpg"), answer: "base64", range: true }, 10_000, { bound: { connection: "tokf_c", account: "default" } });
    expect("ok" in ranged ? ranged.value : ranged).toEqual({ error: expect.stringContaining("asks for the whole answer") });
    expect(seen.length).toBe(before);
  }, 30_000);

  test("a source reads another module's tool only when that module computes here, and stages files only as its own source", async () => {
    const steps = (list: { fn: string; args: unknown }[], bound = true) =>
      results(h.host.workers.invoke("hearer", "source:heard.fetch", { steps: list }, 10_000, bound ? { bound: { connection: "hearer", account: "default" } } : {}));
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
    expect(seen.map((s) => s.auth)).toEqual([vendorToken("a"), vendorToken("a")]);
  }, 30_000);

  test("events name only the bound connection, and a non-attesting one carries no owner", async () => {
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
    const rows = await h.q("select name, state, why from core.modules where name like 'probe_' order by name");
    expect(rows.map((r) => [r.name, r.state])).toEqual([["probe2", "refused"], ["probe3", "refused"], ["probe4", "refused"]]);
    expect(rows.map((r) => String(r.why))).toEqual([expect.stringContaining("holds a mutation"), expect.stringContaining("holds a mutation"), expect.stringContaining("does not parse")]);
  }, 60_000);

  test("streamed text arrives whole across packets", async () => {
    let text = "";
    await net().request(new URL(at("/split")), { method: "GET", headers: {}, timeoutMs: 5_000, maxBytes: 1_000, onData: (c) => (text += c) });
    expect(text).toBe("data: caf\u00e9 \u{1F600}\n\n");
  });

  test("private addresses are refused", async () => {
    const r = await results(probe(strict, [
      { fn: "http.fetch", args: { url: "http://169.254.169.254/latest/meta-data" } },
      { fn: "http.fetch", args: { url: `http://vendor.test:${(vendor.port ?? 0) + 1}/` } },
      { fn: "http.fetch", args: { url: at("/ok") } },
    ]));
    expect(r[0]).toEqual({ error: expect.stringContaining("private, local or metadata") });
    expect(r[1]).toEqual({ error: expect.stringContaining("private, local or metadata") });
    expect(r[2]).toMatchObject({ ok: { status: 200 } });
  }, 30_000);

  test("module calls use an independently granted identity", async () => {
    sent = 0;
    const call = (tool: string) => ({ fn: "tools.call", args: { connection: "probe", tool, args: { n: 1 } } });
    // An agent of the same key that is not the module's own: a manifest naming it never borrows its grants.
    const other = await h.agent("probe-bot");
    await h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'peek')", [h.ws, other]);
    expect(await results(probe(h, [call("peek")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", why: "agent probe-bot is not module probe's own agent" }) }]);
    await h.db.owner.pool.query("delete from core.grants where agent_id = $1", [other]);
    await h.db.owner.pool.query("delete from core.agents where id = $1", [other]);
    // The module's own agent, as the kernel installs it.
    const bot = await h.agent("probe-bot", false, "probe");
    const grant = (tool: string) => h.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', $3)", [h.ws, bot, tool]);
    await grant("peek");
    await grant("hidden");
    await grant("guarded");
    await h.db.owner.pool.query("update core.tools set needs_owner = true where workspace_id = $1 and tool = 'guarded'", [h.ws]);
    const r = await results(probe(h, [call("peek"), call("note"), call("guarded"), call("hidden")]));
    expect(r[0]).toEqual({ ok: { kind: "ok", result: { peeked: { n: 1 } } } });
    expect(r[1]).toEqual({ ok: expect.objectContaining({ kind: "refused", code: "not_granted" }) });
    expect(r[2]).toEqual({ ok: expect.objectContaining({ kind: "refused", code: "needs_owner_authority" }) });
    expect(r[3]).toEqual({ error: "probe hidden is not in module probe's calls.tools" });
    // The owner's off switch on a connection holds for every grant on it.
    await h.db.owner.pool.query("update core.connections set status = 'disabled' where workspace_id = $1 and name = 'probe'", [h.ws]);
    expect(await results(probe(h, [call("peek")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", why: "the owner disabled this connection" }) }]);
    await h.db.owner.pool.query("update core.connections set status = 'connected' where workspace_id = $1 and name = 'probe'", [h.ws]);
    await grant("note");
    expect(await results(probe(h, [call("note")]))).toEqual([{ ok: expect.objectContaining({ kind: "refused", code: "returned_effect" }) }]);
    // A subscriber's returned call effect (phase 4) goes through the write record once, as the module's agent.
    const effect = () => h.core.writes.moduleWrite(h.ws, { module: "probe", agent: "probe-bot", authority: "external", key: "event-1:note", connection: "probe", tool: "note", args: { n: 1 } });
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
    await h.db.owner.pool.query("delete from core.grants where agent_id = $1", [bot]);
  }, 30_000);
  test("a source reads its own connection's read tools as the module, nothing else", async () => {
    const call = (connection: string, tool: string) => ({ fn: "tools.call", args: { connection, tool, args: { n: 1 } } });
    // `hidden` is a read tool the module never lists in `calls`, and no agent holds a grant: a source still reads it.
    const r = await results(h.host.workers.invoke("probe", "source:probe.fetch", { steps: [call("probe", "peek"), call("probe", "hidden"), call("probe", "note"), call("thief", "steal"), call("other", "look"), call("probe-vendor", "items")] }, 5_000, { bound: { connection: "probe", account: "default" } }));
    expect(r[0]).toEqual({ ok: { kind: "ok", result: { peeked: { n: 1 } } } });
    expect(r[1]).toEqual({ ok: { kind: "ok", result: "hidden" } });
    for (const i of [2, 3, 5]) expect(r[i]).toEqual({ error: expect.stringContaining("a source reads only the connection its invocation is bound to") });
    // A connection the module's calls list that no loaded module serves: nothing to read.
    expect(r[4]).toEqual({ ok: { kind: "refused", code: "unavailable", why: expect.any(String) } });
  }, 30_000);

  test("secrets are used, never read", async () => {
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
    const r = await results(probe(strict, [
      { fn: "http.fetch", args: { url: at("/api/items"), credential: true } },
      { fn: "http.fetch", args: { url: `https://vendor.test:8443/api/items`, credential: true } },
    ], asVendor("a")));
    expect(r).toEqual([{ error: expect.stringContaining("is not an https origin") }, { error: expect.stringContaining("is not an https origin") }]);
    expect(seen).toEqual([]);
  }, 30_000);

  test("a module's notice is recorded once under its key and becomes one owner notice", async () => {
    const w = h;
    const agent = await w.agent("notifier");
    await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'run')", [w.ws, agent]);
    // The same notice twice, as a retry would make it (its text changed), then another one: delivery gets what was recorded.
    const notify = (key: string, text: string) => ({ fn: "notify.send", args: { key, text } });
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

  test("a module's notify.send allows one unanswered question per task, with questions and retries", async () => {
    const w = h;
    const agent = await w.agent("asker-module");
    await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'run')", [w.ws, agent]);
    const notify = (key: string, kind: string, text: string, questions?: string[]) => ({ fn: "notify.send", args: { key, kind, text, ...(questions ? { questions } : {}) } });
    const answers: unknown[] = [];
    let runs = 0;
    w.bodies.set(agent, async (a) => {
      runs++;
      const steps =
        runs === 1
          ? [
              notify("d1", "decision", "Which vendor?"),
              notify("d2", "decision", "Which vendor, really?"),
              notify("i1", "alert", "Disk is almost full."),
              // A retry of the same notice key still passes, even while its question waits.
              notify("d1", "decision", "Which vendor? (retry)"),
            ]
          : [
              // Questions of any kind ask the owner: a report with options blocks the decision after it.
              notify("q2", "report", "Which region?", ["EU", "US"]),
              notify("d3", "decision", "And this one?"),
            ];
      answers.push(await a.tool(`probe-${runs}`, { connection: "probe", tool: "run", args: { steps } }));
      return {};
    });
    const task = await w.task(agent);
    const settled = async (n: number) => (await w.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length >= n;
    await until("the module's first notices", async () => ((runs === 1 && (await settled(1))) || undefined), 15_000);
    const told = async () =>
      (await w.q("select body from events.log where kind = 'notice.owner' and task_id = $1 order by position", [task])).map((r) => r.body as { kind: string; text: string; questions?: string[] });
    const stepResults = (i: number) =>
      z.object({ kind: z.literal("ok"), result: z.array(z.union([z.object({ ok: z.null() }), z.object({ error: z.string() })])) }).parse(answers[i]).result;
    expect(await told()).toEqual([
      { kind: "decision", text: "Which vendor?" },
      { kind: "alert", text: "Disk is almost full." },
    ]);
    expect(stepResults(0)).toEqual([
      { ok: null },
      { error: expect.stringContaining("A question is already waiting for the owner's answer on this task.") },
      { ok: null },
      { ok: null },
    ]);

    // The owner writes on the task: the next asking notice goes, and a questions-carrying report blocks the decision after it.
    await w.tx((x) => comment(x, task, { body: "Acme.", by: w.owner }));
    await until("the module's second notices", async () => ((runs === 2 && (await settled(2))) || undefined), 15_000);
    expect(await told()).toEqual([
      { kind: "decision", text: "Which vendor?" },
      { kind: "alert", text: "Disk is almost full." },
      { kind: "report", text: "Which region?", questions: ["EU", "US"] },
    ]);
    expect(stepResults(1)).toEqual([
      { ok: null },
      { error: expect.stringContaining("A question is already waiting for the owner's answer on this task.") },
    ]);
  }, 30_000);

  test("a module's notify.send refuses text or questions that tell the owner to run a root or shell command", async () => {
    const w = h;
    const agent = await w.agent("unsafe-notifier");
    await w.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'run')", [w.ws, agent]);
    const answers: unknown[] = [];
    let done = false;
    w.bodies.set(agent, async (a) => {
      answers.push(await a.tool("probe", { connection: "probe", tool: "run", args: { steps: [
        { fn: "notify.send", args: { key: "u1", text: "Finish setup with `sudo ops/setup.sh --unattended`." } },
        { fn: "notify.send", args: { key: "u2", text: "Which host?", questions: ["Run `sudo reboot`", "Wait"] } },
      ] } }));
      done = true;
      return {};
    });
    const task = await w.task(agent);
    await until("the refused notices", async () => done, 15_000);
    const stepResults = (i: number) =>
      z.object({ kind: z.literal("ok"), result: z.array(z.union([z.object({ ok: z.null() }), z.object({ error: z.string() })])) }).parse(answers[i]).result;
    expect(stepResults(0)).toEqual([
      { error: expect.stringContaining("root or shell command") },
      { error: expect.stringContaining("root or shell command") },
    ]);
    expect(await w.q("select 1 from events.log where workspace_id = $1 and task_id = $2 and kind = 'notice.owner'", [w.ws, task])).toEqual([]);
  }, 30_000);

  // A module that is up but whose own work keeps failing (Ship's every PR pass) is loud: it reaches the fleet's
  // settler as `degraded_modules` in fleet_status (the Steward's `module:<name>`), and leaves it when it works again.
  test("a module reports itself degraded and recovered, and fleet_status carries it to the settler", async () => {
    const degraded = () => h.tx((w) => fleetStatus(w.tx, w.ws, new Date())).then((s) => s.degraded_modules.items.map((m) => `${m.module}: ${m.detail}`));
    expect(await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "x".repeat(301) } }]))).toEqual([{ error: expect.stringContaining("module.health") }]);
    const healthFacts = async () => (await h.q(
      `select fx.result->'facts' as facts
         from core.task_markers m
         join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
         join core.effects fx on fx.workspace_id = t.workspace_id and fx.effect_key = 'incident-task:' || t.id::text
        where m.workspace_id = $1 and m.marker = 'incident:probe|health' and t.status = 'open'
          and fx.result->>'producer' = 'probe' and fx.result->>'cause' = 'health'
        order by t.created_at desc limit 1`,
      [h.ws],
    )).map((r) => r.facts);
    await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "acme/api#7: 3 passes failed, the latest: rate_limited", owner_action: { connection: "probe-vendor", action: "reconnect" } } }]));
    expect(await degraded()).toEqual(["probe: acme/api#7: 3 passes failed, the latest: rate_limited"]);
    expect(await healthFacts()).toEqual([{ connection: "probe-vendor", owner_action: "reconnect" }]);
    expect((await h.tx((w) => fleetStatus(w.tx, w.ws, new Date()))).degraded_modules.items[0]).toMatchObject({ module: "probe", connection: "probe-vendor", owner_action: "reconnect" });
    const since = (await h.q("select since from core.module_health where module = 'probe'"))[0]?.since;
    // A repeat keeps when it began, replaces the action, then clears it when the module no longer names one.
    await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "still failing", owner_action: { connection: "probe-vendor", action: "reinstall" } } }]));
    expect(await h.q("select detail, since from core.module_health where module = 'probe'")).toEqual([{ detail: "still failing", since }]);
    expect(await healthFacts()).toEqual([{ connection: "probe-vendor", owner_action: "reinstall" }]);
    expect((await h.tx((w) => fleetStatus(w.tx, w.ws, new Date()))).degraded_modules.items[0]).toMatchObject({ connection: "probe-vendor", owner_action: "reinstall" });
    await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "failing again" } }]));
    expect(await healthFacts()).toEqual([{}]);
    // The app that needed the owner works again, though the module still fails: what product telemetry reads, once each way.
    const app = (await h.q("select body from events.log where kind = 'connection.status' and body->>'scope' = 'app' order by position")).map((r) => r.body);
    expect(app).toEqual([expect.objectContaining({ connection: "probe-vendor", module: "probe", open: true, reason: "unauthorized" }), expect.objectContaining({ connection: "probe-vendor", open: false })]);
    // It is also the module's own incident: one task while it stays degraded, whoever is there to take it.
    const tasks = () => h.q("select t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker = 'incident:probe|health'");
    expect(await tasks()).toEqual([{ status: "open" }]);
    // A bare `ok` clears the row but proves nothing recovered: the incident stays for its agent.
    await results(probe(h, [{ fn: "module.health", args: { state: "ok" } }]));
    expect(await degraded()).toEqual([]);
    expect(await tasks()).toEqual([{ status: "open" }]);
    // Degraded again is the same outage's task; the success the module observed closes it.
    await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "failing again" } }]));
    expect(await tasks()).toEqual([{ status: "open" }]);
    await results(probe(h, [{ fn: "module.health", args: { state: "ok", evidence: "acme/api#7 passed" } }]));
    expect(await degraded()).toEqual([]);
    expect(await tasks()).toEqual([{ status: "done" }]);
  });

  test("a module that is turned off leaves the degraded list, though its health row stays", async () => {
    const degraded = () => h.tx((w) => fleetStatus(w.tx, w.ws, new Date())).then((s) => s.degraded_modules.items.map((m) => m.module));
    await results(probe(h, [{ fn: "module.health", args: { state: "degraded", detail: "failing" } }]));
    expect(await degraded()).toEqual(["probe"]);
    await h.q("update core.modules set enabled = false where name = 'probe'");
    expect(await degraded()).toEqual([]);
    await h.q("update core.modules set enabled = true where name = 'probe'");
  });
  test("a connection's grants never pass to its next owner", async () => {
    await strict.db.owner.pool.query("delete from core.grants where connection = 'probe'");
    const bot = await strict.agent("grant-bot");
    const grants = () => strict.q("select tool from core.grants where workspace_id = $1 and connection = 'probe'", [strict.ws]);
    await strict.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'probe', 'peek')", [strict.ws, bot]);
    const m = strict.host.registry.modules.get("probe");
    if (!m) throw new Error("probe did not load");
    // The owner's own new revision keeps them; a revision without the connection keeps them until the name is taken again.
    expect(await strict.host.publish(m)).toEqual({ ok: true });
    expect(await strict.host.publish({ ...m, manifest: { ...m.manifest, connections: {} } })).toEqual({ ok: true });
    expect(await grants()).toEqual([{ tool: "peek" }]);
    // Another module publishing the name starts ungranted.
    expect(await strict.host.publish({ ...m, name: "usurper", manifest: { ...m.manifest, name: "usurper" } })).toEqual({ ok: true });
    expect(await grants()).toEqual([]);
  }, 30_000);

  test("an App-sent read GitHub refuses 403 is retried once as the owner's sign-in", async () => {
    const out = await invokeApp(h, "appread", "gh", "/repos/acme/api/issues/1");
    expect(out).toMatchObject({ ok: true, value: { ok: { status: 200, headers: { "x-debug-auth": "<redacted>" }, body: expect.stringContaining("<redacted>") } } });
    expect(JSON.stringify(out)).not.toContain("token-gh");
    expect(JSON.stringify(out)).not.toContain('"app"');
    expect(seen.map((s) => s.auth)).toEqual(["Bearer app-minted-token", "Bearer token-gh"]);
    expect(appMints).toEqual(["mint acme/api", "forget acme/api"]);
  }, 30_000);

  test("a rate-limit 403 keeps the refusal and is not retried as the owner", async () => {
    const limited = await invokeApp(h, "appread", "gh", "/repos/acme/api/issues/2");
    expect(limited).toMatchObject({ ok: true, value: { ok: { status: 403, app: "12345" } } });
    // A Retry-After with a budget left is GitHub's secondary limit too: still no owner retry.
    const secondary = await invokeApp(h, "appread", "gh", "/repos/acme/api/issues/4");
    expect(secondary).toMatchObject({ ok: true, value: { ok: { status: 403, app: "12345" } } });
    expect(seen.map((s) => s.auth)).toEqual(["Bearer app-minted-token", "Bearer app-minted-token"]);
    expect(appMints).toEqual(["mint acme/api", "forget acme/api", "mint acme/api", "forget acme/api"]);
  }, 30_000);

  test("an App-only connection's refused read is not retried as the owner", async () => {
    const out = await invokeApp(h, "apponly", "ghonly", "/repos/acme/api/issues/3");
    expect(out).toMatchObject({ ok: true, value: { ok: { status: 403, app: "12345" } } });
    expect(seen.map((s) => s.auth)).toEqual(["Bearer app-minted-token"]);
    expect(appMints).toEqual(["mint acme/api", "forget acme/api"]);
  }, 30_000);

  test("an App connection whose base is not the code host's API origin never gets the App's token", async () => {
    const out = await h.host.workers.invoke("elsewhere", "tool:ghelse.get", { url: `http://elsewhere.test:${vendor.port}/repos/acme/api/issues/1` }, 10_000, { bound: { connection: "ghelse", account: "default" } });
    expect(JSON.stringify(out)).toContain("app_required");
    expect(appMints).toEqual([]);
    expect(seen).toEqual([]);
  }, 30_000);

  test("an owner-token 401 or 403 is returned unchanged with no App mint", async () => {
    const r = await results(probe(h, [
      { fn: "http.fetch", args: { url: at("/api/refused"), credential: true } },
      { fn: "http.fetch", args: { url: at("/api/unauthorized"), credential: true } },
    ], asVendor()));
    expect(r[0]).toMatchObject({ ok: { status: 403, body: expect.stringContaining("Forbidden") } });
    expect(r[1]).toMatchObject({ ok: { status: 401, body: expect.stringContaining("Bad credentials") } });
    expect(seen.map((s) => s.auth)).toEqual([vendorToken("a"), vendorToken("a")]);
    expect(appMints).toEqual([]);
  }, 30_000);
});

describe("a vendor's echo", () => {
  // A vendor whose diagnostic answer echoes the request's Authorization header, in its body and a header.
  let vendor: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    vendor = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      // `/escaped` answers as a serializer that escapes `/` would: the key is in the JSON only in its escaped form.
      fetch: (req) =>
        new URL(req.url).pathname === "/escaped"
          ? new Response(`{"saw":"${(req.headers.get("authorization") ?? "").replaceAll("/", "\\/")}"}`, { headers: { "content-type": "application/json" } })
          : Response.json({ saw: req.headers.get("authorization") }, { headers: { "x-debug-auth": req.headers.get("authorization") ?? "" } }),
    });
  });
  afterAll(() => vendor.stop(true));
  const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });

  let h: HostWorld | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  test("a sign-in's credential the vendor echoes is cut out of the answer the module gets", async () => {
    h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor-token-echoed" } } });
    const out = await probe(h, [{ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/debug`, credential: true } }], { ref: { bound: { connection: "probe-vendor", account: "a" } } });
    expect(out).toMatchObject({ ok: true, value: [{ ok: { status: 200, body: "{\"saw\":\"<redacted>\"}", headers: { "x-debug-auth": "<redacted>" } } }] });
    expect(JSON.stringify(out)).not.toContain("vendor-token-echoed");
    expect(JSON.stringify(out)).toContain("<redacted>");
  }, 30_000);

  // The vendor echoes the value it was sent in one spelling; whatever the spelling, the module never gets it back.
  const SPELLINGS: [string, (v: string) => string][] = [
    ["plain", (v) => v],
    ["url-encoded", (v) => encodeURIComponent(v)],
    ["json-escaped", (v) => JSON.stringify(v).slice(1, -1).replaceAll("/", "\\/")],
    ["unicode-escaped", (v) => [...v].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")],
  ];
  test("a key the vendor echoes in any spelling, in the body, a key, a header or an error page, never reaches the module", async () => {
    // Each case binds its own account (a sign-in's key, a numeric key) or sends a map secret's short entry.
    const cases = [
      { account: "a", how: { credential: true }, key: 'vendor/tok"en-echoed', needle: "vendor/tok" },
      { account: "n", how: { credential: true }, key: "98765432123", needle: "98765432123" },
      { account: "a", how: { secret: "app_keys", secret_key: "aria", secret_field: "bot_token" }, key: "k9", needle: "k9" },
    ];
    const table = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const token = (req.headers.get("authorization") ?? "").split(" ").at(-1) ?? "";
        const spell = SPELLINGS.find(([n]) => new URL(req.url).pathname === `/${n}`)?.[1] ?? ((v: string) => v);
        const s = spell(token);
        if (new URL(req.url).searchParams.has("error")) return new Response(`<html>bad token ${s}</html>`, { status: 500 });
        const n = /^\d+$/.test(token) ? `${token},"long":9${token}9` : "0";
        // The plain spelling is real JSON (a key's `"` escaped); the others are what a serializer that escapes more would send.
        const body = new URL(req.url).pathname === "/plain" ? `{"saw":${JSON.stringify(token)},${JSON.stringify(token)}:1,"n":${n}}` : `{"saw":"${s}","${s}":1,"n":${n}}`;
        return new Response(body, { headers: { "content-type": "application/json", "x-debug-auth": s } });
      },
    });
    try {
      const n = netPolicy({ allow: [`127.0.0.1:${table.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });
      h = await hostWorld({ net: n, credentials: { "probe-vendor/a": { authorization: `Bearer ${cases[0]?.key}` }, "probe-vendor/n": { authorization: `Bearer ${cases[1]?.key}` } } });
      await h.vault.vault.put("secrets/probe/app_keys", JSON.stringify({ aria: { app_token: "unused-app-token", bot_token: cases[2]?.key } }));
      // Every spelling read back as the module would: URL-decoded, and a JSON body's keys, strings and numbers.
      const texts = (v: unknown): string[] => (v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...texts(x)]) : [String(v)]);
      for (const c of cases) {
        const calls = SPELLINGS.flatMap(([name]) => ["", "?error"].map((q) => ({ fn: "http.fetch", args: { url: `http://vendor.test:${table.port}/${name}${q}`, ...c.how } })));
        const out = await probe(h, calls, { ref: { bound: { connection: "probe-vendor", account: c.account } } });
        const answers = z.object({ ok: z.literal(true), value: z.array(z.object({ ok: z.object({ status: z.number(), body: z.string(), headers: z.record(z.string(), z.string()) }) })) }).parse(out).value;
        expect(answers.map((a) => a.ok.status)).toEqual(SPELLINGS.flatMap(() => [200, 500]));
        for (const { ok } of answers) {
          // A body whose number held the key is no longer JSON: that one is read as text.
          const parsed = ok.status === 200 && c.account !== "n" ? texts(JSON.parse(ok.body)) : [];
          const read = [ok.body, decodeURIComponent(ok.body.replace(/%(?![0-9A-Fa-f]{2})/g, "%25")), ...parsed];
          for (const t of read) expect(t).not.toContain(c.needle);
          expect(ok.body).toContain("<redacted>");
          // The header carried the key alone, in the same spelling: all of it is cut.
          if (ok.status === 200) expect(ok.headers["x-debug-auth"]).toBe("<redacted>");
        }
      }
    } finally {
      table.stop(true);
    }
  }, 60_000);

  test("a credential echoed JSON-escaped is cut out too", async () => {
    h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor/token/escaped" } } });
    const out = await probe(h, [{ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/escaped`, credential: true } }], { ref: { bound: { connection: "probe-vendor", account: "a" } } });
    expect(JSON.stringify(out)).not.toContain("token");
    expect(JSON.stringify(out)).toContain("<redacted>");
  }, 30_000);
});

describe("websocket", () => {
  // A fake vendor socket server on loopback, reachable as vendor.test only on its own port.
  const received: string[] = [];
  const upgrades: { path: string; auth: string | null }[] = [];
  let vendor: ReturnType<typeof Bun.serve<{ path: string }>>;
  beforeAll(() => {
    vendor = Bun.serve<{ path: string }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const path = new URL(req.url).pathname;
        if (path === "/who") return Response.json({ auth: req.headers.get("authorization") });
        upgrades.push({ path, auth: req.headers.get("authorization") });
        if (path === "/refuse") return new Response("no", { status: 403 });
        return server.upgrade(req, { data: { path } }) ? undefined : new Response("not a websocket", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ hello: ws.data.path }));
        },
        message(ws, m) {
          received.push(String(m));
          // The envelope ack Slack's Socket Mode expects, echoed as a later frame.
          ws.send(JSON.stringify({ echo: String(m) }));
          if (ws.data.path === "/once") ws.close(4000, "bye");
        },
      },
    });
  });
  const net = () => netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true });
  const at = (path: string, scheme = "ws") => `${scheme}://vendor.test:${vendor.port}${path}`;

  // One world for the file (the two that need another policy open their own).
  let h: HostWorld;
  beforeAll(async () => {
    h = await hostWorld({ net: net(), credentials: { "probe-vendor/a": { authorization: "Bearer vendor-secret" } } });
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    vendor.stop(true);
  });
  afterEach(() => {
    received.length = 0;
    upgrades.length = 0;
  });

  // A renewable call, as a source's `listen` is: the only kind that may hold a stream.
  const listen = (w: HostWorld, steps: unknown[], account = "a") =>
    w.host.workers.invoke("probe", "source:probe.listen", { steps }, 10_000, { bound: { connection: "probe-vendor", account }, renew: { everyMs: 500, extendMs: 10_000, holds: () => true } });
  const out = (r: Awaited<ReturnType<typeof listen>>) => {
    if (!("ok" in r) || !Array.isArray(r.value)) throw new Error(`the probe did not answer: ${JSON.stringify(r)}`);
    return r.value as Record<string, unknown>[];
  };
  const open = (path: string, extra: Record<string, unknown> = {}) => ({ stream: { kind: "websocket", url: at(path), ...extra } });

  test("frames flow both ways on a credential-free socket", async () => {
    const r = out(await listen(h, [open("/live"), { frames: 1 }, { send: { envelope_id: "e1" } }, { send: "plain text" }, { frames: 2 }]));
    expect(r.map((x) => x.frames)).toEqual([['{"hello":"/live"}'], ['{"echo":"{\\"envelope_id\\":\\"e1\\"}"}', '{"echo":"plain text"}']]);
    expect(received).toEqual(['{"envelope_id":"e1"}', "plain text"]);
  }, 30_000);

  test("a server close is told to the worker, which opens again", async () => {
    const r = out(await listen(h, [open("/once"), { frames: 1 }, { send: "a" }, { frames: 2 }, open("/once"), { frames: 1 }]));
    const frames = r.filter((x) => "frames" in x).map((x) => x.frames);
    expect(frames[1]).toEqual(['{"echo":"a"}', { closed: expect.stringContaining("4000: bye") }]);
    expect(frames[2]).toEqual(['{"hello":"/once"}']);
    expect(upgrades).toHaveLength(2);
  }, 30_000);

  test("an open that fails or is refused is loud, and policy decides the host", async () => {
    const r = out(await listen(h, [open("/refuse"), { stream: { kind: "websocket", url: `ws://elsewhere.test:${vendor.port}/live` } }, { send: "x" }]));
    expect(r[0]).toEqual({ error: expect.stringContaining("the websocket did not open: the server answered 403") });
    expect(r[1]).toEqual({ error: expect.stringContaining("is not a declared host") });
    expect(r[2]).toEqual({ error: "this call holds no stream" });
    // A private address is refused at the socket whatever the module declares.
    const locked = await hostWorld({ net: netPolicy({ lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true }) });
    try {
      const p = out(await listen(locked, [open("/live")]));
      expect(p[0]).toEqual({ error: expect.stringContaining("private, local or metadata") });
    } finally {
      await locked.close();
    }
    expect(upgrades.map((u) => u.path)).toEqual(["/refuse"]);
  }, 30_000);

  test("a socket holds only on a renewable call and only one at a time", async () => {
    const plain = await h.host.workers.invoke("probe", "tool:probe.run", { steps: [open("/live")] }, 5_000);
    expect(plain).toEqual({ ok: true, value: [{ error: "only a renewable call may open a stream" }] });
    // The refused second open leaves the first socket's handler in place: its frames still arrive.
    const twice = out(await listen(h, [open("/live"), { frames: 1 }, open("/live"), { send: "a" }, { frames: 1 }]));
    expect(twice.map((x) => x.error ?? x.frames)).toEqual([['{"hello":"/live"}'], "this call already holds a stream", ['{"echo":"a"}']]);
  }, 30_000);

  test("a credentialed socket only receives, and a failed construction frees the call to retry", async () => {
    const r = out(await listen(h, [open("/live", { credential: true }), { frames: 1 }, { send: "mutate" }]));
    expect(r[1]).toEqual({ error: expect.stringContaining("takes no frames back") });
    expect(received).toEqual([]);
    // The vendor saw the credential; nothing the worker could read did.
    expect(upgrades).toEqual([{ path: "/live", auth: "Bearer vendor-secret" }]);
    expect(JSON.stringify(r)).not.toContain("vendor-secret");
    const retry = out(await listen(h, [open("/live#frag"), open("/live"), { frames: 1 }]));
    expect(retry[0]).toEqual({ error: expect.stringContaining("the websocket did not open") });
    expect(retry[1]).toEqual({ frames: ['{"hello":"/live"}'] });
  }, 30_000);

  test("a peer that goes silent without closing is dropped, and the worker is told", async () => {
    // A server that never answers a ping, as a vanished network path behaves.
    const quiet = new WebSocketServer({ port: 0, host: "127.0.0.1", autoPong: false });
    await new Promise<void>((resolve) => quiet.once("listening", resolve));
    const bound = quiet.address();
    if (typeof bound !== "object" || bound === null) throw new Error("the test server did not bind");
    const port = bound.port;
    try {
      const silent = await hostWorld({ net: netPolicy({ allow: [`127.0.0.1:${port}`], lookup: async () => [{ address: "127.0.0.1", family: 4 }], allowHttp: true, heartbeatMs: 150 }) });
      try {
        const r = out(await listen(silent, [{ stream: { kind: "websocket", url: `ws://vendor.test:${port}/quiet` } }, { frames: 1 }]));
        expect(r[0]).toEqual({ frames: [{ closed: expect.stringContaining("closed with code") }] });
      } finally {
        await silent.close();
      }
    } finally {
      quiet.close();
    }
  }, 30_000);

  test("one call holds several named streams, each with its own frames and its own acks", async () => {
    const r = out(await listen(h, [open("/a", { name: "one" }), open("/b", { name: "two" }), { frames: 2 }, { send: "to-one", name: "one" }, { send: "to-two", name: "two" }, { frames: 2 }, open("/c", { name: "one" }), { send: "x", name: "three" }, { send: "unnamed" }]));
    const hello = r[0]?.frames as { stream: string; frame: string }[];
    expect(hello.map((f) => [f.stream, f.frame]).sort()).toEqual([["one", '{"hello":"/a"}'], ["two", '{"hello":"/b"}']]);
    const echoes = (r[1]?.frames as { stream: string; frame: string }[]).map((f) => [f.stream, f.frame]).sort();
    expect(echoes).toEqual([["one", '{"echo":"to-one"}'], ["two", '{"echo":"to-two"}']]);
    expect(r[2]).toEqual({ error: "this call already holds a stream named one" });
    expect(r[3]).toEqual({ error: "this call holds no stream named three" });
    expect(r[4]).toEqual({ error: "this call holds no stream" });
    expect(received.sort()).toEqual(["to-one", "to-two"]);
  }, 30_000);

  test("a secret map sends one entry's field (cut out of what the vendor echoes), and only a request that names both", async () => {
    h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" }, bo: { app_token: "xapp-bo" } }));
    const fetchAs = (extra: Record<string, unknown>) => ({ fn: "http.fetch", args: { url: `http://vendor.test:${vendor.port}/who`, secret: "app_keys", ...extra } });
    const r = out(await listen(h, [fetchAs({ secret_key: "ada", secret_field: "bot_token" }), fetchAs({}), fetchAs({ secret_key: "ada", secret_field: "nope" }), fetchAs({ secret_key: "bo", secret_field: "bot_token" }), fetchAs({ secret_key: "ghost", secret_field: "app_token" }), fetchAs({ secret_key: "constructor", secret_field: "app_token" })]));
    // The vendor echoes what it was sent; the module sees the secret cut out of the answer.
    expect(JSON.parse(((r[0] as { ok: { body: string } }).ok).body)).toEqual({ auth: "Bearer <redacted>" });
    expect(r[1]).toEqual({ error: expect.stringContaining("is a map: name its entry") });
    expect(r[2]).toEqual({ error: expect.stringContaining("has no field nope") });
    expect(r[3]).toEqual({ error: expect.stringContaining("has no bot_token for bo") });
    expect(r[4]).toEqual({ error: expect.stringContaining("has no app_token for ghost") });
    expect(r[5]).toEqual({ error: expect.stringContaining("has no app_token for constructor") });
  }, 30_000);

  test("a secret's fingerprint says whether it changed, never what it is", async () => {
    const fp = (args: Record<string, unknown>) => ({ fn: "secret.fingerprint", args: { name: "app_keys", ...args } });
    const read = async () => out(await listen(h, [fp({ key: "ada" }), fp({ key: "nobody" }), fp({}), { fn: "secret.fingerprint", args: { name: "hook_key", key: "ada" } }]));
    h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" } }));
    const [first, none, nokey, plainKey] = await read();
    const was = (first as { ok: { fingerprint: string } }).ok.fingerprint;
    expect(was).toMatch(/^[0-9a-f]{16}$/);
    expect(was).not.toContain("xoxb");
    expect(none).toEqual({ ok: { fingerprint: null } });
    // Only an entry of a map, by name: never a plain secret, and never the whole file.
    expect(nokey).toEqual({ error: expect.stringContaining("key Invalid input") });
    expect(plainKey).toEqual({ error: expect.stringContaining("is not a map") });
    // One field replaced is a different fingerprint; the same value again is the same.
    h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada2" } }));
    expect(((await read())[0] as { ok: { fingerprint: string } }).ok.fingerprint).not.toBe(was);
    h.vault.put("secrets/probe/app_keys", JSON.stringify({ ada: { app_token: "xapp-ada", bot_token: "xoxb-ada" } }));
    expect(((await read())[0] as { ok: { fingerprint: string } }).ok.fingerprint).toBe(was);
  }, 30_000);
});

describe("mcp", () => {
  // The kernel's MCP client at its seam, through a module's MCP connections and the tool host's reads: what a caller learns of
  // each request. (A write's delivery classes, a lost answer and a vendor-ended session are the executor flows'.)
  const closers: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const c of closers.splice(0)) await c();
  }, 30_000);

  const TOOLS = [{ name: "search", inputSchema: { type: "object" } }];
  const KEY = "test-key-not-real";
  const ref = (ws: HostWorld["ws"]) => ({ ws, agent: AgentId.parse(randomUUID()), task: TaskId.parse(randomUUID()), attempt: AttemptId.parse("run-1"), fence: 1, authority: "owner" as const });

  // A module of MCP connections, each `name: url` (plain http, a bearer from the credential map; `own` ones are the module's service).
  function mcpModule(conns: Record<string, string>, services?: number): string {
    const root = mkdtempSync(join(tmpdir(), "ahq-mcpv-"));
    mkdirSync(join(root, "mcpv"));
    const lines = Object.entries(conns).map(([name, url]) => `  ${name}:\n    transport: { kind: mcp, url: "${url}", auth: { header: authorization, secret: token, prefix: "Bearer " } }\n    tools: { read: [search] }`);
    writeFileSync(
      join(root, "mcpv", "manifest.yaml"),
      `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: mcpv\ntitle: Vendor\ndescription: MCP connections written by a test.\nconnections:\n${lines.join("\n")}\n${services ? `services:\n  echo:\n    image: registry.example/echo@sha256:${"1".repeat(64)}\n    port: ${services}\n    limits: { memory: 128m, cpus: 0.25, pids: 64 }\n` : ""}`,
    );
    return root;
  }
  const search = (w: HostWorld, connection: string) => w.host.tools.read(ref(w.ws), { connection, tool: "search", args: { q: "x" } });

  // One world, one JSON vendor, one event-stream vendor, and a closed port.
  const startLoose = async () => {
    const json = await fakeMcp({ tools: TOOLS });
    const sse = await fakeMcp({ tools: TOOLS, sse: true });
    closers.push(() => json.close(), () => sse.close());
    const closed = await new Promise<number>((r) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const a = s.address();
        s.close(() => r(typeof a === "object" && a ? a.port : 0));
      });
    });
    const credentials: Record<string, Record<string, string>> = {};
    for (const c of ["mj", "ms", "dead"]) credentials[`${c}/default`] = { authorization: `Bearer ${KEY}` };
    const w = await hostWorld({
      dirs: { official: mcpModule({ mj: json.url, ms: sse.url, dead: `http://127.0.0.1:${closed}/mcp`, mnone: json.url }) },
      net: netPolicy({ allow: [`127.0.0.1:${json.port}`, `127.0.0.1:${sse.port}`, `127.0.0.1:${closed}`], allowHttp: true }),
      credentials,
    });
    closers.push(() => w.close());
    await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name like 'm%' or name = 'dead'", [w.ws]);
    return { w, json, sse, credentials };
  };
  let started: ReturnType<typeof startLoose> | undefined;
  const loose = () => (started ??= startLoose());
  // Each test starts the vendors from a plain answer.
  beforeEach(async () => {
    const { json, sse, credentials } = await loose();
    for (const v of [json, sse]) {
      v.calls.length = 0;
      v.state.answer = () => ({ result: v.text("ok") });
    }
    credentials["mj/default"] = { authorization: `Bearer ${KEY}` };
  });

  for (const connection of ["mj", "ms"]) {
    test(`concurrent calls on one session each get their own answer (${connection === "ms" ? "sse" : "json"})`, async () => {
      const { w, json, sse } = await loose();
      const v = connection === "ms" ? sse : json;
      v.state.answer = (c) => ({ result: v.text(`answer ${JSON.stringify(c.arguments)}`) });
      const rs = await Promise.all([1, 2, 3, 4].map((n) => w.host.tools.read(ref(w.ws), { connection, tool: "search", args: { q: String(n) } })));
      expect(rs).toEqual([1, 2, 3, 4].map((n) => ({ kind: "ok", result: `answer {"q":"${n}"}`, account: "default" })));
      expect(new Set(v.calls.map((c) => c.session)).size).toBe(1);
      expect(v.calls[0]?.authorization).toBe(`Bearer ${KEY}`);
    }, 20_000);
  }

  test("a 200 that ends without the reply: a read asks again on a new session", async () => {
    const { w, sse: v } = await loose();
    let first = true;
    v.state.answer = () => (first ? ((first = false), { unanswered: true }) : { result: v.text("found") });
    const t0 = Date.now();
    expect(await search(w, "ms")).toEqual({ kind: "ok", result: "found", account: "default" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(v.calls).toHaveLength(2);
    expect(v.calls[1]?.session).not.toBe(v.calls[0]?.session);
  }, 20_000);

  test("JSON-RPC and HTTP refusals carry their codes; a dropped connection, nothing listening and no credential fail without a reply", async () => {
    const { w, json: v, credentials } = await loose();
    v.state.answer = () => ({ rpcError: { code: -32602, message: "bad args" } });
    expect(await search(w, "mj")).toMatchObject({ kind: "failed", error: "mj refused the call (-32602): MCP error -32602: bad args" });
    v.state.answer = () => ({ status: 403, body: "no" });
    expect(await search(w, "mj")).toEqual({ kind: "failed", error: "mj answered 403: no" });
    v.state.answer = () => ({ drop: true });
    expect(await search(w, "mj")).toMatchObject({ kind: "failed" });
    expect(await search(w, "dead")).toMatchObject({ kind: "failed" });
    // A connection with no credential for the account sends nothing and says so as an authorization need.
    v.calls.length = 0;
    delete credentials["mj/default"];
    expect(await search(w, "mj")).toMatchObject({ kind: "failed", unauthorized: true });
    expect(v.calls).toEqual([]);
  }, 20_000);

  test("every vendor answer is redacted of the credential this call sent, the shortest one included, though it rotates meanwhile", async () => {
    const { w, json: v, credentials } = await loose();
    // The first call's credential is the shortest key held; the vendor's answer is read after a later lookup got a rotated one.
    credentials["mj/default"] = { authorization: "Bearer k-8abcde" };
    const rotate = () => (credentials["mj/default"] = { authorization: "Bearer rotated-key-0123456789" });
    const echo = (f: (key: string) => ReturnType<typeof v.state.answer>) => (v.state.answer = (c) => (rotate(), f(String(c.authorization))));
    echo((key) => ({ rpcError: { code: -32000, message: `bad key ${key.split(" ").at(-1) ?? ""}` } }));
    const r = await search(w, "mj");
    expect(v.calls.at(-1)?.authorization).toBe("Bearer k-8abcde");
    expect(r).toMatchObject({ kind: "failed", error: expect.stringMatching(/bad key <redacted>$/) });
    credentials["mj/default"] = { authorization: "Bearer k-8abcde" };
    echo((key) => ({ status: 401, body: `${"x".repeat(480)}${encodeURIComponent(key)}` }));
    expect(await search(w, "mj")).toMatchObject({ kind: "failed", error: `mj answered 401: ${"x".repeat(480)}<redacted>`, unauthorized: true });
    credentials["mj/default"] = { authorization: "Bearer k-8abcde" };
    echo((key) => ({ result: { content: [{ type: "text", text: `hello ${key}` }], structuredContent: { [key]: key } } }));
    expect(await search(w, "mj")).toEqual({ kind: "ok", result: { "<redacted>": "<redacted>" }, account: "default" });
  }, 20_000);

  test("only the connection's own module's declared service, at its port, over http, is its own service", () => {
    const services = { "primer-server": { port: 3000 } };
    const at = (host: string, scheme = "http") => `${scheme}://${host}/mcp`;
    expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(true);
    expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3001`))).toBe(false);
    expect(ownServiceUrl("primer", services, at(`${serviceName("primer", "primer-server")}:3000`, "https"))).toBe(false);
    expect(ownServiceUrl("primer", services, at(`u:p@${serviceName("primer", "primer-server")}:3000`))).toBe(false);
    // Another module's service, or the same name under another module, is not this one's.
    expect(ownServiceUrl("evil", services, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(false);
    expect(ownServiceUrl("primer", services, at(`${serviceName("monitoring", "grafana")}:3000`))).toBe(false);
    expect(ownServiceUrl("primer", undefined, at(`${serviceName("primer", "primer-server")}:3000`))).toBe(false);
  });

  // A module's own service is the one plain-http, private address a connection reaches, and only by the kernel's own derivation.
  const startStrict = async () => {
    const vendor = await fakeMcp({ tools: TOOLS });
    closers.push(() => vendor.close());
    // `lookup` answers what Docker's DNS would for the service name; a test sets it per case.
    const answer: { address: string; family: 4 | 6 }[] = [{ address: "127.0.0.1", family: 4 }];
    const own = serviceName("mcpv", "echo");
    const w = await hostWorld({
      dirs: { official: mcpModule({ own: `http://${own}:${vendor.port}/mcp`, plain: `http://127.0.0.1:${vendor.port}/mcp`, literal: `http://127.0.0.1:${vendor.port + 1}/mcp`, other: `http://${serviceName("other", "echo")}:${vendor.port}/mcp` }, vendor.port) },
      // `127.0.0.1` stands for the container's address: the test allow-list admits it, as a test vendor's always is.
      net: netPolicy({ allow: [`127.0.0.1:${vendor.port}`], lookup: async () => answer }),
      credentials: Object.fromEntries(["own", "plain", "literal", "other"].map((c) => [`${c}/default`, { authorization: "Bearer primer_pat_test-not-real" }])),
    });
    closers.push(() => w.close());
    await w.q("update core.connections set status = 'connected' where workspace_id = $1 and name in ('own', 'plain', 'literal', 'other')", [w.ws]);
    return { w, vendor, answer };
  };
  let strictStarted: ReturnType<typeof startStrict> | undefined;
  const strict = () => (strictStarted ??= startStrict());

  test("a module's own service is reached over plain http with its credential; any other plain-http address is not", async () => {
    const { w, vendor: v } = await strict();
    v.state.answer = () => ({ result: v.text("found") });
    expect(await search(w, "own")).toEqual({ kind: "ok", result: "found", account: "default" });
    expect(v.calls.at(-1)?.authorization).toBe("Bearer primer_pat_test-not-real");
    // Another module's service name, an address literal and a plain address are never the module's own: no credential over plain http.
    const before = v.calls.length;
    for (const c of ["other", "plain", "literal"]) expect(await search(w, c)).toMatchObject({ kind: "failed" });
    expect(v.calls).toHaveLength(before);
  }, 30_000);

  test("an own-service name resolves only to a private address: metadata, link-local and host ranges are refused before the credential is sent", async () => {
    const { w, vendor: v, answer } = await strict();
    v.calls.length = 0;
    for (const address of ["169.254.169.254", "0.0.0.0", "127.0.0.1", "fe80::1"]) {
      answer.splice(0, answer.length, { address, family: address.includes(":") ? 6 : 4 });
      // 127.0.0.1 is the test allow-list's, so only the others are refused for where they are.
      const r = await search(w, "own");
      if (address === "127.0.0.1") expect(r).toMatchObject({ kind: "ok" });
      else expect(r).toMatchObject({ kind: "failed", error: expect.stringContaining("refused") });
    }
  }, 30_000);
});

describe("module services", () => {
  // Phase 3b Task 10: a module's own foreign-runtime containers. The kernel derives what the updater places (official
  // modules through foreign_enabled, others through module_services) and forwards a module's calls to its own service.

  const services = join(fixtures, "services");
  const voice = join(import.meta.dir, "../../modules/voice");
  const root = (mods: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "ahq-svc-"));
    for (const [name, from] of Object.entries(mods)) cpSync(from, join(dir, name), { recursive: true });
    return dir;
  };

  // One fake container per (module, service): each answers with who it is and what it was sent.
  type Seen = { who: string; method: string; path: string; headers: Record<string, string>; body: string };
  const seen: Seen[] = [];
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  beforeAll(() => {
    for (const who of ["svc/echo", "peer/echo", "voice/whisper"]) {
      servers.set(
        who,
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          async fetch(req) {
            const url = new URL(req.url);
            const body = Buffer.from(await req.arrayBuffer());
            seen.push({ who, method: req.method, path: url.pathname + url.search, headers: Object.fromEntries(req.headers), body: body.toString("latin1") });
            if (who === "voice/whisper") return Response.json({ text: body.includes(Buffer.from("OggS-fake-audio")) ? "  hello from the note " : "" });
            if (url.pathname === "/hop") return new Response(null, { status: 302, headers: { location: servers.get("peer/echo")?.url.href ?? "/" } });
            return Response.json({ who });
          },
        }),
      );
    }
  });
  afterAll(() => {
    for (const s of servers.values()) void s.stop(true);
  });
  const serviceUrl = (module: string, service: string) => servers.get(`${module}/${service}`)?.url.href ?? "http://127.0.0.1:9/";

  let h: HostWorld | undefined;
  let sw: SettingsWorld | undefined;
  afterEach(async () => {
    await h?.close();
    await sw?.close();
    h = sw = undefined;
    seen.length = 0;
  });

  const pinned = "registry.example/echo@sha256:" + "a".repeat(64);
  const manifest = (service: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ protocol: 2, version: "1.0.0", core: "^3.0.0", name: "m", title: "M", description: "A module.", services: { s: service }, ...extra });
  const errors = (raw: unknown) => {
    const r = parseManifest(raw, "local");
    return r.ok ? [] : r.errors;
  };

  test("services need a pinned image and limits", () => {
    const limits = { memory: "256m", cpus: 1 };
    expect(errors(manifest({ image: pinned, port: 80, limits }))).toEqual([]);
    expect(errors(manifest({ image: "registry.example/echo:latest", port: 80, limits }))).toEqual(["services.s.image: pin the image by digest: <repository>@sha256:<64 hex digits>"]);
    expect(errors(manifest({ image: pinned, port: 80 }))).toEqual([expect.stringContaining("give the service its limits")]);
    expect(errors(manifest({ image: pinned, port: 80, limits: { memory: "lots", cpus: 1 } }))).toEqual([expect.stringContaining("memory is a whole number of megabytes or gigabytes")]);
    expect(errors(manifest({ image: pinned, port: 80, limits: { memory: "99999999999g", cpus: 1 } }))).toEqual([expect.stringContaining("at most 6 digits")]);
    // A service never holds a credential: no secret-looking name, no reference but the module's own settings.
    expect(errors(manifest({ image: pinned, port: 80, limits, env: { API_TOKEN: "x" } }))).toEqual([expect.stringContaining("API_TOKEN looks like a secret")]);
    expect(errors(manifest({ image: pinned, port: 80, limits, env: { KEY_FILE: "${secrets.vendor}" } }))).toEqual([expect.stringContaining("${secrets.vendor} is not allowed")]);
    expect(errors(manifest({ image: pinned, port: 80, limits, env: { GREETING: "${settings.nope}" } }))).toEqual([expect.stringContaining("${settings.nope} names no setting of this module")]);
    expect(errors(manifest({ image: pinned, port: 80, limits, env: { GREETING: "${settings.greeting}" } }, { settings: { greeting: { title: "Greeting", default: "hi" } } }))).toEqual([]);
    // A service may run only while a connection is connected, for every tier; any other `when` key must be the module's own setting.
    expect(errors(manifest({ image: pinned, port: 80, limits, when: { connected_telegram_bot: "true" } }))).toEqual([]);
    expect(parseManifest(manifest({ image: pinned, port: 80, limits, when: { connected_telegram_bot: "true" } }), "official").ok).toBe(true);
    // A setting the module declares under such a name stays its own.
    expect(errors(manifest({ image: pinned, port: 80, limits, when: { connected_to_vendor: "yes" } }, { settings: { connected_to_vendor: { title: "Connected", default: "no" } } }))).toEqual([]);
    expect(errors(manifest({ image: pinned, port: 80, limits, when: { nope: "true" } }))).toEqual([expect.stringContaining("nope names no setting of this module")]);
    // A secret may be sent to the module's own service as a body (SSH keys), and to no service that isn't the module's.
    const keys = (service: string) => ({ secrets: { keys: { header: "x-k", hosts: ["k.invalid"], service } } });
    expect(errors(manifest({ image: pinned, port: 80, limits }, keys("s")))).toEqual([]);
    expect(errors(manifest({ image: pinned, port: 80, limits }, keys("other")))).toEqual([expect.stringContaining("other is not one of this module's services")]);
    expect(errors(manifest({ image: pinned, port: 80, limits, mounts: ["/var/run/docker.sock"] }))).toEqual(["services.s.mounts: unknown key: remove it"]);
  });

  test("each module's service has its own address, within one DNS label", () => {
    const names = [serviceName("alpha-beta", "echo"), serviceName("alpha", "beta-echo"), serviceName("a".repeat(60), "s".repeat(60))];
    expect(new Set(names).size).toBe(3);
    for (const n of names) expect(n).toMatch(/^[a-z0-9][a-z0-9_-]{0,62}$/);
    expect(serviceName("svc", "echo")).toBe(serviceName("svc", "echo"));
  });

  const call = (x: HostWorld, module: "svc" | "peer", input: unknown) => x.host.workers.invoke(module, `tool:${module}.${module}_call`, input, 10_000, { bound: { connection: module, account: "default" } });

  test("a local module's service is placed and reached only by its module", async () => {
    h = await hostWorld({ dirs: { local: root({ svc: join(services, "svc"), peer: join(services, "peer") }) }, serviceUrl });
    const x = h;
    // The placement the updater gets: closed, settings resolved, nothing but the module's own volume.
    const specs = await x.tx((w) => moduleServices(w.tx, x.ws, ["svc", "peer"], async (m, k) => (m === "svc" && k === "svc_greeting" ? "hi" : undefined), async () => undefined));
    expect(specs).toEqual([
      { module: "peer", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"2".repeat(64)}`, port: 8080, env: {}, volume: false, limits: { memoryMb: 128, cpus: 0.25, pids: 64 } },
      { module: "svc", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "hi", MODE: "plain" }, volume: true, limits: { memoryMb: 256, cpus: 0.5, pids: 512 } },
    ]);
    // Each module reaches its own service, by name, at the address the kernel derives from the calling module.
    expect(await call(x, "svc", { service: "echo", path: "/ping?x=1" })).toMatchObject({ ok: true, value: { status: 200, body: JSON.stringify({ who: "svc/echo" }) } });
    expect(await call(x, "peer", { service: "echo", path: "/ping" })).toMatchObject({ ok: true, value: { status: 200, body: JSON.stringify({ who: "peer/echo" }) } });
    expect(seen.map((s) => [s.who, s.path])).toEqual([["svc/echo", "/ping?x=1"], ["peer/echo", "/ping"]]);
    // Nothing of the kernel's rides along.
    for (const s of seen) for (const k of ["authorization", "cookie", "proxy-authorization"]) expect(s.headers[k]).toBeUndefined();
    // Another module's service, a path that leaves the address, a credential header and a redirect all stay out.
    expect(await call(x, "svc", { service: "whisper", path: "/asr" })).toMatchObject({ why: expect.stringContaining("service whisper is not declared by module svc") });
    expect(await call(x, "svc", { service: "echo", path: "//evil.example/x" })).not.toMatchObject({ ok: true });
    expect(await call(x, "svc", { service: "echo", path: "http://evil.example/x" })).not.toMatchObject({ ok: true });
    expect(await call(x, "svc", { service: "echo", path: "/x", headers: { Authorization: "Bearer k" } })).toMatchObject({ why: expect.stringContaining("header Authorization is not sent to a service") });
    // A body is built from a secret only when the module declared that secret for this very service.
    expect(await call(x, "svc", { service: "echo", path: "/k", method: "PUT", body_secret: { secret: "keys", field: "private_key" } })).toMatchObject({ why: expect.stringContaining("is not declared for service echo") });
    const hop = await call(x, "svc", { service: "echo", path: "/hop" });
    expect(hop).toMatchObject({ ok: true, value: { status: 302 } });
    expect(seen.filter((s) => s.who === "peer/echo")).toHaveLength(1);
  }, 60_000);

  test("voice.transcribe reaches whisper through voice's own service, and no other module reaches it", async () => {
    h = await hostWorld({ dirs: { official: root({ voice }), local: root({ peer: join(services, "peer") }) }, serviceUrl });
    const x = h;
    expect(x.host.registry.refused.get("voice")).toBeUndefined();
    const audio = Buffer.from("OggS-fake-audio").toString("base64");
    expect(await x.host.workers.invoke("voice", "tool:voice.transcribe", { audio_base64: audio }, 10_000, { bound: { connection: "voice", account: "default" } })).toEqual({ ok: true, value: { text: "hello from the note" } });
    expect(seen.map((s) => [s.who, s.method, s.path])).toEqual([["voice/whisper", "POST", "/asr?encode=true&task=transcribe&output=json"]]);
    expect(seen[0]?.headers["content-type"]).toStartWith("multipart/form-data; boundary=");
    expect(seen[0]?.body).toContain('name="audio_file"; filename="voice.ogg"');
    // Whisper is voice's own: another module naming it is refused, and voice (official) is placed as a foreign runtime.
    expect(await call(x, "peer", { service: "whisper", path: "/asr" })).toMatchObject({ why: expect.stringContaining("service whisper is not declared by module peer") });
    expect(await x.tx((w) => moduleServices(w.tx, x.ws, ["voice"], async () => undefined, async () => undefined))).toEqual([]);
  }, 60_000);

  test("a service declared with a credential is called with its bearer, which only a shipped module may declare", async () => {
    const official = root({ svc: join(services, "svc") });
    const file = join(official, "svc", "manifest.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("    port: 8080\n", "    port: 8080\n    credential: true\n"));
    expect(parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "local")).toMatchObject({ ok: false, errors: ["services.echo.credential is for modules the product ships: remove it"] });
    h = await hostWorld({ dirs: { official }, serviceUrl });
    const x = h;
    // Before the updater has made it, the call is refused rather than sent without it.
    expect(await call(x, "svc", { service: "echo", path: "/ping" })).toMatchObject({ why: expect.stringContaining("has no credential yet") });
    x.vault.put("svc_echo_token", "per-install-bearer");
    expect(await call(x, "svc", { service: "echo", path: "/ping" })).toMatchObject({ ok: true, value: { status: 200 } });
    expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer per-install-bearer"]);
    expect(await x.host.serviceCredential("svc", "echo")).toBe("per-install-bearer");
    expect(await x.host.serviceCredential("svc", "other")).toBeUndefined();
  }, 60_000);

  // A stand-in for phase 7's updater that renders each body as the host would: the runtime from `placement`.
  function fakeUpdater(host: { runsc: boolean }) {
    const pushes: HostConfig[] = [];
    const placed: Record<string, string>[] = [];
    let last: HostResult | undefined;
    const client: UpdaterClient = {
      async config(b) {
        pushes.push(b);
        placed.push(Object.fromEntries(b.module_services.map((s: ModuleServiceSpec) => {
          const p = placement(s, host);
          return [`${s.module}.${s.service}`, "runtime" in p ? `${p.runtime} ${s.image}` : `disabled: ${p.disabled}`];
        })));
        last = { revision: b.revision, state: "applied" };
        return last;
      },
      async status() {
        return last ? { config: last } : {};
      },
    };
    return { client, pushes, placed };
  }

  async function servicesWorld(host: { runsc: boolean }) {
    const u = fakeUpdater(host);
    const x = (sw = await settingsWorld({ updater: u.client }));
    const declared = {
      voice: { whisper: { image: `ghcr.io/aiden-hq/voice-whisper@sha256:${"f".repeat(64)}`, port: 9000, limits: { memory: "2g", cpus: 2 } } },
      svc: { echo: { image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "${settings.svc_greeting}", TZ: "${settings.timezone}" }, volume: true, limits: { memory: "256m", cpus: 0.5 } } },
      // An official module whose server is the module door while it self-hosts (Primer's shape).
      pr: { server: { image: `ghcr.io/aiden-hq/pr-server@sha256:${"e".repeat(64)}`, port: 3000, share: true, when: { pr_mode: "self-host" }, limits: { memory: "1g", cpus: 1 } } },
      svc3: { worker: { image: `registry.example/tool@sha256:${"3".repeat(64)}`, port: 9000, limits: { memory: "512m", cpus: 1 } } },
    };
    await x.addModule(moduleFacts("voice", { foreign: true }));
    await x.addModule(moduleFacts("mon", { foreign: true, settings: { mon_url: { title: "URL", type: "string", max: 100, default: "" }, mon_mode: { title: "Mode", type: "string", max: 20, default: "off" } }, serviceSettings: ["mon_mode", "mon_url", "owner_email", "timezone"] }));
    await x.addModule(moduleFacts("svc", { tier: "local", foreign: true, settings: { svc_greeting: { title: "Greeting", type: "string", max: 100, default: "hello" } }, serviceSettings: ["svc_greeting", "timezone"] }));
    await x.addModule(moduleFacts("pr", { foreign: true, settings: { pr_mode: { title: "Mode", type: "string", max: 20, default: "connect" } }, serviceSettings: ["pr_mode"] }));
    await x.addModule(moduleFacts("svc3", { tier: "third-party", foreign: true }));
    for (const [name, s] of Object.entries(declared)) await x.q("update core.modules set services = $3 where workspace_id = $1 and name = $2", [x.ws, name, JSON.stringify(s)]);
    const turn = async (module: string, on: boolean) => {
      const rev = await x.rev(`module:${module}`);
      // A third-party module runs only at a pinned marketplace source.
      const value = module === "svc3" && on ? { on, source: { marketplace: "m", url: "https://github.com/acme/m.git", path: "", sha: "a".repeat(40) } } : { on };
      const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "module", module }, value, base: rev }], "board");
      if ("kind" in r) throw new Error(r.why);
      const n = u.pushes.length;
      await until(`the updater got ${module} ${on ? "on" : "off"}`, async () => u.pushes.length > n);
    };
    const set = async (key: string, value: unknown) => {
      const r = await x.s.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "setting", key }, value, base: await x.rev(`setting:${key}`) }], "board");
      if ("kind" in r) throw new Error(r.why);
      const n = u.pushes.length;
      await until(`the updater got ${key}`, async () => u.pushes.length > n);
    };
    return { x, u, turn, set };
  }

  test("official services stay on foreign_enabled; enable names the image digest and disable stops the service", async () => {
    const { u, turn, set } = await servicesWorld({ runsc: true });
    await turn("voice", true);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], module_services: [] });
    await turn("svc", true);
    expect(u.pushes.at(-1)?.foreign_enabled).toEqual(["voice"]);
    expect(u.pushes.at(-1)?.module_services).toEqual([
      // A setting the catalog gives another owner (here the core's timezone) never reaches the module's container.
      { module: "svc", service: "echo", tier: "local", image: `registry.example/echo@sha256:${"1".repeat(64)}`, port: 8080, env: { GREETING: "hello", TZ: "" }, volume: true, limits: { memoryMb: 256, cpus: 0.5, pids: 512 } },
    ]);
    expect(u.placed.at(-1)).toEqual({ "svc.echo": `runsc registry.example/echo@sha256:${"1".repeat(64)}` });
    // Saving a setting the service reads is pushed, with the value as of that revision.
    // A value is text: no replacement pattern in it is read.
    await set("svc_greeting", "hey $& $$ $1");
    expect(u.pushes.at(-1)?.module_services[0]?.env).toEqual({ GREETING: "hey $& $$ $1", TZ: "" });
    await turn("svc", false);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], module_services: [] });
  }, 60_000);

  test("an enabled module the kernel has not loaded is held for the updater, never left out; a module turned off is not held", async () => {
    const { x, u, turn } = await servicesWorld({ runsc: true });
    // Enabled, but refused (or not loaded yet): the push must not read as "off".
    await x.q("insert into core.modules (workspace_id, name, tier, digest, state, why, enabled) values ($1, 'ghost', 'official', 'd', 'refused', 'did not load', true)", [x.ws]);
    await turn("voice", true);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["voice"], foreign_hold: ["ghost"] });
    await x.q("update core.modules set enabled = false where workspace_id = $1 and name = 'ghost'", [x.ws]);
    await turn("voice", false);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: [], foreign_hold: [] });
  }, 60_000);

  test("the updater is told a module door exists only while an enabled official module's share service runs", async () => {
    const { u, turn, set } = await servicesWorld({ runsc: true });
    await turn("voice", true);
    expect(u.pushes.at(-1)).toMatchObject({ module_door: false });
    // Enabled but not self-hosting: its `when` does not hold, so there is no door (and 8447 stays closed).
    await turn("pr", true);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["pr", "voice"], module_door: false });
    await set("pr_mode", "self-host");
    expect(u.pushes.at(-1)).toMatchObject({ module_door: true });
    await turn("pr", false);
    expect(u.pushes.at(-1)).toMatchObject({ module_door: false });
  }, 60_000);

  test("a third-party service without runsc stays disabled with the fix, and a local service without runsc runs on runc", async () => {
    const { u, turn } = await servicesWorld({ runsc: false });
    await turn("svc", true);
    await turn("svc3", true);
    expect(u.placed.at(-1)).toEqual({
      "svc.echo": `runc registry.example/echo@sha256:${"1".repeat(64)}`,
      "svc3.worker": "disabled: install gVisor (runsc) to run this module's service; see the install guide",
    });
    expect(u.pushes.at(-1)?.module_services.map((s) => [s.module, s.tier])).toEqual([["svc", "local"], ["svc3", "third-party"]]);
  }, 60_000);

  test("an official module's services get the values of the settings they read: their own, and the owner's name and email", async () => {
    const { u, turn, set } = await servicesWorld({ runsc: true });
    await set("owner_email", "ada@example.com");
    await turn("mon", true);
    // The core's timezone is not the module's, so it is never sent; the owner's email is.
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: ["mon"], foreign_env: { mon: { mon_mode: "off", mon_url: "", owner_email: "ada@example.com" } } });
    expect(Object.keys(u.pushes.at(-1)?.foreign_env.mon ?? {})).not.toContain("timezone");
    // A change to one is pushed, as of its revision.
    await set("mon_mode", "on");
    expect(u.pushes.at(-1)?.foreign_env).toEqual({ mon: { mon_mode: "on", mon_url: "", owner_email: "ada@example.com" } });
    await turn("mon", false);
    expect(u.pushes.at(-1)).toMatchObject({ foreign_enabled: [], foreign_env: {} });
  }, 60_000);
});
