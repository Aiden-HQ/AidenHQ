import { expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { join } from "node:path";
import { AppRequestRefused, type AppPort, type AppSpec, type AppStatus } from "../../launcher/protocol.ts";
import { type Actor } from "../../src/kinds/index.ts";
import { close, comment, createTask, reopen } from "../../src/work/index.ts";
import { GATE_HEADER, gateSecret, identityKeys } from "../../src/modhost/index.ts";
import { appsPart } from "../../src/apps/index.ts";
import { external } from "../fixture.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { USERS } from "@aidenhq/core-sdk";
import { USERS as GITHUB_USERS } from "../../modules/github/src/decl.ts";
import { appsImages, appsOfficial, gateFor } from "../apps-world.ts";
import { resultText } from "../../src/tool-text/index.ts";

// Phase 3b Task 9, the apps platform's data tools: an app's own API (`app_query` reads, `app_api` callers), the warehouse reads
// and each agent's own cursor, the in-app requests and each viewer's own thread, people roles, one-off scripts, the Studio's
// build records and the librarian's identity decisions. Real module, real Postgres; the launcher and the app's own server are
// faked at their ports.

const OFFICIAL = join(fixtures, "apps-run/official");
const LOCAL = join(fixtures, "apps-data/local");
const noCalls = { scopes: async () => [], start: async () => ({}), fetch: async () => ({}), summonCheck: async () => "ok", webhook: async () => ({}), listen: async () => ({}) };

type Sent = { url: string; method: string; headers: Record<string, string>; body?: string; gen: number };
// A source's people table as the real sources declare it (the SDK's USERS; GitHub's own): a table readers see directly.
const usersDecl = (name: string) => ({
  name,
  tables: [{ ...(name === "github" ? GITHUB_USERS : USERS) }],
  views: [],
  reads: {},
  cursor: "time" as const,
  overlapMs: 0,
  historyDays: 1,
  everyMs: 60_000,
});

async function makeWorld(o: { run?: boolean; runWaitMs?: number; hold?: Promise<void>; answerAfterMs?: number } = {}) {
  const official = appsOfficial(OFFICIAL);
  const sent: Sent[] = [];
  const answer0 = { status: 200, headers: { "content-type": "application/json", "set-cookie": "sid=secret", "x-app": "1" } as Record<string, string | string[]>, body: JSON.stringify({ items: [{ id: 1 }] }) };
  const answer = { ...answer0, headers: { ...answer0.headers } };
  // A script named `slow` waits for this to resolve.
  const held = { promise: o.hold ?? Promise.resolve() };
  const budgets: number[] = [];
  const ran: { name: string; gen: number; script: string; timeoutMs: number }[] = [];
  // The workspace-write port: what the kernel's export host call would put into an attempt's own volume.
  const files = new Map<string, Uint8Array>();
  const boxes: { sandbox: string; gen: number }[] = [];
  const exportState: { fail: boolean; hold: Promise<void> | undefined; entered: (() => void) | undefined } = { fail: false, hold: undefined, entered: undefined };
  const status: AppStatus = { gen: 3, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: "10.232.0.5:8090", startedAt: new Date().toISOString() };
  const port: AppPort = {
    start: async (_n: string, gen: number, _s: AppSpec) => ({ ...status, gen }),
    stop: async () => undefined,
    pull: async (ref) => ref,
    status: async () => status,
    logs: async () => "",
    // The launcher sends to the address it inspects; the routed address stands in for it here.
    request: async (_n, gen, r, at) => {
      if (r.path.startsWith("/api/agent/gone")) throw new AppRequestRefused("app run app-tracker is not running generation 3");
      sent.push({ url: `http://10.232.0.5:8080${r.path}`, method: r.method, headers: r.headers, ...(r.body !== undefined ? { body: r.body } : {}), gen });
      if (at?.timeoutMs !== undefined) budgets.push(at.timeoutMs);
      // The app commits the write and answers late; the launcher aborts it once the caller's own budget runs out.
      if (o.answerAfterMs !== undefined) {
        if ((at?.timeoutMs ?? 0) <= o.answerAfterMs) throw new Error("this operation was aborted");
        await new Promise((r) => setTimeout(r, o.answerAfterMs));
      }
      return { ...answer };
    },
    ...(o.run === false ? {} : { run: async (name, gen, script, timeoutMs) => { ran.push({ name, gen, script, timeoutMs }); if (script === "slow") await held.promise; return { exitCode: 0, timedOut: false, output: `ran ${script}` }; } }),
    restore: async () => Promise.reject(new Error("nothing kept")),
    release: async () => undefined,
  };
  const images = appsImages(async () => ({ image: `example.test/x@sha256:${"a".repeat(64)}`, sha: "a".repeat(40) }));
  const sourceVault = memVault();
  const w = await hostWorld({
    http: true,
    livenessMs: 20_000,
    dirs: { official, local: LOCAL },
    parts: { apps: appsPart },
    apps: {
      port,
      door: gateFor(port, () => w.vault.vault),
      images,
      toolsUrl: "http://gate:3130/apps/v1",
      workspace: {
        write: async (box, name, data) => {
          if (exportState.fail) throw new Error("the workspace write failed");
          exportState.entered?.();
          if (exportState.hold) await exportState.hold;
          boxes.push(box);
          files.set(name, data);
          return { file: `/workspace/.aidenhq/exports/${name}`, bytes: data.length };
        },
        remove: async (_box, name) => void files.delete(name),
      },
      ...(o.runWaitMs === undefined ? {} : { runWaitMs: o.runWaitMs }),
    },
    sources: { loaded: [{ module: "tracker", connection: "apps", decl: testDecl() }, { module: "tracker", connection: "apps", decl: usersDecl("slack") }, { module: "tracker", connection: "apps", decl: usersDecl("github") }], calls: noCalls, vault: sourceVault },
  });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  const http = w.core.http;
  if (!http) throw new Error("no listener");
  await w.q("update core.apps set address = '10.232.0.5:8080', gen = 3 where workspace_id = $1 and name = 'tracker'", [w.ws]);
  let n = 0;
  const as = (agent: string, module = "tracker") => ({ module, agent });
  const read = async (tool: string, args: Record<string, unknown>, by = as("reader-bot")) => {
    const r = await w.host.readAs(by, { connection: "apps", tool, args }, "external");
    if (r.kind !== "ok") throw new Error(`${tool}: ${r.kind === "refused" ? `${r.code}: ${r.why}` : JSON.stringify(r)}`);
    return r.result;
  };
  const write = async (tool: string, args: Record<string, unknown>, by = as("tracker-bot")) => {
    const r = await w.core.writes.moduleWrite(w.ws, { ...by, authority: "external", key: `t${n++}`, connection: "apps", tool, args });
    // A refusal the module documents as changing nothing is a failed write, in the module's words.
    if (r.kind === "failed") return { ok: false, error: r.error };
    if (r.kind !== "ok") throw new Error(`${tool}: ${r.kind === "refused" ? `${r.code}: ${r.why}` : JSON.stringify(r)}`);
    return r.result;
  };
  // The write's own failure text (a tool that refuses is a failed write, not an exception).
  const fails = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    return undefined;
  };
  // A tool's own logic as an agent's attempt would reach it, without the policy gates in front (a destructive write is reviewed in an attempt).
  const direct = (tool: string, args: Record<string, unknown>, by: { module: string; agent: string }) =>
    w.host.workers.invoke("apps-platform", `tool:apps.${tool}`, args, 60_000, { by, bound: { connection: "apps", account: "default" } });
  const gate = (path: string, body: unknown, key = gateSecret(w.vault.vault)) =>
    fetch(`${http.url}${path}`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: key }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => undefined) }));
  const share = (host = "tracker.team.example.com", defaultRole = "member") => w.q("insert into core.app_access (workspace_id, app, host, default_role) values ($1, 'tracker', $2, $3) on conflict (workspace_id, app) do update set host = excluded.host", [w.ws, host, defaultRole]);
  const agentId = async (key: string) => String((await w.q("select id from core.agents where workspace_id = $1 and key = $2", [w.ws, key]))[0]?.id);
  const mod = (sql: string, params: unknown[] = []) => w.db.owner.pool.query(sql.replaceAll("<m>", '"mod_apps_platform"'), params).then((r) => r.rows);
  // Each test of a shared world starts from the launcher's answers as they were (`sharedWorld` puts the rows back).
  const reset = async () => {
    sent.length = 0;
    ran.length = 0;
    budgets.length = 0;
    files.clear();
    boxes.length = 0;
    exportState.fail = false;
    exportState.hold = undefined;
    exportState.entered = undefined;
    Object.assign(answer, { ...answer0, headers: { ...answer0.headers } });
  };
  return { ...w, sent, answer, ran, files, boxes, exportState, port, as, read, write, direct, fails, gate, share, agentId, mod, status, held, budgets, reset };
}
type DataWorld = Awaited<ReturnType<typeof makeWorld>>;
const reset = (w: DataWorld) => w.reset();
// The file's worlds: most tests share one; each of these needs a world of its own configuration, or leaves one unfit to reuse.
const worlds = {
  shared: sharedWorld(() => makeWorld(), reset),
  refusing: sharedWorld(() => makeWorld(), reset, { single: true }),
  slow: sharedWorld(() => makeWorld({ runWaitMs: 100 }), reset, { single: true }),
  noRun: sharedWorld(() => makeWorld({ run: false }), reset, { single: true }),
  late: sharedWorld(() => makeWorld({ answerAfterMs: 40 }), reset, { single: true }),
};
const dataWorld = (which: keyof typeof worlds = "shared") => worlds[which]();

// The vault name of an app's own token.
const appTokenSecret = (app: string) => `apps/${app}/AIDENHQ_APP_TOKEN`;
const claims = (r: Sent) => JSON.parse(Buffer.from((r.headers["x-aidenhq-identity"] ?? "").split(".")[1] ?? "", "base64url").toString());
const signedByApps = (a: DataWorld, token: string) => {
  const keys: { keys: { iss: string; kid: string; x: string; kty: "OKP"; crv: "Ed25519" }[] } = JSON.parse(identityKeys(a.vault.vault));
  const k = keys.keys.find((x) => x.iss === "aidenhq-apps");
  if (!k) throw new Error("no apps key");
  const [head = "", body = "", sig = ""] = token.split(".");
  return JSON.parse(Buffer.from(head, "base64url").toString()).kid === k.kid && verify(null, Buffer.from(`${head}.${body}`), createPublicKey({ key: { kty: k.kty, crv: k.crv, x: k.x }, format: "jwk" }), Buffer.from(sig, "base64url"));
};

test("app_query reads api.reads for any granted agent; app_api only for declared callers", async () => {
  const a = await dataWorld();
  // A reader that is neither the owner nor a caller reads under api.reads, as a read-only identity named for it.
  const text = String(await a.read("app_query", { name: "tracker", path: "/api/read/items?status=open" }));
  expect(text).toStartWith("tracker GET /api/read/items?status=open -> 200\n<untrusted source=\"tracker app data\">");
  expect(a.sent.map((r) => `${r.method} ${r.url}`)).toEqual(["GET http://10.232.0.5:8080/api/read/items?status=open"]);
  const first = a.sent[0];
  if (!first) throw new Error("nothing sent");
  // To the routed generation, which the launcher checks is the one running.
  expect(first.gen).toBe(3);
  expect(claims(first)).toMatchObject({ iss: "aidenhq-apps", aud: "tracker", sub: "agent:reader-bot", kind: "agent", role: "member", methods: ["GET"], path: "/api/read/items", idp: "aidenhq-apps" });
  expect(signedByApps(a, first.headers["x-aidenhq-identity"] ?? "")).toBe(true);
  // Never outside the read prefixes, never a traversal, never an app that serves none, nor one that isn't running.
  for (const path of ["/api/agent/x", "/api/reader", "/api/read/../agent", "api/read"]) expect(await a.fails(() => a.read("app_query", { name: "tracker", path }))).toBeDefined();
  expect(await a.fails(() => a.read("app_query", { name: "tracker", path: "/api/agent/x" }))).toContain("isn't under tracker's read paths (/api/read)");
  expect(await a.fails(() => a.read("app_query", { name: "ledger", path: "/api/read" }))).toContain("serves no read API");
  await a.q("update core.apps set address = null where workspace_id = $1 and name = 'tracker'", [a.ws]);
  expect(await a.fails(() => a.read("app_query", { name: "tracker", path: "/api/read/items" }))).toContain("isn't running");
  await a.q("update core.apps set address = '10.232.0.5:8080', gen = 3 where workspace_id = $1 and name = 'tracker'", [a.ws]);
  expect(a.sent).toHaveLength(1);

  // A request the launcher refused before sending is a refusal, never a write of unknown outcome.
  expect(await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agent/gone", body: {} })).toMatchObject({ ok: false, error: expect.stringContaining("not sent") });

  // A long answer is paged and fenced; the token and the app's session headers never reach the agent.
  a.answer.body = "x".repeat(9000);
  const page = String(await a.read("app_query", { name: "tracker", path: "/api/read/big" }));
  expect(page).toContain("more: cursor 8000");
  expect(String(await a.read("app_query", { name: "tracker", path: "/api/read/big", cursor: 8000 }))).not.toContain("more: cursor");

  // app_api is for the declared callers: the reader is not one, the owner is (a plain caller, under api.paths).
  expect(await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agent/items", body: { t: 1 } }, a.as("reader-bot"))).toMatchObject({ ok: false, error: expect.stringContaining("may not call tracker's API (callers: tracker-bot, scoped-bot)") });
  a.answer.body = JSON.stringify({ ok: true });
  const done = await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agent/items", body: { t: 1 } });
  expect(done).toMatchObject({ status: 200, headers: { "content-type": "application/json", "x-app": "1" }, body: { ok: true } });
  expect(JSON.stringify(done)).not.toContain("sid=secret");
  const post = a.sent.at(-1);
  if (!post) throw new Error("nothing sent");
  expect(post).toMatchObject({ method: "POST", url: "http://10.232.0.5:8080/api/agent/items", body: JSON.stringify({ t: 1 }) });
  // One signer (app-identity.ts agentSigner): the same `idp` as an app identity's agent token.
  expect(claims(post)).toMatchObject({ sub: "agent:tracker-bot", role: "admin", methods: ["POST"], path: "/api/agent/items", idp: "aidenhq-apps" });
  expect(JSON.stringify(done)).not.toContain(post.headers["x-aidenhq-identity"] ?? "no token");
  // A read path is refused before dispatch and the refusal names app_query; an out-of-scope path does not.
  const sentBeforeRead = a.sent.length;
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/read/items" })).toMatchObject({ ok: false, error: expect.stringContaining("app_query") });
  expect(a.sent).toHaveLength(sentBeforeRead);
  const publicRefusal = await a.write("app_api", { name: "tracker", method: "POST", path: "/api/public/x" });
  expect(publicRefusal).toMatchObject({ ok: false, error: expect.stringContaining("isn't under tracker's agent API paths") });
  expect(JSON.stringify(publicRefusal)).not.toContain("app_query");
  // An object caller keeps to its one route; as member a plain caller reaches the app's member paths.
  const scoped = a.as("scoped-bot");
  await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agent/items/7/close" }, scoped);
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items/7/close" }, scoped)).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  expect(await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agent/items" }, scoped)).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  await a.write("app_api", { name: "tracker", method: "POST", path: "/api/public/vote", role: "member" });
  expect(claims(a.sent.at(-1) ?? first)).toMatchObject({ role: "member", path: "/api/public/vote" });
  // An authorized member call can still GET a read path, keeping response headers that app_query does not return.
  const memberRead = await a.write("app_api", { name: "tracker", method: "GET", path: "/api/read/items", role: "member" });
  expect(memberRead).toMatchObject({ status: 200, headers: { "x-app": "1" } });
  expect(claims(a.sent.at(-1) ?? first)).toMatchObject({ role: "member", methods: ["GET"], path: "/api/read/items" });
  // Paths: a member keeps the caller gate and its traversal check; a route entry is a method and whole segments; a bare entry is a prefix on a segment boundary.
  const asMember = (name: string, path: string, who = a.as("tracker-bot")) => a.write("app_api", { name, method: "POST", path, role: "member" }, who);
  expect(await asMember("tracker", "/api/public/x", a.as("reader-bot"))).toMatchObject({ ok: false, error: expect.stringContaining("may not call") });
  expect(await asMember("tracker", "/api/public/x", scoped)).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  expect(await asMember("tracker", "/api/../etc")).toMatchObject({ ok: false, error: expect.stringContaining("bad path") });
  const scopedTo = (method: string, path: string) => a.write("app_api", { name: "tracker", method, path }, scoped);
  expect(await scopedTo("POST", "/api/agent/items/7/open")).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  expect(await scopedTo("POST", "/api/agent/items//close")).toMatchObject({ ok: false, error: expect.stringContaining("bad path") });
  expect(await scopedTo("POST", "/api/agent/items/7/close/extra")).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  expect(await scopedTo("GET", "/api/agent/notesx")).toMatchObject({ ok: false, error: expect.stringContaining("caller's own paths") });
  expect(await a.write("app_api", { name: "tracker", method: "POST", path: "/api/agentx" })).toMatchObject({ ok: false, error: expect.stringContaining("isn't under tracker's agent API paths") });
  expect(await a.write("app_api", { name: "ledger", method: "GET", path: "/api/agent" })).toMatchObject({ ok: false, error: expect.stringContaining("has no agent API") });
  for (const bad of ["/a//b", "/api/agent/./b", "/api/agent%2fb", "/api/agent/x?a=1?b", "/api/agent/x y"]) expect(await a.write("app_api", { name: "tracker", method: "POST", path: bad })).toMatchObject({ ok: false, error: expect.stringContaining("bad ") });
  expect(await a.fails(() => a.read("app_query", { name: "tracker", path: "/api/read/../agent" }))).toContain("bad path");
  // An app that is not declared, or is switched off, is no app.
  expect(await a.write("app_api", { name: "nope", method: "GET", path: "/x" })).toMatchObject({ ok: false, error: expect.stringContaining("no enabled app nope") });
}, 120_000);

test("a ':' path segment reaches dispatch for app_api and app_query; traversal, escapes and malformed paths are refused", async () => {
  const a = await dataWorld();
  const id = "abc-2026-12-26T16:15:06Z";
  // ':' is a legal RFC 3986 path character (an id can embed an ISO timestamp): both data tools accept it and dispatch.
  const api = await a.write("app_api", { name: "tracker", method: "POST", path: `/api/agent/incidents/${id}`, body: { t: 1 } });
  expect(api).toMatchObject({ status: 200 });
  expect(a.sent.at(-1)).toMatchObject({ method: "POST", url: `http://10.232.0.5:8080/api/agent/incidents/${id}` });
  const query = String(await a.read("app_query", { name: "tracker", path: `/api/read/incidents/${id}` }));
  expect(query).toContain(`GET /api/read/incidents/${id} -> 200`);
  expect(a.sent.at(-1)).toMatchObject({ method: "GET", url: `http://10.232.0.5:8080/api/read/incidents/${id}` });
  // The refusals hold: empty segments, dot segments, '%' escapes, a second '?', whitespace, fragments and non-ASCII.
  for (const bad of ["/api/agent//x", "/api/agent/../x", "/api/agent/..;/admin", "/api/agent/;x/admin", "/api/agent/a%2fb", "/api/agent/x?a=1?b", "/api/agent/x y", "/api/agent/x#frag", "/api/agent/x\u00e9"]) {
    expect(await a.write("app_api", { name: "tracker", method: "POST", path: bad }), bad).toMatchObject({ ok: false, error: expect.stringContaining("bad ") });
    expect(await a.fails(() => a.read("app_query", { name: "tracker", path: bad.replace("/api/agent/", "/api/read/") })), bad).toContain("bad ");
  }
}, 120_000);

test("an app_api call forwards a budget past 30 s and records the answer delivered, with no owner confirmation", async () => {
  const a = await dataWorld("late");
  const agent = String((await a.q("select id from core.agents where workspace_id = $1 and key = 'tracker-bot'", [a.ws]))[0]?.id);
  const results: unknown[] = [];
  a.bodies.set(agent, async (at) => {
    results.push(await at.tool("score", { connection: "apps", tool: "app_api", args: { name: "tracker", method: "POST", path: "/api/agent/items", body: { t: 1 } }, detachDecision: true }));
    return {};
  });
  const task = await a.task(agent as never);
  await a.settled(task);
  expect(results).toEqual([{ kind: "ok", result: expect.objectContaining({ status: 200 }) }]);
  // The app_api call hands the launcher its own remaining budget, so the late answer is read instead of aborted at a fixed cap.
  expect(a.budgets.at(-1)).toBeGreaterThan(30_000);
  expect(await a.q("select state, wait_task from core.writes where workspace_id = $1 and connection = 'apps' and tool = 'app_api'", [a.ws])).toEqual([{ state: "delivered", wait_task: null }]);
  expect(await a.q("select 1 from core.tasks where workspace_id = $1 and title = 'Confirm whether apps.app_api was delivered'", [a.ws])).toEqual([]);
}, 120_000);

test("an app no deploy has landed on, or whose module isn't loaded, reads as unknown, never as a confirmed outage", async () => {
  const a = await dataWorld("refusing");
  const maint = a.as("app-maintainer", "apps-platform");
  // After a cutover the app has no generation on this core yet (and nothing routed): pending its first deploy, not stopped.
  await a.q("update core.apps set address = null, gen = null where workspace_id = $1 and name = 'tracker'", [a.ws]);
  await a.mod("delete from <m>.deploys where app = 'tracker'");
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items" })).toMatchObject({ ok: false, error: expect.stringContaining("has no generation on this core yet") });
  expect(await a.read("app_status", { name: "tracker" }, maint)).toMatchObject({ deploys: [], pending_first_deploy: true });
  expect(JSON.stringify(await a.read("app_list", {}, maint))).toContain('"pending_first_deploy":true');
  expect(await a.read("app_check", { name: "tracker" }, maint)).toMatchObject({ ok: false, pending_first_deploy: true, checks: [{ findings: [{ hard: false }] }] });
  expect(await a.write("app_restart", { name: "tracker" }, maint)).toMatchObject({ ok: false, detail: expect.stringContaining("has no generation on this core yet") });
  // A stateful app gets no first deploy from the reconciler, even with auto_deploy on: it is told to deploy it, not to wait.
  await a.q(`update core.apps set decl = decl || '{"stateful": true, "auto_deploy": true}'::jsonb where workspace_id = $1 and name = 'tracker'`, [a.ws]);
  expect(await a.write("app_restart", { name: "tracker" }, maint)).toMatchObject({ ok: false, detail: expect.stringContaining("does not deploy itself") });
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items" })).toMatchObject({ ok: false, error: expect.stringContaining("does not deploy itself") });
  await a.q(`update core.apps set decl = decl - 'stateful' - 'auto_deploy' where workspace_id = $1 and name = 'tracker'`, [a.ws]);
  // An app the reconciler never deploys (no repository to build from) is told to deploy it, not to wait.
  await a.q("update core.apps set decl = decl - 'repo' - 'own_repo' where workspace_id = $1 and name = 'tracker'", [a.ws]);
  expect(await a.write("app_restart", { name: "tracker" }, maint)).toMatchObject({ ok: false, detail: expect.stringContaining("does not deploy itself") });
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items" })).toMatchObject({ ok: false, error: expect.stringContaining("does not deploy itself") });
  // A first deploy that was attempted and failed is not "pending": waiting would not change it.
  await a.mod("insert into <m>.deploys (app, gen, image, kind, state, detail) values ('tracker', 1, 'img', 'deploy', 'failed', 'health check failed')");
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items" })).toMatchObject({ ok: false, error: expect.stringContaining("its first deploy did not get running") });
  expect(await a.read("app_query", { name: "tracker", path: "/api/read/items" }, maint).then(String, (e: unknown) => String(e))).toContain("its first deploy did not get running");
  await a.mod("delete from <m>.deploys where app = 'tracker'");
  // A module that isn't loaded right now (restarting, refused) leaves its app unavailable and still listed, not "no enabled app".
  await a.q("update core.modules set state = 'refused', why = 'reload failed' where workspace_id = $1 and name = 'tracker'", [a.ws]);
  expect(await a.write("app_api", { name: "tracker", method: "GET", path: "/api/agent/items" })).toMatchObject({ ok: false, error: expect.stringContaining("module tracker isn't loaded") });
  expect(await a.read("app_list", {}, maint)).toEqual(expect.arrayContaining([expect.objectContaining({ name: "tracker", unavailable: expect.stringContaining("isn't loaded") })]));
}, 120_000);

test("an app reaches no apps tool through its calls: the apps connection opens none to apps", async () => {
  const a = await dataWorld();
  // tracker declares calls: apps: [warehouse_query]; its credential is live, and the tool is refused before anything runs.
  const token = a.vault.vault.get(appTokenSecret("tracker")) ?? "";
  expect(token).toStartWith("ahqa_");
  const res = await fetch(`${a.core.http?.url}/apps/v1/c/apps/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [GATE_HEADER]: gateSecret(a.vault.vault) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "warehouse_query", arguments: { sql: "select 1" } } }),
  });
  const body: { error?: { message: string }; result?: unknown } = await res.json();
  expect(body.error?.message).toContain("does not let apps call warehouse_query");
  expect(body.result).toBeUndefined();
}, 120_000);

const message = (a: DataWorld, channel: string, ts: string, text: string, baseline = false) =>
  a.db.owner.pool.query("insert into src_test.message (workspace_id, channel_id, ts, user_id, text, baseline, deleted) values ($1, $2, $3, 'U1', $4, $5, false)", [a.ws, channel, ts, text, baseline]);

test("a source nothing here fills says so beside its empty answer; one an app or a saved copy fills never does", async () => {
  const a = await dataWorld();
  const reader = a.as("reader-bot");
  const q = (sql: string) => a.read("warehouse_query", { sql }) as Promise<{ rows: unknown[]; note?: string }>;
  const count = async () => (await q("select count(*)::int as n from src_test.messages")).note;
  await a.db.owner.pool.query("delete from src_test.message");
  // The tracker app reads this source, so the kernel fills it: empty, it may be a real fault.
  expect(await count()).toBeUndefined();
  const [app] = await a.q("select decl->'sources' as sources from core.apps where name = 'tracker'");
  const sources = (v: unknown) => a.q("update core.apps set decl = jsonb_set(decl, '{sources}', $1) where name = 'tracker'", [JSON.stringify(v)]);
  await sources([]);
  try {
    // As an agent meets it: through the view, or through the catalog.
    expect(await count()).toContain("a choice, not a fault");
    expect((await q("select relname from pg_stat_all_tables where schemaname = 'src_test'")).note).toContain("src_test holds nothing");
    expect(((await a.read("source_new", { view: "src_test.messages" }, reader)) as { note?: string }).note).toContain("src_test holds nothing");
    expect(await a.fails(() => a.read("source_new", { view: "src_test.messages", channels: ["C9"] }, reader))).toContain("a choice, not a fault");
    expect((await q("select 1 as one")).note).toBeUndefined();
    // A saved copy that is on, or rows it still holds, are never explained away.
    const bulk = (on: boolean) => a.q("insert into core.connections (workspace_id, name, module, transport, status, bulk_ingest) values ($1, 'apps', 'tracker', '{\"kind\":\"http\"}', 'connected', $2) on conflict (workspace_id, name) do update set bulk_ingest = $2", [a.ws, on]);
    await bulk(true);
    expect(await count()).toBeUndefined();
    await bulk(false);
    expect(await count()).toContain("a choice");
    await message(a, "C1", "1", "first");
    expect(await count()).toBeUndefined();
  } finally {
    await sources(app?.sources);
  }
});

test("the warehouse reads as the agents' reader, and each agent keeps its own cursor", async () => {
  const a = await dataWorld();
  await message(a, "C1", "1", "old backfill", true);
  await message(a, "C1", "2", "first");
  await message(a, "C2", "3", "second");
  // warehouse_query: the views granted to agents, read-only; the tables behind them and everything else are refused.
  const q = (sql: string, extra: Record<string, unknown> = {}) => a.read("app_query" === sql ? "app_query" : "warehouse_query", { sql, ...extra });
  expect(await q("select channel_id, text from src_test.messages where not baseline order by seq")).toEqual({ rows: [{ channel_id: "C1", text: "first" }, { channel_id: "C2", text: "second" }], truncated: false });
  for (const bad of ["select * from src_test.message", "select * from core.apps", "select * from core.app_tokens", "delete from src_test.message", "select 1; select 2"]) expect(await a.fails(() => q(bad))).toBeDefined();
  expect(await a.fails(() => q("select * from src_test.message"))).toContain("permission denied");
  expect(await a.fails(() => q("select * from core.apps"))).toContain("permission denied");
  // A name that does not exist is answered with the ones that do: the schema's readable views (with or without `seq`), a view's columns.
  expect(await a.fails(() => q("select * from src_test.message_list"))).toMatch(/does not exist\. src_test has .*\bmessages\b/);
  expect(await a.fails(() => q('select m.body from "src_test"."messages" m'))).toMatch(/does not exist\. src_test\.messages has .*\bchannel_id\b.*\btext\b/);
  // A page holds whole rows; `more` reads on.
  const page = (await q("select seq, text from src_test.messages order by seq", { limit: 2 })) as { rows: unknown[]; more?: string };
  expect(page.rows).toHaveLength(2);
  expect(page.more).toContain("call again with cursor 2");
  expect(((await q("select seq, text from src_test.messages order by seq", { limit: 2, cursor: 2 })) as { rows: unknown[] }).rows).toHaveLength(1);

  // source_new: oldest first, baseline rows left out; the cursor is the agent's own and moves only on its own ack.
  const reader = a.as("reader-bot");
  const owner = a.as("tracker-bot");
  const first = (await a.read("source_new", { view: "src_test.messages" }, reader)) as { rows: { text: string }[]; cursor: string; more: boolean };
  expect(first.rows.map((r) => r.text)).toEqual(["first", "second"]);
  expect(first.more).toBe(false);
  const firstSeq = Number(first.cursor.slice(first.cursor.indexOf(":") + 1));
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: first.cursor }, reader)).toEqual({ view: "src_test.messages", cursor: first.cursor });
  const readerCursor = () => a.mod("select seq::int as seq from <m>.cursors where agent = 'reader-bot' and view = 'src_test.messages' and filter_key = ''");
  expect(await readerCursor()).toEqual([{ seq: firstSeq }]);
  // An equal or lower prefix ack stays legal and never moves the cursor back.
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: `src_test.messages:${firstSeq - 1}` }, reader)).toEqual({ view: "src_test.messages", cursor: `src_test.messages:${firstSeq - 1}` });
  expect(await readerCursor()).toEqual([{ seq: firstSeq }]);
  expect(((await a.read("source_new", { view: "src_test.messages" }, reader)) as { rows: unknown[] }).rows).toEqual([]);
  await message(a, "C1", "4", "third");
  // A cursor above the last page served, but still within the view, is refused and moves nothing.
  const newest = Number((await a.mod("select max(seq)::int as seq from src_test.messages"))[0]?.seq);
  expect(newest).toBeGreaterThan(firstSeq);
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: `src_test.messages:${newest}` }, reader)).toMatchObject({ ok: false, error: expect.stringContaining("past what source_new served for src_test.messages (unfiltered)") });
  expect(await readerCursor()).toEqual([{ seq: firstSeq }]);
  expect(((await a.read("source_new", { view: "src_test.messages" }, reader)) as { rows: { text: string }[] }).rows.map((r) => r.text)).toEqual(["third"]);
  // A served position left above the newest row by a seq reset (1000 while the view tops at 50) must not let an ack skip this epoch.
  await a.mod("update <m>.served_cursors set seq = $1 where agent = 'reader-bot' and view = 'src_test.messages' and filter_key = ''", [newest + 1000]);
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: `src_test.messages:${newest}` }, reader)).toMatchObject({ ok: false, error: expect.stringContaining("no source_new read has served a cursor") });
  expect(await readerCursor()).toEqual([{ seq: firstSeq }]);
  // Another agent still starts at the beginning: acking moved only the reader's own cursor.
  expect(((await a.read("source_new", { view: "src_test.messages" }, owner)) as { rows: unknown[] }).rows).toHaveLength(3);
  expect(await a.mod("select agent, view, filter_key from <m>.cursors order by agent")).toEqual([{ agent: "reader-bot", view: "src_test.messages", filter_key: "" }]);
  // include_baseline reads the backfill too; a limit pages with `more`.
  expect(((await a.read("source_new", { view: "src_test.messages", include_baseline: true, limit: 2 }, owner)) as { rows: unknown[]; more: boolean }).more).toBe(true);

  // A filtered read keeps its own cursor and only real scope values; an unknown one names the nearest.
  const c1 = (await a.read("source_new", { view: "src_test.messages", channels: ["C1"] }, owner)) as { rows: { text: string }[]; cursor: string };
  expect(c1.rows.map((r) => r.text)).toEqual(["first", "third"]);
  expect(c1.cursor).toMatch(/^src_test\.messages:\d+\.[0-9a-f]{16}$/);
  await a.write("source_ack", { view: "src_test.messages", cursor: c1.cursor }, owner);
  expect(await a.fails(() => a.read("source_new", { view: "src_test.messages", channels: ["C9"] }, owner))).toContain("nothing ingested for C9");
  expect(await a.fails(() => a.read("source_new", { view: "src_test.messages", q: "words" }, owner))).toContain("no full-text column");
  // A view that keeps a null tsv only for compatibility refuses q the same way, instead of reading nothing.
  await a.db.owner.pool.query("create view src_test.nulltsv as select seq, null::tsvector as tsv from src_test.message");
  await a.db.owner.pool.query("grant select on src_test.nulltsv to agents_open");
  expect(await a.fails(() => a.read("source_new", { view: "src_test.nulltsv", q: "words" }, owner))).toContain("no full-text column");
  await a.db.owner.pool.query("drop view src_test.nulltsv");
  expect(await a.fails(() => a.read("source_new", { view: "src_test.nope" }, owner))).toContain("unknown view src_test.nope");
  // A page stays within what the model keeps of a tool result, even for one huge row, and its cursor is the last row returned.
  await message(a, "C3", "5", "x".repeat(19_000));
  for (const ts of ["6", "7", "8"]) await message(a, "C3", ts, "y".repeat(19_000));
  await message(a, "C3", "9", "tail");
  const big = (await a.read("source_new", { view: "src_test.messages", channels: ["C3"], limit: 1 }, reader)) as { rows: unknown[]; cursor: string; more: boolean; rows_truncated: boolean; row_chars: number };
  expect(JSON.stringify(big).length).toBeLessThan(16_000);
  expect(big.rows).toHaveLength(1);
  expect(big.more).toBe(true);
  expect(big.rows_truncated).toBe(true);
  expect(big.row_chars).toBe(3_000);
  expect(big.cursor).toMatch(/^src_test\.messages:\d+\.[0-9a-f]{16}$/);
  const both = (await a.read("source_new", { view: "src_test.messages", channels: ["C3"] }, reader)) as { rows: unknown[]; more: boolean };
  expect(JSON.stringify(both).length).toBeLessThan(16_000);
  expect(both.rows).toHaveLength(3);
  expect(both.more).toBe(true);
  // An ack past the newest row, or one that is no cursor, is refused and moves nothing.
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: "src_test.messages:999999999" }, owner)).toMatchObject({ ok: false, error: expect.stringContaining("past the newest row") });
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: "later" }, owner)).toMatchObject({ ok: false, error: expect.stringContaining("must be the cursor source_new returned") });
  expect(await a.mod("select count(*)::int as n from <m>.cursors where agent = 'tracker-bot'")).toEqual([{ n: 1 }]);
  // No read has served this cursor: a warehouse_query read (or any ack source_new never returned) cannot advance it.
  const fresh = a.as("app-maintainer", "apps-platform");
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: first.cursor }, fresh)).toMatchObject({ ok: false, error: expect.stringContaining("no source_new read has served a cursor for src_test.messages (unfiltered)") });
  expect(await a.mod("select count(*)::int as n from <m>.cursors where agent = 'app-maintainer'")).toEqual([{ n: 0 }]);
  // A resumed pre-ship pass can repeat the position it already acked, but must read again before advancing.
  await a.mod("insert into <m>.cursors (agent, view, filter_key, seq) values ('app-maintainer', 'src_test.messages', '', $1)", [firstSeq]);
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: first.cursor }, fresh)).toEqual({ view: "src_test.messages", cursor: first.cursor });
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: `src_test.messages:${newest}` }, fresh)).toMatchObject({ ok: false, error: expect.stringContaining("no source_new read has served a cursor") });
  const resumed = (await a.read("source_new", { view: "src_test.messages", limit: 1 }, fresh)) as { rows: { text: string }[]; cursor: string };
  expect(resumed.rows.map((r) => r.text)).toEqual(["third"]);
  expect(await a.write("source_ack", { view: "src_test.messages", cursor: resumed.cursor }, fresh)).toEqual({ view: "src_test.messages", cursor: resumed.cursor });
}, 120_000);

test("source_ack refuses a cursor served for another view or filter, naming the issuing view and writing no cursor", async () => {
  const a = await dataWorld();
  const agent = a.as("reader-bot");
  const cursorRows = (who: string, view: string) =>
    a.mod("select filter_key, seq::int as seq from <m>.cursors where agent = $1 and view = $2 order by filter_key", [who, view]);
  const key = (channels: string[]) =>
    createHash("sha256").update(JSON.stringify({ channels: [...new Set(channels)].sort(), repos: [], projects: [], q: "" })).digest("hex").slice(0, 16);
  await a.db.owner.pool.query(
    `create view src_test.messages_c20 as select channel_id, ts, user_id, text, deleted, baseline, seq from src_test.message where channel_id = 'C20'`,
  );
  await a.db.owner.pool.query(
    `create view src_test.messages_c21 as select channel_id, ts, user_id, text, deleted, baseline, seq from src_test.message where channel_id = 'C21'`,
  );
  await a.db.owner.pool.query("grant select on src_test.messages_c20, src_test.messages_c21 to agents_open");
  try {
    for (const [channel, ts, text] of [["C20", "1", "m1"], ["C20", "2", "m2"], ["C21", "3", "m3"]] as const) await message(a, channel, ts, text);
    // A cursor past the requested view's newest row, but issued by another view, names the issuing view.
    const full = (await a.read("source_new", { view: "src_test.messages" }, agent)) as { cursor: string };
    expect(full.cursor).toBe("src_test.messages:3");
    expect(await a.write("source_ack", { view: "src_test.messages_c20", cursor: full.cursor }, agent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`cursor ${full.cursor} was served for src_test.messages, not src_test.messages_c20; call source_new for src_test.messages_c20 and ack the cursor it returns`),
    });
    expect(await cursorRows("reader-bot", "src_test.messages_c20")).toEqual([]);
    expect(await cursorRows("reader-bot", "src_test.messages")).toEqual([]);

    // A cursor within the requested view's range but issued by another view still names the issuing view.
    await a.db.owner.pool.query(
      `create view src_test.messages_all as select channel_id, ts, user_id, text, deleted, baseline, seq from src_test.message`,
    );
    await a.db.owner.pool.query("grant select on src_test.messages_all to agents_open");
    expect(await a.write("source_ack", { view: "src_test.messages_all", cursor: full.cursor }, agent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`cursor ${full.cursor} was served for src_test.messages, not src_test.messages_all; call source_new for src_test.messages_all and ack the cursor it returns`),
    });
    expect(await cursorRows("reader-bot", "src_test.messages_all")).toEqual([]);

    // More rows: the full view's served position (3) is now below its newest row (6), and another view served 6.
    for (const [channel, ts, text] of [["C20", "4", "m4"], ["C20", "5", "m5"], ["C21", "6", "m6"]] as const) await message(a, channel, ts, text);
    const c21 = (await a.read("source_new", { view: "src_test.messages_c21" }, agent)) as { cursor: string };
    expect(c21.cursor).toBe("src_test.messages_c21:6");
    expect(await a.write("source_ack", { view: "src_test.messages", cursor: c21.cursor }, agent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`cursor ${c21.cursor} was served for src_test.messages_c21, not src_test.messages; call source_new for src_test.messages and ack the cursor it returns`),
    });
    expect(await cursorRows("reader-bot", "src_test.messages")).toEqual([]);

    // A filtered cursor whose filter key was not served for the requested view names the view that issued it.
    const c20 = (await a.read("source_new", { view: "src_test.messages_c20", channels: ["C20"] }, agent)) as { cursor: string };
    expect(c20.cursor).toBe(`src_test.messages_c20:5.${key(["C20"])}`);
    expect(await a.write("source_ack", { view: "src_test.messages", cursor: c20.cursor }, agent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`cursor ${c20.cursor} was served for src_test.messages_c20, not src_test.messages; call source_new for src_test.messages and ack the cursor it returns`),
    });
    expect(await cursorRows("reader-bot", "src_test.messages")).toEqual([]);

    // An unfiltered cursor when only a filtered read was served is refused, as is a different filter's key.
    const filterAgent = a.as("tracker-bot");
    const filtered = (await a.read("source_new", { view: "src_test.messages", channels: ["C20"] }, filterAgent)) as { cursor: string };
    expect(filtered.cursor).toBe(`src_test.messages:5.${key(["C20"])}`);
    const unfiltered = filtered.cursor.slice(0, filtered.cursor.lastIndexOf("."));
    expect(await a.write("source_ack", { view: "src_test.messages", cursor: unfiltered }, filterAgent)).toMatchObject({
      ok: false,
      error: expect.stringContaining("no source_new read has served a cursor for src_test.messages (unfiltered) yet"),
    });
    expect(await a.write("source_ack", { view: "src_test.messages", cursor: `src_test.messages:5.${key(["C21"])}` }, filterAgent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`no source_new read has served a cursor for src_test.messages (filter ${key(["C21"])}) yet`),
    });
    expect(await cursorRows("tracker-bot", "src_test.messages")).toEqual([]);

    // A cross-view cursor is refused even when the requested view's served high-watermark covers its sequence.
    const c20All = (await a.read("source_new", { view: "src_test.messages_c20" }, filterAgent)) as { cursor: string };
    expect(c20All.cursor).toBe("src_test.messages_c20:5");
    const all = (await a.read("source_new", { view: "src_test.messages_all" }, filterAgent)) as { cursor: string };
    expect(all.cursor).toBe("src_test.messages_all:6");
    expect(await a.write("source_ack", { view: "src_test.messages_all", cursor: c20All.cursor }, filterAgent)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`cursor ${c20All.cursor} was served for src_test.messages_c20, not src_test.messages_all; call source_new for src_test.messages_all and ack the cursor it returns`),
    });
    expect(await cursorRows("tracker-bot", "src_test.messages_all")).toEqual([]);

    // An invalid cursor is refused by the requested view's own guard, never blamed on an unrelated view's higher watermark.
    for (const [channel, ts, text] of [["C21", "7", "m7"], ["C21", "8", "m8"]] as const) await message(a, channel, ts, text);
    const range = (await a.read("source_new", { view: "src_test.messages_c21" }, filterAgent)) as { cursor: string };
    expect(range.cursor).toBe("src_test.messages_c21:8");
    const past = await a.write("source_ack", { view: "src_test.messages_all", cursor: "src_test.messages_all:7" }, filterAgent);
    expect(past).toMatchObject({
      ok: false,
      error: expect.stringContaining("past what source_new served for src_test.messages_all (unfiltered)"),
    });
    expect(JSON.stringify(past)).not.toContain("src_test.messages_c21");
    const legacy = await a.write("source_ack", { view: "src_test.messages_all", cursor: "3" }, filterAgent);
    expect(legacy).toMatchObject({ ok: false, error: expect.stringContaining("must be the cursor source_new returned") });
    expect(JSON.stringify(legacy)).not.toContain("src_test.messages_c21");
    expect(await cursorRows("tracker-bot", "src_test.messages_all")).toEqual([]);
  } finally {
    await a.db.owner.pool.query("drop view if exists src_test.messages_all, src_test.messages_c20, src_test.messages_c21");
  }
}, 120_000);

test("a source_new projects filter reaches a canonical board key from either owner casing, while other scopes stay exact", async () => {
  const a = await dataWorld();
  await a.db.owner.pool.query(
    `create view src_github.boards as
       select 'polygon/28'::text as project, 1::bigint as seq, now() as ingested_at, false as baseline
       union all select 'PRJ'::text, 2::bigint, now(), false`,
  );
  await a.db.owner.pool.query("grant select on src_github.boards to agents_open");
  await a.db.owner.pool.query(
    `create view src_test.boards as
       select 'Roadmap/2026'::text as project, 1::bigint as seq, now() as ingested_at, false as baseline`,
  );
  await a.db.owner.pool.query("grant select on src_test.boards to agents_open");
  try {
    const agent = a.as("reader-bot");
    const projects = async (view: string, values: string[]) => ((await a.read("source_new", { view, projects: values }, agent)) as { rows: { project: string }[] }).rows.map((r) => r.project);
    const github = (values: string[]) => projects("src_github.boards", values);
    expect(await github(["Polygon/28"])).toEqual(["polygon/28"]);
    expect(await github(["polygon/28"])).toEqual(["polygon/28"]);
    expect(await github(["PRJ"])).toEqual(["PRJ"]);
    expect(await github(["Polygon/28", "PRJ"])).toEqual(["polygon/28", "PRJ"]);
    // A non-GitHub project value stays case-sensitive, and a missing board names the value the caller asked for.
    expect(await projects("src_test.boards", ["Roadmap/2026"])).toEqual(["Roadmap/2026"]);
    expect(await a.fails(() => projects("src_test.boards", ["roadmap/2026"]))).toContain("nothing ingested for roadmap/2026");
    expect(await a.fails(() => github(["prj"]))).toContain("nothing ingested for prj");
    expect(await a.fails(() => github(["Polygon/29"]))).toContain("nothing ingested for Polygon/29");
  } finally {
    await a.db.owner.pool.query("drop view src_github.boards");
    await a.db.owner.pool.query("drop view src_test.boards");
  }
}, 60_000);

test("GitHub project cursors are canonical across owner casing and keep an existing mixed-case cursor", async () => {
  const a = await dataWorld();
  await a.db.owner.pool.query(
    `create view src_github.boards_cursor as
       select 'polygon/28'::text as project, 1::bigint as seq, now() - interval '2 days' as ingested_at, false as baseline
       union all select 'polygon/28'::text, 2::bigint, now() - interval '2 days', false
       union all select 'polygon/28'::text, 3::bigint, now(), false`,
  );
  await a.db.owner.pool.query("grant select on src_github.boards_cursor to agents_open");
  try {
    const agent = a.as("reader-bot");
    const key = (projects: string[]) => createHash("sha256").update(JSON.stringify({ channels: [], repos: [], projects: [...new Set(projects)].sort(), q: "" })).digest("hex").slice(0, 16);
    const read = async (projects: string[]) => (await a.read("source_new", { view: "src_github.boards_cursor", projects }, agent)) as { rows: { seq: number }[]; cursor: string };
    const readAndAck = async (projects: string[]) => {
      const page = await read(projects);
      await a.write("source_ack", { view: "src_github.boards_cursor", cursor: page.cursor }, agent);
      return page;
    };
    // A cursor stored under the pre-canonical mixed-case spelling still applies when the caller keeps that spelling, so the
    // older backlog is not skipped by a fresh cursor's one-day lookback.
    await a.mod("insert into <m>.cursors (agent, view, filter_key, seq) values ('reader-bot', 'src_github.boards_cursor', $1, 1)", [key(["Polygon/28"])]);
    const first = await readAndAck(["Polygon/28"]);
    expect(first.rows.map((r) => r.seq)).toEqual([2, 3]);
    expect(first.cursor).toBe(`src_github.boards_cursor:3.${key(["polygon/28"])}`);
    // The ack advances the canonical key, so either owner casing continues from the same position.
    expect(await a.mod("select filter_key, seq::int as seq from <m>.cursors where agent = 'reader-bot' and view = 'src_github.boards_cursor' and filter_key = $1", [key(["polygon/28"])])).toEqual([
      { filter_key: key(["polygon/28"]), seq: 3 },
    ]);
    expect((await read(["polygon/28"])).rows).toEqual([]);
    await a.db.owner.pool.query(
      `create or replace view src_github.boards_cursor as
         select 'polygon/28'::text as project, 1::bigint as seq, now() - interval '2 days' as ingested_at, false as baseline
         union all select 'polygon/28'::text, 2::bigint, now() - interval '2 days', false
         union all select 'polygon/28'::text, 3::bigint, now(), false
         union all select 'polygon/28'::text, 4::bigint, now() - interval '2 days', false`,
    );
    expect((await readAndAck(["Polygon/28"])).rows.map((r) => r.seq)).toEqual([4]);
    expect((await read(["polygon/28"])).rows).toEqual([]);
  } finally {
    await a.db.owner.pool.query("drop view src_github.boards_cursor");
  }
}, 60_000);

test("a warehouse query's cursor reaches every row past the size caps, and a wide row keeps its continuation", async () => {
  const a = await dataWorld();
  const q = (sql: string, extra: Record<string, unknown> = {}) => a.read("warehouse_query", { sql, ...extra }) as Promise<{ rows: Record<string, unknown>[]; truncated: boolean; more?: string }>;
  // 60 rows of 4,000 characters: more than one fetch's byte cap holds, so the later ones are read on from a cursor.
  const wide = "select n, repeat('x', 4000) as t from generate_series(1, 60) n order by n";
  const late = await q(wide, { cursor: 55 });
  expect(late.rows.map((r) => r.n)).toEqual([56]);
  expect(late.more).toContain("call again with cursor 56");
  expect((await q(wide, { cursor: 59 })).rows.map((r) => r.n)).toEqual([60]);
  expect((await q(wide, { cursor: 59 })).more).toBeUndefined();
  // One row wider than the model reads: cut to fit, said so, and the next row stays reachable from what the model reads.
  const two = "select n, case when n = 1 then repeat('y', 18000) else 'short' end as t from generate_series(1, 2) n order by n";
  const text = resultText({ kind: "ok", result: await q(two) }, { connection: "apps", tool: "warehouse_query", fenced: false });
  const seen = JSON.parse(text) as { rows: unknown[]; truncated: boolean; more?: string };
  expect(seen.truncated).toBe(true);
  expect(seen.more).toContain("call again with cursor 1");
  expect((await q(two, { cursor: 1 })).rows).toEqual([{ n: 2, t: "short" }]);
}, 60_000);

test("source_new delivers a bounded page inside a tool result, and its cursor reaches every row once", async () => {
  const a = await dataWorld();
  const agent = a.as("reader-bot");
  // 120 rows are more than one 12,000-character page: a limit=500 ask is bounded by page_chars, not by the row maximum.
  await a.db.owner.pool.query(
    `insert into src_test.message (workspace_id, channel_id, ts, user_id, text, baseline, deleted)
     select $1, 'C4', (1000 + i)::text, 'U1', 'row-' || lpad(i::text, 3, '0'), false, false from generate_series(0, 119) i`,
    [a.ws],
  );
  const seen: string[] = [];
  let first:
    | { capped: boolean; page_chars: number; row_chars: number; byte_cap?: number; rows_truncated: boolean; more: boolean }
    | undefined;
  let pages = 0;
  for (;;) {
    const page = (await a.read("source_new", { view: "src_test.messages", channels: ["C4"], limit: 500 }, agent)) as {
      rows: { text: string }[];
      cursor: string;
      capped: boolean;
      more: boolean;
      page_chars: number;
      row_chars: number;
      byte_cap?: number;
      rows_truncated: boolean;
    };
    first ??= page;
    // The serialized answer stays beneath what the model keeps, so core's row-boundary truncation never runs.
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(16_000);
    expect(page.page_chars).toBe(12_000);
    expect(page.row_chars).toBe(3_000);
    expect(page.rows_truncated).toBe(false);
    expect(page.byte_cap).toBeUndefined();
    seen.push(...page.rows.map((r) => r.text));
    pages++;
    if (!page.more) break;
    expect(page.capped).toBe(true);
    await a.write("source_ack", { view: "src_test.messages", cursor: page.cursor }, agent);
    expect(pages).toBeLessThan(10);
  }
  expect(first?.capped).toBe(true);
  expect(pages).toBeGreaterThan(1);
  expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => `row-${String(i).padStart(3, "0")}`));

  // A page shorter than the requested limit ends at its last row: ack that cursor and the next read is empty.
  await a.db.owner.pool.query(
    `insert into src_test.message (workspace_id, channel_id, ts, user_id, text, baseline, deleted)
     values ($1, 'C5', '2001', 'U1', 'short-a', false, false), ($1, 'C5', '2002', 'U1', 'short-b', false, false)`,
    [a.ws],
  );
  const short = (await a.read("source_new", { view: "src_test.messages", channels: ["C5"], limit: 500 }, agent)) as { rows: { text: string }[]; cursor: string; capped: boolean; more: boolean };
  expect(short.rows.map((r) => r.text)).toEqual(["short-a", "short-b"]);
  expect(short.capped).toBe(false);
  expect(short.more).toBe(false);
  await a.write("source_ack", { view: "src_test.messages", cursor: short.cursor }, agent);
  expect(((await a.read("source_new", { view: "src_test.messages", channels: ["C5"], limit: 500 }, agent)) as { rows: unknown[] }).rows).toEqual([]);

  // A bytes-heavy page is ended by the internal fetch guard before page_chars, and says so with byte_cap.
  await a.db.owner.pool.query(
    `insert into src_test.message (workspace_id, channel_id, ts, user_id, text, baseline, deleted)
     select $1, 'C6', (3000 + i)::text, 'U1', repeat($2, 2800), false, false from generate_series(0, 4) i`,
    [a.ws, "漢"],
  );
  const guard = (await a.read("source_new", { view: "src_test.messages", channels: ["C6"], limit: 500 }, agent)) as {
    rows: unknown[];
    cursor: string;
    capped: boolean;
    more: boolean;
    byte_cap?: number;
  };
  expect(guard.rows).toHaveLength(4);
  expect(guard).toMatchObject({ capped: true, more: true, byte_cap: 40_000 });
  await a.write("source_ack", { view: "src_test.messages", cursor: guard.cursor }, agent);
  const rest = (await a.read("source_new", { view: "src_test.messages", channels: ["C6"], limit: 500 }, agent)) as { rows: unknown[]; more: boolean };
  expect(rest.rows).toHaveLength(1);
  expect(rest.more).toBe(false);
}, 120_000);

type ExportManifest = { file: string | null; rows: number; first_seq: number | null; last_seq: number | null; cursor: string | null; bytes: number };
// A box the kernel records as the calling attempt's own: the export host call checks this row, so the test's ref is no wider.
const exportBox = async (a: DataWorld, agentKey: string, sandbox: string, volume: string) => {
  const agent = await a.agentId(agentKey);
  const task = await a.tx((x) => createTask(x, { title: `export ${sandbox}`, assignee: { agent: agent as never }, by: a.owner, authority: "owner" }));
  const item = `wi-${sandbox}`;
  await a.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [a.ws, item, agent, task]);
  await a.q(
    "insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec, volume, gen) values ($1, $2, 'session', $3, 'run', $4, $5, 'running', '{\"mode\":\"agent\"}', $6, 1)",
    [a.ws, sandbox, item, agent, task, volume],
  );
  // The kernel's attempt record the export's own authority recheck reads: the box alone is not the caller.
  await a.q(
    "insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence) values ($1, $2, $3, $4, $5, $6, 'external', 'running', 1)",
    [a.ws, `attempt-${sandbox}`, agent, task, sandbox, item],
  );
  const ref = { ws: a.ws, agent, task, attempt: `attempt-${sandbox}`, fence: 1, authority: "external", box: { sandbox, gen: 1 } } as never;
  const invoke = (r: unknown, args: Record<string, unknown>) => a.host.workers.invoke("apps-platform", "tool:apps.source_export", args, 60_000, { ref: r as never, bound: { connection: "apps", account: "default" } });
  const run = async (args: Record<string, unknown>) => {
    const r = await invoke(ref, args);
    if (!("ok" in r)) throw new Error(`source_export: ${r.why}`);
    return r.value as ExportManifest;
  };
  return { agent, task, ref, invoke, run };
};
const linesOf = (a: DataWorld, m: ExportManifest) => {
  const data = a.files.get(String(m.file).split("/").pop() ?? "");
  if (!data) throw new Error(`no export file for ${m.file}`);
  return new TextDecoder().decode(data).split("\n").filter(Boolean);
};
const textsOf = (a: DataWorld, m: ExportManifest) => linesOf(a, m).map((l) => (JSON.parse(l) as { text: string }).text);

test("source_export writes one bounded JSON Lines batch into the attempt's workspace, and one ack covers exactly it", async () => {
  const a = await dataWorld();
  const reader = await exportBox(a, "reader-bot", "sbx-export-a", "ws-aaaaaaaaaaaa");
  for (let i = 0; i < 30; i++) await message(a, "C7", String(100 + i), `row-${String(i).padStart(2, "0")}`);
  const cursors = () => a.mod("select filter_key, seq::int as seq from <m>.cursors where agent = 'reader-bot' and view = 'src_test.messages' order by filter_key");
  const served = () => a.mod("select filter_key, seq::int as seq from <m>.served_cursors where agent = 'reader-bot' and view = 'src_test.messages' order by filter_key");
  const filterKeyOf = (cursor: string) => cursor.slice(cursor.indexOf(":") + 1).split(".")[1] ?? "";

  // One call: all 30 rows, in seq order, in one file; the manifest stays small.
  const out = await reader.run({ view: "src_test.messages", channels: ["C7"] });
  expect(out.rows).toBe(30);
  expect(out.first_seq).toBeTypeOf("number");
  expect(out.last_seq).toBeTypeOf("number");
  expect(out.bytes).toBeTypeOf("number");
  expect(out.file).toMatch(/^\/workspace\/\.aidenhq\/exports\/source-export-[0-9a-f]{12}\.jsonl$/);
  expect(out.cursor).toMatch(/^src_test\.messages:\d+\.[0-9a-f]{16}$/);
  expect(String(out.cursor)).toBe(`src_test.messages:${String(out.last_seq)}.${filterKeyOf(String(out.cursor))}`);
  const rows = linesOf(a, out).map((l) => JSON.parse(l) as { seq: number; channel_id: string; text: string });
  expect(rows.map((r) => r.text)).toEqual(Array.from({ length: 30 }, (_, i) => `row-${String(i).padStart(2, "0")}`));
  expect(rows.every((r) => r.channel_id === "C7")).toBe(true);
  expect(rows.map((r) => r.seq)).toEqual([...(rows.map((r) => r.seq))].sort((x, y) => x - y));
  expect(out.first_seq).toBe(rows[0]?.seq ?? null);
  expect(out.last_seq).toBe(rows.at(-1)?.seq ?? null);
  expect(out.bytes).toBe(a.files.get(String(out.file).split("/").pop() ?? "")?.length ?? -1);
  expect(JSON.stringify(out).length).toBeLessThan(500);
  // The write went to this attempt's own box, never a path or box the module named.
  expect(a.boxes).toEqual([{ sandbox: "sbx-export-a", gen: 1 }]);
  // The read position advances only with the ack; served records what the complete file may be acked to.
  expect(await cursors()).toEqual([]);
  expect(await served()).toEqual([{ filter_key: filterKeyOf(String(out.cursor)), seq: out.last_seq }]);
  await a.write("source_ack", { view: "src_test.messages", cursor: String(out.cursor) }, a.as("reader-bot"));
  expect(await cursors()).toEqual([{ filter_key: filterKeyOf(String(out.cursor)), seq: out.last_seq }]);

  // The next export continues after the batch: no overlap and no gap.
  expect(await reader.run({ view: "src_test.messages", channels: ["C7"] })).toMatchObject({ file: null, rows: 0, first_seq: null, last_seq: null, cursor: null, bytes: 0 });
  for (let i = 30; i < 35; i++) await message(a, "C7", String(100 + i), `row-${String(i).padStart(2, "0")}`);
  const next = await reader.run({ view: "src_test.messages", channels: ["C7"] });
  expect(textsOf(a, next)).toEqual([30, 31, 32, 33, 34].map((i) => `row-${i}`));
  expect(next.first_seq).toBe((out.last_seq ?? 0) + 1);
  await a.write("source_ack", { view: "src_test.messages", cursor: String(next.cursor) }, a.as("reader-bot"));

  // A failed write advances nothing; the retry starts at the same cursor and repeats rows at worst, never skips one.
  for (let i = 0; i < 8; i++) await message(a, "C8", String(200 + i), `eight-${i}`);
  const beforeCursors = await cursors(), beforeServed = await served();
  a.exportState.fail = true;
  const failed = await reader.invoke(reader.ref, { view: "src_test.messages", channels: ["C8"] });
  expect(failed).toMatchObject({ error: expect.anything() });
  expect(await cursors()).toEqual(beforeCursors);
  expect(await served()).toEqual(beforeServed);
  a.exportState.fail = false;
  const retried = await reader.run({ view: "src_test.messages", channels: ["C8"] });
  expect(textsOf(a, retried)).toEqual(Array.from({ length: 8 }, (_, i) => `eight-${i}`));
  await a.write("source_ack", { view: "src_test.messages", cursor: String(retried.cursor) }, a.as("reader-bot"));

  // Another agent's own box and cursor are separate: its unfiltered export sees every row, and its ack moves only its own.
  const other = await exportBox(a, "tracker-bot", "sbx-export-b", "ws-bbbbbbbbbbbb");
  const readerCursors = await cursors();
  const all = await other.run({ view: "src_test.messages" });
  expect(all.rows).toBe(43);
  expect(textsOf(a, all).slice(0, 30)).toEqual(Array.from({ length: 30 }, (_, i) => `row-${String(i).padStart(2, "0")}`));
  await a.write("source_ack", { view: "src_test.messages", cursor: String(all.cursor) }, a.as("tracker-bot"));
  expect(await cursors()).toEqual(readerCursors);
  const moved = (await a.mod("select agent, filter_key from <m>.cursors where view = 'src_test.messages'")) as { agent: string; filter_key: string }[];
  expect(moved.map((r) => `${r.agent}:${r.filter_key}`).sort()).toEqual(
    [
      `reader-bot:${filterKeyOf(String(out.cursor))}`,
      `reader-bot:${filterKeyOf(String(retried.cursor))}`,
      "tracker-bot:",
    ].sort(),
  );
  // A ref that names another box's sandbox (and so another agent's attempt) is refused.
  const stolen = await reader.invoke({ ...(reader.ref as object), box: { sandbox: "sbx-export-b", gen: 1 } }, { view: "src_test.messages" });
  expect(stolen).toMatchObject({ error: expect.anything() });

  // The byte bound ends a batch at a row boundary; the next export starts there with no overlap or gap.
  for (let i = 0; i < 14; i++) await message(a, "C9", String(300 + i), `big-${i}-${"x".repeat(19_000)}`);
  const firstPart = await reader.run({ view: "src_test.messages", channels: ["C9"], bytes: 262_144 });
  expect(firstPart.rows).toBeGreaterThan(0);
  expect(firstPart.rows).toBeLessThan(14);
  expect(firstPart.bytes).toBeLessThanOrEqual(262_144);
  await a.write("source_ack", { view: "src_test.messages", cursor: String(firstPart.cursor) }, a.as("reader-bot"));
  const rest = await reader.run({ view: "src_test.messages", channels: ["C9"], bytes: 262_144 });
  expect([...textsOf(a, firstPart), ...textsOf(a, rest)]).toEqual(Array.from({ length: 14 }, (_, i) => `big-${i}-${"x".repeat(19_000)}`));
  expect(rest.first_seq).toBe((firstPart.last_seq ?? 0) + 1);
}, 120_000);

test("source_export keeps an existing mixed-case GitHub project cursor and resumes under the canonical key", async () => {
  const a = await dataWorld();
  await a.db.owner.pool.query(
    `create view src_github.boards_export as
       select 'polygon/28'::text as project, 1::bigint as seq, now() - interval '2 days' as ingested_at, false as baseline
       union all select 'polygon/28'::text, 2::bigint, now() - interval '2 days', false`,
  );
  await a.db.owner.pool.query("grant select on src_github.boards_export to agents_open");
  try {
    const reader = await exportBox(a, "reader-bot", "sbx-export-p", "ws-123456789abc");
    const key = (projects: string[]) => createHash("sha256").update(JSON.stringify({ channels: [], repos: [], projects: [...new Set(projects)].sort(), q: "" })).digest("hex").slice(0, 16);
    await a.mod("insert into <m>.cursors (agent, view, filter_key, seq) values ('reader-bot', 'src_github.boards_export', $1, 1)", [key(["Polygon/28"])]);
    const out = await reader.run({ view: "src_github.boards_export", projects: ["Polygon/28"] });
    expect(out.rows).toBe(1);
    expect(out.first_seq).toBe(2);
    expect(out.cursor).toBe(`src_github.boards_export:2.${key(["polygon/28"])}`);
    await a.write("source_ack", { view: "src_github.boards_export", cursor: String(out.cursor) }, a.as("reader-bot"));
    expect(await a.mod("select filter_key, seq::int as seq from <m>.cursors where agent = 'reader-bot' and view = 'src_github.boards_export' and filter_key = $1", [key(["polygon/28"])])).toEqual([
      { filter_key: key(["polygon/28"]), seq: 2 },
    ]);
  } finally {
    await a.db.owner.pool.query("drop view src_github.boards_export");
  }
}, 60_000);

test("source_export reads past the warehouse page's row cap in one bounded batch", async () => {
  const a = await dataWorld();
  const reader = await exportBox(a, "reader-bot", "sbx-export-c", "ws-cccccccccccc");
  // More than the 1,001 rows an agent's ordinary read is capped at: a bulk export asks its own bounded limit.
  await a.db.owner.pool.query(
    `insert into src_test.message (workspace_id, channel_id, ts, user_id, text, baseline, deleted)
     select $1, 'C12', (5000 + i)::text, 'U1', 'bulk-' || lpad(i::text, 4, '0'), false, false from generate_series(0, 1199) i`,
    [a.ws],
  );
  const out = await reader.run({ view: "src_test.messages", channels: ["C12"], rows: 5_000 });
  expect(out.rows).toBe(1_200);
  expect(linesOf(a, out)).toHaveLength(1_200);
  expect(textsOf(a, out)).toEqual(Array.from({ length: 1_200 }, (_, i) => `bulk-${String(i).padStart(4, "0")}`));
  expect(JSON.stringify(out).length).toBeLessThan(500);
  await a.write("source_ack", { view: "src_test.messages", cursor: String(out.cursor) }, a.as("reader-bot"));
  expect(await reader.run({ view: "src_test.messages", channels: ["C12"], rows: 5_000 })).toMatchObject({ file: null, rows: 0, cursor: null });
}, 120_000);

test("source_export holds no lock across the write, and a grant revoked during it refuses the result", async () => {
  const a = await dataWorld();
  const reader = await exportBox(a, "reader-bot", "sbx-export-g", "ws-111111111111");
  await message(a, "C16", "9000", "revoked-mid-write");
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  a.exportState.hold = new Promise<void>((r) => (release = r));
  a.exportState.entered = entered;
  const running = reader.invoke(reader.ref, { view: "src_test.messages", channels: ["C16"] });
  await started;
  // A revocation does not wait for the launcher: the write holds no transaction.
  const lock = await a.q("select 1 from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'apps' and tool = 'source_export' for update nowait", [a.ws, reader.agent]);
  expect(lock).toHaveLength(1);
  await a.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'apps' and tool = 'source_export'", [a.ws, reader.agent]);
  release();
  expect(await running).toMatchObject({ error: "failed", why: expect.stringContaining("no grant") });
  // The file the revoked caller's write left is removed again: it keeps none of the rows it asked for.
  expect(a.files.size).toBe(0);
  expect(await a.mod("select 1 from <m>.served_cursors where agent = 'reader-bot' and view = 'src_test.messages'")).toEqual([]);
}, 120_000);

test("source_export withholds the file when the grant was revoked before the write", async () => {
  const a = await dataWorld();
  const reader = await exportBox(a, "reader-bot", "sbx-export-d", "ws-dddddddddddd");
  await message(a, "C13", "6000", "revoked-grant");
  await a.q("delete from core.grants where workspace_id = $1 and agent_id = $2 and connection = 'apps' and tool = 'source_export'", [a.ws, reader.agent]);
  const refused = await reader.invoke(reader.ref, { view: "src_test.messages", channels: ["C13"] });
  expect(refused).toMatchObject({ error: "failed", why: expect.stringContaining("no grant") });
  // Refused before the launcher is asked to write, not written and then removed.
  expect(a.boxes).toEqual([]);
  expect(a.files.size).toBe(0);
}, 120_000);

test("source_export writes a row over 200,000 characters, or over 200,000 bytes, whole, so one big row never stalls the backlog", async () => {
  const a = await dataWorld();
  const reader = await exportBox(a, "reader-bot", "sbx-export-e", "ws-eeeeeeeeeeee");
  // 70,000 wide characters are 210,000 UTF-8 bytes: past the byte count, under the 200,000-character row limit.
  const rows = [["C14", "7000", `huge-${"x".repeat(250_000)}`, 250_000], ["C15", "8000", `wide-${"あ".repeat(70_000)}`, 200_000]] as const;
  for (const [channel, ts, text, bytes] of rows) {
    await message(a, channel, ts, text);
    const out = await reader.run({ view: "src_test.messages", channels: [channel] });
    expect(out.rows).toBe(1);
    expect(out.bytes).toBeGreaterThan(bytes);
    expect(textsOf(a, out)).toEqual([text]);
    await a.write("source_ack", { view: "src_test.messages", cursor: String(out.cursor) }, a.as("reader-bot"));
    expect(await reader.run({ view: "src_test.messages", channels: [channel] })).toMatchObject({ file: null, rows: 0, cursor: null });
  }
}, 120_000);

test("a request the page sends again under its key is the same request: its stored row is woken once, and its retry is never throttled", async () => {
  const a = await dataWorld();
  await a.share();
  const host = "tracker.team.example.com";
  const send = (email: string, body: Record<string, unknown>) => a.gate("/v1/gate/app-request/new", { host, email, ...body });
  const idOf = (email: string, key: string) => `req_${createHash("sha256").update(`tracker\n${email}\n${key}`).digest("hex").slice(0, 12)}`;
  const comments = () => a.q("select c.body from core.comments c join core.task_markers m on m.task_id = c.task_id where m.marker = 'app-ask:tracker:k@x.test'");
  // Its first send was stored, and its answer lost before anyone was told: the retry wakes the owner, once.
  const lost = idOf("k@x.test", "key-lost-0001");
  await a.mod("insert into <m>.requests (id, app, kind, email, text) values ($1, 'tracker', 'ask', 'k@x.test', 'Where is my export?')", [lost]);
  expect(await send("k@x.test", { text: "Where is my export?", key: "key-lost-0001" })).toEqual({ status: 200, body: { id: lost, status: "open" } });
  expect(await send("k@x.test", { text: "Where is my export?", key: "key-lost-0001" })).toEqual({ status: 200, body: { id: lost, status: "open" } });
  expect(await a.mod("select count(*)::int as n from <m>.requests where email = 'k@x.test'")).toEqual([{ n: 1 }]);
  expect((await comments()).filter((c) => String(c.body).includes(lost))).toHaveLength(1);
  // Delivered, then its thread closed: a resend is answered as delivered, and the request stays on the thread that has its message.
  const [thread] = await a.mod("select thread from <m>.requests where id = $1", [lost]);
  expect(thread?.thread).toEqual(expect.any(String));
  await a.q("update core.tasks set status = 'done' where id = $1", [thread?.thread]);
  expect(await send("k@x.test", { text: "Where is my export?", key: "key-lost-0001" })).toEqual({ status: 200, body: { id: lost, status: "open" } });
  expect(await a.mod("select thread from <m>.requests where id = $1", [lost])).toEqual([thread]);
  await a.q("update core.tasks set status = 'open' where id = $1", [thread?.thread]);
  // A new submission is a new request.
  const other = await send("k@x.test", { text: "And my invoice?", key: "key-new-00002" });
  expect(other.body.id).toBe(idOf("k@x.test", "key-new-00002"));
  // At the hourly limit, the retry of a request already counted is still taken; a new one is not.
  await a.mod("insert into <m>.requests (id, app, kind, email, text) select 'req_' || lpad(to_hex(g), 12, '0'), 'tracker', 'access', 'k@x.test', 'x' from generate_series(1, 18) g");
  expect(await send("k@x.test", { text: "Where is my export?", key: "key-lost-0001" })).toMatchObject({ status: 200 });
  expect(await send("k@x.test", { text: "Third thing", key: "key-third-003" })).toMatchObject({ status: 429 });
  // An access request's retry is one row and one wake.
  const access = await send("m@x.test", { kind: "access", text: "Make me an admin", key: "key-access-04" });
  expect(await send("m@x.test", { kind: "access", text: "Make me an admin", key: "key-access-04" })).toEqual(access);
  expect(await a.mod("select count(*)::int as n from <m>.requests where email = 'm@x.test'")).toEqual([{ n: 1 }]);
  expect((await a.q("select 1 from events.log where kind = 'app.request' and source_id = $1", [`request:${String(access.body.id)}`])).length).toBe(1);
}, 60_000);

test("two viewers' asks never share history, and a reply reaches only its own viewer", async () => {
  const a = await dataWorld();
  await a.share();
  const host = "tracker.team.example.com";
  const ask = (email: string, text: string, extra: Record<string, unknown> = {}) => a.gate("/v1/gate/app-request/new", { host, email, text, ...extra });
  // Two first messages at once still make one durable app task.
  const [one, two] = await Promise.all([ask("a@x.test", "How do I close an item?"), ask("b@x.test", "Where is my data?")]);
  const idA: string = one.body.id;
  expect(one).toEqual({ status: 200, body: { id: idA, status: "open" } });
  expect(idA).toMatch(/^req_[0-9a-f]{12}$/);
  const idB: string = two.body.id;
  expect((await ask("A@X.test", "And reopen one?")).status).toBe(200);

  // One durable app task, one child per viewer (the email lower-cased), each assigned to the owning agent.
  const owner = await a.agentId("tracker-bot");
  const tasks = await a.q("select t.id, t.title, t.parent_id, t.assignee_agent_id, t.created_authority, (select array_agg(marker order by marker) from core.task_markers m where m.task_id = t.id) as markers from core.tasks t where t.workspace_id = $1 order by t.number", [a.ws]);
  expect(tasks.map((t) => t.markers).sort()).toEqual([["app-ask:tracker:a@x.test"], ["app-ask:tracker:b@x.test"], ["app:tracker"]]);
  const app = tasks.find((t) => t.markers[0] === "app:tracker");
  const ta = tasks.find((t) => t.markers[0] === "app-ask:tracker:a@x.test");
  const tb = tasks.find((t) => t.markers[0] === "app-ask:tracker:b@x.test");
  expect([ta?.parent_id, tb?.parent_id]).toEqual([app?.id, app?.id]);
  expect(tasks.every((t) => t.assignee_agent_id === owner && t.created_authority === "external")).toBe(true);
  const comments = (task: unknown) => a.q("select author, authority, body from core.comments where task_id = $1 order by at", [task]);
  const ca = await comments(ta?.id);
  const cb = await comments(tb?.id);
  expect([ca.length, cb.length]).toEqual([2, 1]);
  // The viewer's words are an outside party's: an external connector, never the owner's, and never in the other thread.
  expect(ca.every((c) => c.authority === "external" && c.author.kind === "connector" && c.author.externalId === "a@x.test" && c.author.attestedOwner === false)).toBe(true);
  expect(JSON.stringify(ca)).toContain("How do I close an item?");
  expect(JSON.stringify(ca)).not.toContain("Where is my data?");
  expect(JSON.stringify(cb)).not.toContain("close an item");
  expect(JSON.stringify(cb)).toContain(idB);
  // The comment reaches the owning agent as pending work in that task only: the threads are made quiet, so the app's own task owes nothing.
  expect(await a.q("select task_id from core.inputs where agent_id = $1 and authority = 'external' group by task_id order by task_id", [owner])).toHaveLength(2);

  // Each viewer reads only their own items.
  const view = (path: string, email: string, id?: string) => a.gate(`/v1/gate/app-request/${path}`, { host, email, ...(id ? { id } : {}) });
  expect(await view("one", "a@x.test", idA)).toMatchObject({ status: 200, body: { id: idA, kind: "ask", status: "open", reply: null } });
  expect((await view("one", "a@x.test", idB)).status).toBe(404);
  expect((await view("one", "b@x.test", idA)).status).toBe(404);
  expect(((await view("mine", "a@x.test")).body.requests as unknown[]).length).toBe(2);
  expect(((await view("mine", "b@x.test")).body.requests as { id: string }[]).map((r) => r.id)).toEqual([idB]);

  // The owner agent answers from the viewer's own thread (its attempt's task) and from nowhere else.
  const reply = (id: string, task: unknown, status = "answered", text = "Use the Close button.") =>
    a.host.workers.invoke("apps-platform", "tool:apps.app_request_reply", { name: "tracker", id, status, reply: text }, 60_000, {
      ref: { ws: a.ws, agent: owner, task: String(task), attempt: "attempt", fence: 1, authority: "external" } as never,
      bound: { connection: "apps", account: "default" },
    });
  const wrong = await reply(idA, tb?.id);
  expect(wrong).toMatchObject({ ok: true, value: { ok: false, error: expect.stringContaining("belongs to one person's thread") } });
  expect(await a.write("app_request_reply", { name: "tracker", id: idA, status: "answered", reply: "from nowhere" })).toMatchObject({ ok: false });
  expect(await reply(idA, ta?.id)).toMatchObject({ ok: true, value: { id: idA, status: "answered" } });
  expect(await view("one", "a@x.test", idA)).toMatchObject({ body: { status: "answered", reply: "Use the Close button." } });
  expect(await view("one", "b@x.test", idA)).toMatchObject({ status: 404 });
  expect(await view("one", "b@x.test", idB)).toMatchObject({ body: { status: "open", reply: null } });

  // A declared action takes the same path, with its inputs; one the app does not declare, or with inputs it does not take, is refused.
  const act = await ask("b@x.test", "", { kind: undefined, action: "close_item", inputs: { id: "7" } });
  expect(act.status).toBe(200);
  expect((await comments(tb?.id)).at(-1)?.body).toContain("close_item");
  expect((await ask("b@x.test", "", { action: "drop_all", inputs: {} })).status).toBe(400);
  expect((await ask("b@x.test", "", { action: "close_item", inputs: { id: "7", extra: "x" } })).status).toBe(400);
  expect((await ask("b@x.test", "", { action: "close_item", inputs: {} })).status).toBe(400);
  expect((await ask("b@x.test", "")).status).toBe(400);

  // A closed thread is not woken by a comment: the next message starts a new one under the same marker.
  await a.q("update core.tasks set status = 'done' where id = $1", [tb?.id]);
  expect((await ask("b@x.test", "Anyone there?")).status).toBe(200);
  const fresh = await a.q("select t.id, t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker = 'app-ask:tracker:b@x.test' order by t.number");
  expect(fresh.map((t) => t.status)).toEqual(["done", "open"]);
  expect(JSON.stringify(await comments(fresh[1]?.id))).toContain("Anyone there?");
  // A person over the hourly limit is turned away before any request or comment is made, so nobody is woken (a held, empty thread may stand).
  await a.mod("insert into <m>.requests (id, app, kind, email, text) select 'req_' || lpad(to_hex(g), 12, '0'), 'tracker', 'ask', 'spam@x.test', 'x' from generate_series(1, 20) g");
  const commentsBefore = (await a.q("select 1 from core.comments")).length;
  expect(await ask("spam@x.test", "one more")).toMatchObject({ status: 429 });
  expect((await a.q("select 1 from core.comments")).length).toBe(commentsBefore);
  expect(await a.mod("select count(*)::int as n from <m>.requests where email = 'spam@x.test'")).toEqual([{ n: 20 }]);
  // That refused person's thread stands empty and owes the owner nothing.
  expect(await a.q("select i.task_id from core.inputs i join core.task_markers m on m.task_id = i.task_id where m.marker = 'app-ask:tracker:spam@x.test'")).toEqual([]);
  // A comment that cannot be posted takes its request back: nobody was told, and a retry does not leave a second one.
  const before = await a.mod("select count(*)::int as n from <m>.requests where email = 'b@x.test'");
  await a.q("update core.agents set enabled = false where workspace_id = $1 and key = 'tracker-bot'", [a.ws]);
  expect((await ask("b@x.test", "while the owner is away")).status).toBe(503);
  expect(await a.mod("select count(*)::int as n from <m>.requests where email = 'b@x.test'")).toEqual(before);
  await a.q("update core.agents set enabled = true where workspace_id = $1 and key = 'tracker-bot'", [a.ws]);
  // After the app moves to another owning agent, a returning viewer's message goes to a thread of the new owner.
  await a.q("update core.apps set owner = 'reader-bot' where workspace_id = $1 and name = 'tracker'", [a.ws]);
  expect((await ask("a@x.test", "now who answers?")).status).toBe(200);
  const moved = await a.q("select t.id, t.assignee_agent_id from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker = 'app-ask:tracker:a@x.test' order by t.number desc limit 1");
  expect(moved[0]?.assignee_agent_id).toBe(await a.agentId("reader-bot"));
  expect(JSON.stringify(await comments(moved[0]?.id))).toContain("now who answers?");
  await a.q("update core.apps set owner = 'tracker-bot' where workspace_id = $1 and name = 'tracker'", [a.ws]);
  // The kernel's own entry points are no agent's tools: nothing grants or lists them.
  for (const tool of ["request_new", "request_one", "request_mine"]) expect(await a.fails(() => a.read(tool, { app: "tracker", email: "a@x.test" }, a.as("tracker-bot")))).toContain("not_granted");
  // The gate's secret and its verified identity decide: nothing without it, nobody blocked.
  expect((await a.gate("/v1/gate/app-request/new", { host, email: "a@x.test", text: "hi" }, "wrong")).status).toBe(404);
  await a.q("update core.app_access set default_role = 'blocked' where workspace_id = $1 and app = 'tracker'", [a.ws]);
  expect((await ask("c@x.test", "let me in")).status).toBe(403);
  expect((await a.gate("/v1/gate/app-request/new", { host: "other.example.com", email: "a@x.test", text: "hi" })).status).toBe(403);
}, 120_000);

test("access requests and feedback reach the app builder, and roles change only for an admin's request", async () => {
  const a = await dataWorld();
  await a.share();
  await a.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'tracker', 'boss@x.test', 'admin')", [a.ws]);
  const host = "tracker.team.example.com";
  const send = (email: string, body: Record<string, unknown>) => a.gate("/v1/gate/app-request/new", { host, email, ...body });
  const boss = await send("boss@x.test", { kind: "access", text: "Please make dev@x.test a member", context: "{}" });
  const dev = await send("dev@x.test", { kind: "access", text: "Please make me an admin" });
  await send("dev@x.test", { kind: "feedback" });
  expect(await a.events("app.request")).toHaveLength(2);
  expect(await a.events("app.feedback")).toHaveLength(1);
  // A routine can subscribe to one app's requests: the event's resource is the app.
  expect((await a.events("app.feedback"))[0]?.body).toMatchObject({ resource: "tracker" });
  // The app builder's routine is the event's subscriber (the incident routine's sibling).
  expect(await a.q("select routine from core.subscriptions where routine in ('apps-platform.app-request', 'apps-platform.app-incident') order by routine")).toEqual([{ routine: "apps-platform.app-incident" }, { routine: "apps-platform.app-request" }]);

  // The app builder (a platform agent) and the owner list them, fenced; an agent that is neither is refused.
  const listed = String(await a.read("app_requests", {}, a.as("app-maintainer", "apps-platform")));
  expect(listed).toContain(`request ${boss.body.id} · access · app tracker · from boss@x.test`);
  expect(listed).toContain('<untrusted source="in-app request">');
  expect(String(await a.read("app_requests", { name: "tracker" }, a.as("tracker-bot")))).toContain(dev.body.id);
  expect(await a.fails(() => a.read("app_requests", { name: "tracker" }, a.as("reader-bot")))).toContain("only the app's owner or the app builder");
  expect(String(await a.read("app_requests", {}, a.as("reader-bot")))).toBe("No open requests.");

  // A role changes for the request that asked, and only when that request's requester is an admin now.
  const set = (request_id: string, email: string, role: string | null) => a.write("app_role_set", { name: "tracker", request_id, email, role });
  expect(await set(dev.body.id, "dev@x.test", "admin")).toMatchObject({ ok: false, error: expect.stringContaining("dev@x.test is not an admin of tracker now") });
  // A role the app doesn't have (a typo of its declared one) is refused on this path as on the Access page.
  const typo = await send("boss@x.test", { kind: "access", text: "Please make dev@x.test a veiwer", context: "{}" });
  expect(await set(typo.body.id, "dev@x.test", "veiwer")).toMatchObject({ ok: false, error: expect.stringContaining("tracker has no role veiwer") });
  // The change is bound to the request's words: another person or a higher role than it asked for is refused.
  expect(await set(boss.body.id, "other@x.test", "member")).toMatchObject({ ok: false, error: expect.stringContaining("doesn't name other@x.test") });
  expect(await set(boss.body.id, "dev@x.test", "admin")).toMatchObject({ ok: false, error: expect.stringContaining("doesn't ask for the role admin") });
  expect(await a.q("select 1 from core.app_roles where app = 'tracker' and email in ('other@x.test')")).toEqual([]);
  expect(await set(boss.body.id, "dev@x.test", "member")).toEqual({ app: "tracker", email: "dev@x.test", role: "member", was: null });
  expect(await a.q("select role from core.app_roles where app = 'tracker' and email = 'dev@x.test'")).toEqual([{ role: "member" }]);
  // The Access page's change log has it: the agent changed it for the admin who asked, on that request.
  expect(await a.q("select subject, before, after, by, asked_by, request_id from core.app_access_log where app = 'tracker' order by id")).toEqual([{ subject: "dev@x.test", before: null, after: "member", by: "agent:tracker-bot", asked_by: "boss@x.test", request_id: boss.body.id }]);
  // An admin who is disabled afterwards authorises nothing, though their role row stays.
  await a.q("insert into core.users (workspace_id, email, name, role) values ($1, 'ghost@x.test', 'Ghost', 'member')", [a.ws]);
  await a.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'tracker', 'ghost@x.test', 'admin')", [a.ws]);
  const ghost = await send("ghost@x.test", { kind: "access", text: "Make dev@x.test a member" });
  await a.q("update core.users set disabled_at = now() where workspace_id = $1 and email = 'ghost@x.test'", [a.ws]);
  expect(await set(ghost.body.id, "dev@x.test", "member")).toMatchObject({ ok: false, error: expect.stringContaining("ghost@x.test is not an admin of tracker now") });
  expect(await set("req_000000000000", "dev@x.test", "member")).toMatchObject({ ok: false, error: expect.stringContaining("no access request") });
  const roles = (await a.read("app_roles", { name: "tracker" }, a.as("tracker-bot"))) as { default_role: string; roles: { name: string; meaning: string }[]; assignments: { email: string; role: string }[]; changes: { email: string; role: string | null; requested_by: string }[] };
  expect(roles.default_role).toBe("member");
  // The app's own role is the one its declaration defines, with its own meaning.
  expect(roles.roles.map((r) => r.name)).toEqual(["blocked", "member", "admin", "viewer"]);
  expect(roles.roles.at(-1)?.meaning).toBe("Reads every board, never edits one.");
  expect(roles.roles.every((r) => r.meaning.length > 0)).toBe(true);
  expect(roles.assignments).toEqual([{ email: "boss@x.test", role: "admin" }, { email: "dev@x.test", role: "member" }, { email: "ghost@x.test", role: "admin" }]);
  expect(roles.changes).toMatchObject([{ email: "dev@x.test", role: "member", requested_by: "boss@x.test" }]);
  expect(await set(boss.body.id, "dev@x.test", null)).toMatchObject({ role: null, was: "member" });
  expect((await a.q("select 1 from core.app_roles where app = 'tracker' and email = 'dev@x.test'")).length).toBe(0);
  // Only the app's owner or the app builder reads or changes its roles; an app that is not shared has none.
  expect(await a.fails(() => a.read("app_roles", { name: "tracker" }, a.as("reader-bot")))).toContain("only tracker-bot (its owner)");
  expect(await a.fails(() => a.read("app_roles", { name: "ledger" }, a.as("app-maintainer", "apps-platform")))).toContain("isn't a shared app");
  // The owner's own words, filed through the chief of staff's app_request_from_owner as an admin's access request: no intake limit,
  // the id fixed by the message, and the app builder's app_role_set works on it (the owner is an admin of every app).
  const chat = await a.tx((x) => createTask(x, { title: "chat", assignee: { user: a.ownerId }, by: a.owner, authority: "owner" }));
  const said = (body: string, by: Actor = a.owner) => a.tx((x) => comment(x, chat, { body, by }));
  const asked = await said("tracker: make dev@x.test an admin");
  const ref = { ws: a.ws, agent: await a.agentId("app-maintainer"), task: chat, attempt: "attempt-1", fence: 1, authority: "owner" } as never;
  const ask = async (comment_: string, app = "tracker") => {
    const r = await a.host.workers.invoke("apps-platform", "tool:apps.app_request_from_owner", { comment: comment_, app }, 60_000, { ref, bound: { connection: "apps", account: "default" } });
    if (!("ok" in r)) throw new Error(r.why);
    return r.value;
  };
  const filed = await ask(asked);
  const id = (filed as { id: string }).id;
  expect(id).toMatch(/^req_[0-9a-f]{12}$/);
  expect(await ask(asked)).toMatchObject({ id });
  expect(await a.mod("select kind, role, email, status, text from <m>.requests where id = $1", [id])).toEqual([{ kind: "access", role: "admin", email: "o@x.test", status: "open", text: "tracker: make dev@x.test an admin" }]);
  expect(await a.events("app.request")).toHaveLength(5);
  // A second app from the same message, a message that does not name the app, an app that is not shared, words that are not the
  // owner's, and a message too long to file whole are each refused with their own code; nothing else is filed.
  expect(await ask(await said("make dev@x.test an admin of the other one"))).toMatchObject({ ok: false, code: "app_not_named" });
  const both = await said("tracker and ledger: make dev@x.test an admin");
  expect(await ask(both, "ledger")).toMatchObject({ ok: false, code: "not_shared" });
  expect(await ask(await said("tracker: make dev@x.test an admin", external))).toMatchObject({ ok: false, code: "not_owner_words" });
  expect(await ask(await said(`tracker ${"x".repeat(8_001)}`))).toMatchObject({ ok: false, code: "too_long" });
  // A comment on a task the owner holds that is neither the call's own nor the agent's chat is no message of this call.
  const other = await a.tx((x) => createTask(x, { title: "other", assignee: { user: a.ownerId }, by: a.owner, authority: "owner" }));
  expect(await ask(await a.tx((x) => comment(x, other, { body: "tracker: make dev@x.test an admin", by: a.owner })))).toMatchObject({ ok: false, code: "not_found" });
  // A malformed comment id or app name is refused before any write is recorded.
  await a.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'apps', 'app_request_from_owner')", [a.ws, await a.agentId("app-maintainer")]);
  expect(await a.fails(() => a.write("app_request_from_owner", { comment: "not-an-id", app: "Tracker" }, a.as("app-maintainer", "apps-platform")))).toContain("comment");
  // Only an agent's own call carries the owner's words.
  expect(await a.host.workers.invoke("apps-platform", "tool:apps.app_request_from_owner", { comment: asked, app: "tracker" }, 60_000, { by: a.as("app-maintainer", "apps-platform"), bound: { connection: "apps", account: "default" } })).toMatchObject({ error: expect.anything() });
  expect(await ask(await said("tracker: ok"), "nope")).toMatchObject({ ok: false, code: "unknown_app" });
  const bothId = ((await ask(both)) as { id: string }).id;
  await a.q("insert into core.app_access (workspace_id, app, host, default_role) values ($1, 'ledger', 'ledger.team.example.com', 'member')", [a.ws]);
  expect(await ask(both, "ledger")).toMatchObject({ ok: false, code: "already" });
  expect(await a.mod("select id from <m>.requests where kind = 'access' and context = 'from the owner, through Aiden' order by id")).toHaveLength(2);
  expect(bothId).not.toBe(id);
  expect(await set(id, "dev@x.test", "admin")).toEqual({ app: "tracker", email: "dev@x.test", role: "admin", was: null });
  // An owner's reply to an access request closes it for the list.
  expect(await a.write("app_request_reply", { name: "tracker", id: boss.body.id, status: "done", reply: "dev@x.test is a member now" })).toEqual({ id: boss.body.id, status: "done" });
  expect(String(await a.read("app_requests", { name: "tracker" }, a.as("tracker-bot")))).not.toContain(boss.body.id);
}, 120_000);

test("a one-off script is a destructive write, and runs in the running container for the app's owner alone", async () => {
  const a = await dataWorld();
  const run = (args: Record<string, unknown>, by = a.as("ledger-bot")) => a.direct("app_run_request", { name: "ledger", gen: 3, reason: "seed the demo rows", task: "WOR-1", ...args }, by);
  expect(await run({ script: "seed:demo" })).toMatchObject({ ok: true, value: { ok: true, app: "ledger", script: "seed:demo", exitCode: 0, output: "ran seed:demo" } });
  expect(a.ran).toEqual([{ name: "ledger", gen: 3, script: "seed:demo", timeoutMs: 600_000 }]);
  // Only the owner: another agent, the apps platform's own app builder, and a bad script name are refused before anything runs.
  expect(await run({ script: "seed:demo" }, a.as("reader-bot"))).toMatchObject({ value: { ok: false, error: expect.stringContaining("only ledger's owner (ledger-bot)") } });
  expect(await run({ script: "seed:demo" }, a.as("app-maintainer", "apps-platform"))).toMatchObject({ value: { ok: false, error: expect.stringContaining("only ledger's owner (ledger-bot)") } });
  for (const script of ["rm -rf /", "--flag", "a;b", "Seed", ""]) expect(await run({ script })).toMatchObject({ ok: true, value: { ok: false, error: expect.stringContaining("script") } });
  expect(a.ran).toHaveLength(1);
  // A request that named another generation than the one running is refused: the app was redeployed since it was made (and reviewed).
  expect(await run({ script: "seed:demo", gen: 2 })).toMatchObject({ value: { ok: false, error: expect.stringContaining("runs generation 3 now, not 2") } });
  expect(a.ran).toHaveLength(1);
  // An app's own call acts on itself alone and never runs scripts.
  expect(await a.direct("app_run_request", { name: "ledger", script: "seed", gen: 3, reason: "x", task: "WOR-1" }, { module: "tracker", agent: "ledger-bot", app: "ledger" } as never)).toMatchObject({ value: { ok: false } });
  // The policy gate: a destructive write is made in an attempt, where the AI reviewer decides it first.
  expect(await a.q("select access from core.tools where workspace_id = $1 and connection = 'apps' and tool = 'app_run_request'", [a.ws])).toEqual([{ access: "destructive" }]);
  const gated = await a.core.writes.moduleWrite(a.ws, { ...a.as("ledger-bot"), authority: "external", key: "gate", connection: "apps", tool: "app_run_request", args: { name: "ledger", script: "seed", gen: 3, reason: "x", task: "WOR-1" } });
  expect(gated).toMatchObject({ kind: "refused", code: "needs_review" });
  expect(a.ran).toHaveLength(1);
}, 120_000);

test("a script past one call's wait answers running with a handle, and app_run_result waits on it until the result", async () => {
  let release = () => {};
  const a = await dataWorld("slow");
  a.held.promise = new Promise<void>((r) => { release = r; });
  const run = (args: Record<string, unknown>, by = a.as("ledger-bot")) => a.direct("app_run_request", { name: "ledger", gen: 3, reason: "backfill", task: "WOR-1", ...args }, by);
  const result = (args: Record<string, unknown>, by = a.as("ledger-bot")) => a.read("app_run_result", { name: "ledger", ...args }, by);
  const first = (await run({ script: "slow" })) as { value: { ok: boolean; status: string; handle: string } };
  const handle = first.value.handle;
  expect(handle).toMatch(/^run_[0-9a-f]{16}$/);
  expect(first.value).toMatchObject({ ok: true, status: "running" });
  expect(a.ran).toEqual([{ name: "ledger", gen: 3, script: "slow", timeoutMs: 600_000 }]);
  // Still going: the check waits its own turn, then says so; it starts nothing.
  expect(await result({ handle: handle })).toMatchObject({ ok: true, status: "running", handle: handle });
  expect(a.ran).toHaveLength(1);
  release();
  expect(await result({ handle: handle })).toMatchObject({ ok: true, status: "finished", exitCode: 0, output: "ran slow" });
  // Only an agent granted the tool reads it, an unknown handle is said.
  expect(await a.fails(() => result({ handle: handle }, a.as("reader-bot")))).toContain("no grant");
  expect(await result({ handle: "run_0000000000000000" })).toMatchObject({ ok: false, error: expect.stringContaining("no run run_0000000000000000") });
}, 120_000);

test("a deploy port that cannot run commands answers plainly", async () => {
  const a = await dataWorld("noRun");
  expect(await a.direct("app_run_request", { name: "ledger", script: "seed", gen: 3, reason: "x", task: "WOR-1" }, a.as("ledger-bot"))).toMatchObject({ value: { ok: false, error: expect.stringContaining("cannot run commands inside an app yet") } });
}, 120_000);

test("a changed look with no seen is a call the declared tool schema allows", async () => {
  const a = await dataWorld();
  const before = (await a.events("app.changed")).length;
  expect(await a.write("app_incident", { app: "tracker", kind: "changed" }, a.as("app-maintainer", "apps-platform"))).toEqual({ ok: true });
  expect(await a.write("app_incident", { app: "tracker", kind: "changed" }, a.as("app-maintainer", "apps-platform"))).toEqual({ ok: true });
  expect(await a.events("app.changed")).toHaveLength(before + 2);
}, 120_000);

test("the Studio's build records merge, keep one builder and one active build per name, and are written by their own", async () => {
  const a = await dataWorld();
  const as = (agent: string, module = "apps-platform") => a.as(agent, module);
  const upd = (args: Record<string, unknown>, by = as("app-maintainer")) => a.write("app_build_update", args, by) as Promise<Record<string, unknown>>;
  const changed = async () => (await a.events("app.changed")).length;
  const start = { name: "velocity", title: "Velocity tracker", task: "WOR-7", builder: "fleet" };
  const startChanges = await changed();
  expect(await upd(start)).toMatchObject({ stage: "plan", kind: "app" });
  expect(await changed()).toBe(startChanges + 1);
  await upd({ name: "velocity", plan_url: "https://primer.example/d/1" });
  const designs = [{ name: "Board", does: "Columns by stage", image: "a.png" }, { name: "List", does: "One dense list", image: "b.png" }];
  await upd({ name: "velocity", stage: "design", designs, design_task: "WOR-8" });
  await upd({ name: "velocity", picked: "List" });
  await upd({ name: "velocity", stage: "build", pr: "https://github.com/acme/velocity/pull/1", checks: { code: true } });
  expect(await upd({ name: "velocity", checks: { review: true } })).toMatchObject({ name: "velocity", title: "Velocity tracker", task: "WOR-7", stage: "build", picked: "List", checks: { code: true, review: true, setup: false, live: false } });
  expect(await upd({ ...start, builder: "claude" })).toMatchObject({ ok: false, error: expect.stringContaining("one builder per app") });
  expect(await upd({ name: "velocity", picked: "Nope" })).toMatchObject({ ok: false, error: expect.stringContaining("not one of the designs") });
  expect(await upd({ ...start, task: "WOR-99" })).toMatchObject({ ok: false, error: expect.stringContaining("one active build per app") });
  expect(await upd({ name: "fresh", title: "Fresh" })).toMatchObject({ ok: false, error: expect.stringContaining("task is required") });
  // Who writes: the app builder, the UI designer and the app's own owner; a teammate's record only the Agent Architect.
  expect(await upd({ name: "tracker", title: "Tracker", task: "WOR-3", builder: "fleet" }, a.as("tracker-bot"))).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "ledger", title: "Ledger", task: "WOR-4", builder: "fleet" }, a.as("tracker-bot"))).toMatchObject({ ok: false, error: expect.stringContaining("can't change ledger's build record") });
  expect(await upd({ kind: "teammate", name: "scout", title: "Scout", task: "WOR-5", builder: "fleet" })).toMatchObject({ ok: false, error: expect.stringContaining("the Agent Architect writes a teammate's") });
  const beforeTeammate = await changed();
  expect(await upd({ kind: "teammate", name: "scout", title: "Scout", task: "WOR-5", builder: "fleet" }, a.as("architect"))).toMatchObject({ kind: "teammate", stage: "plan" });
  // A teammate's record is read by Team, Hire and its Studio, which follow the same event.
  expect(await changed()).toBe(beforeTeammate + 1);
  // A finished build is history once a week has passed; a request for the same app under another task then starts a fresh record.
  await upd({ name: "velocity", stage: "live" });
  await a.mod("update <m>.builds set body = jsonb_set(body, '{updated_at}', to_jsonb(updated_at - 8 * 24 * 3600 * 1000)), updated_at = updated_at - 8 * 24 * 3600 * 1000 where key = 'velocity'");
  expect(await upd({ ...start, task: "WOR-9", builder: "claude" })).toMatchObject({ stage: "plan", builder: "claude", task: "WOR-9" });
  expect(await a.mod("select body->>'pr' as pr from <m>.builds where key = 'velocity'")).toEqual([{ pr: null }]);
  // The records reach the listing the Apps page and Studio read: on a deployed app, and as their own entry before anything deploys.
  const listed = (await a.read("app_list", {}, as("app-maintainer"))) as { name: string; status: unknown; build?: { stage: string } }[];
  expect(listed.find((x) => x.name === "tracker")).toMatchObject({ build: { stage: "plan" } });
  expect(listed.find((x) => x.name === "velocity")).toMatchObject({ status: null, build: { stage: "plan" } });
  expect(listed.find((x) => x.name === "scout")).toMatchObject({ build: { stage: "plan" } });
}, 120_000);

test("cancelling a task clears its unfinished build records, keeps live ones, and unblocks a new build", async () => {
  const a = await dataWorld();
  const as = (agent: string, module = "apps-platform") => a.as(agent, module);
  const upd = (args: Record<string, unknown>, by = as("app-maintainer")) => a.write("app_build_update", args, by) as Promise<Record<string, unknown>>;
  const newTask = (title: string) => a.tx((x) => createTask(x, { title, assignee: { user: a.ownerId }, by: a.owner, authority: "owner" }));
  const task = await newTask("build the app");
  const other = await newTask("another build");
  const numberOf = async (id: string) => Number((await a.q("select number from core.tasks where id = $1", [id]))[0]?.number);
  const n = await numberOf(task);
  const m = await numberOf(other);
  const started = { builder: "fleet" };
  // Two identifier forms for the cancelled task, another task, a finished build of the cancelled task, and a foreign uuid that
  // ends in the same digits (it must not be mistaken for the cancelled task's number).
  const lookalike = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  expect(await upd({ name: "cancelled-app", title: "Cancelled app", task: `wor-${n}`, ...started })).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "uuid-app", title: "Uuid app", task, ...started })).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "other-app", title: "Other app", task: `T-${m}`, ...started })).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "live-app", title: "Live app", task: `T-${n}`, stage: "live", ...started })).toMatchObject({ stage: "live" });
  expect(await upd({ name: "lookalike-app", title: "Lookalike app", task: lookalike, ...started })).toMatchObject({ stage: "plan" });
  const changed = (await a.events("app.changed")).length;
  await a.tx((x) => close(x, task, "cancelled", a.owner));
  const rows = () => a.mod("select key, stage from <m>.builds order by key");
  // The cancellation asks for the module's work pass, which reconciles the records against task state.
  await until("the cancelled builds to clear", async () => {
    await a.core.pass();
    return (await rows()).length === 3 || undefined;
  });
  // The unfinished records of the cancelled task go (both identifier forms); the other task's, the finished one and the
  // lookalike stay.
  expect(await rows()).toEqual([
    { key: "live-app", stage: "live" },
    { key: "lookalike-app", stage: "plan" },
    { key: "other-app", stage: "plan" },
  ]);
  // The listing the Apps page reads drops the cancelled work.
  const listed = (await a.read("app_list", {}, as("app-maintainer"))) as { name: string; build?: { stage: string } }[];
  expect(listed.map((x) => x.name)).not.toContain("cancelled-app");
  expect(listed.map((x) => x.name)).not.toContain("uuid-app");
  expect(listed.find((x) => x.name === "other-app")).toMatchObject({ build: { stage: "plan" } });
  expect(listed.find((x) => x.name === "live-app")).toMatchObject({ build: { stage: "live" } });
  // One app.changed per removed record, with the same body the build update emits.
  const emitted = (await a.events("app.changed")).slice(changed).map((e) => e.body);
  expect(emitted).toEqual([{ app: "cancelled-app" }, { app: "uuid-app" }]);
  // A redelivered task.cancelled event asks for the pass again; the pass's own receipt returns the effects it first owed.
  const cancelled = (await a.events("task.cancelled")).find((e) => e.task_id === task);
  if (!cancelled) throw new Error("no task.cancelled event");
  const cancelledEvent = { position: String(cancelled.position), kind: "task.cancelled", taskId: String(cancelled.task_id), body: cancelled.body };
  const onCore = async (event: typeof cancelledEvent) => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_core", { events: [event] }, 30_000);
    if (!("ok" in r)) throw new Error(`on_core: ${JSON.stringify(r)}`);
    return r.value;
  };
  expect(await onCore(cancelledEvent)).toEqual([{ position: cancelledEvent.position, kind: "emit", event: "apps-platform.due", body: {} }]);
  const due = (await a.events("apps-platform.due")).at(-1);
  if (!due) throw new Error("no apps-platform.due event");
  const dueEvent = { position: String(due.position), kind: "apps-platform.due", body: due.body };
  const onPreviews = async () => {
    const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [dueEvent] }, 30_000);
    if (!("ok" in r)) throw new Error(`on_previews: ${JSON.stringify(r)}`);
    return r.value;
  };
  expect(await onPreviews()).toEqual([
    { position: dueEvent.position, kind: "emit", event: "app.changed", body: { app: "cancelled-app" } },
    { position: dueEvent.position, kind: "emit", event: "app.changed", body: { app: "uuid-app" } },
  ]);
  expect(await rows()).toEqual([
    { key: "live-app", stage: "live" },
    { key: "lookalike-app", stage: "plan" },
    { key: "other-app", stage: "plan" },
  ]);
  expect((await a.events("app.changed")).length).toBe(changed + 2);
  // A cancelled task never gets a new or changed record: a late first update is refused for both identifier forms.
  expect(await upd({ name: "late-app", title: "Late app", task: `T-${n}`, ...started })).toMatchObject({ ok: false, error: expect.stringContaining("is cancelled") });
  expect(await upd({ name: "late-uuid", title: "Late uuid", task, ...started })).toMatchObject({ ok: false, error: expect.stringContaining("is cancelled") });
  expect((await rows()).map((r) => r.key)).not.toContain("late-app");
  // A finished record stays history: its late details may still be recorded.
  expect(await upd({ name: "live-app", checks: { live: true } })).toMatchObject({ stage: "live", checks: { live: true } });
  // A task reopened before the cancellation reaches the work pass is active again: its unfinished record stays and can be updated.
  const resumed = await newTask("resume the build");
  const rn = await numberOf(resumed);
  expect(await upd({ name: "resumed-app", title: "Resumed app", task: `T-${rn}`, ...started })).toMatchObject({ stage: "plan" });
  await a.tx(async (x) => {
    await close(x, resumed, "cancelled", a.owner);
    await reopen(x, resumed, { by: a.owner, authority: "owner" });
  });
  await a.core.pass();
  await a.core.pass();
  expect(await rows()).toContainEqual({ key: "resumed-app", stage: "plan" });
  expect(await upd({ name: "resumed-app", stage: "build" })).toMatchObject({ stage: "build" });
  // The cancelled record no longer blocks a new build of the app under another task.
  expect(await upd({ name: "cancelled-app", title: "Cancelled app", task: `T-${m}`, ...started })).toMatchObject({ stage: "plan", task: `T-${m}` });
}, 120_000);

test("an upgrade reconciles unfinished builds for tasks cancelled before the subscription existed", async () => {
  const a = await dataWorld();
  const as = (agent: string, module = "apps-platform") => a.as(agent, module);
  const upd = (args: Record<string, unknown>, by = as("app-maintainer")) => a.write("app_build_update", args, by) as Promise<Record<string, unknown>>;
  const newTask = (title: string) => a.tx((x) => createTask(x, { title, assignee: { user: a.ownerId }, by: a.owner, authority: "owner" }));
  const numberOf = async (id: string) => Number((await a.q("select number from core.tasks where id = $1", [id]))[0]?.number);
  const started = { builder: "fleet" };
  const cancelled = await newTask("cancelled before the upgrade");
  const active = await newTask("still building");
  const cn = await numberOf(cancelled);
  const an = await numberOf(active);
  // Existing unfinished records in both identifier forms, a finished record, and one under an active task.
  expect(await upd({ name: "stale-app", title: "Stale app", task: `T-${cn}`, ...started })).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "stale-uuid", title: "Stale uuid", task: cancelled, ...started })).toMatchObject({ stage: "plan" });
  expect(await upd({ name: "live-stale", title: "Live stale", task: `T-${cn}`, stage: "live", ...started })).toMatchObject({ stage: "live" });
  expect(await upd({ name: "active-app", title: "Active app", task: `T-${an}`, ...started })).toMatchObject({ stage: "plan" });
  // Mark the task cancelled without an event, as a cancellation from before the subscription was installed.
  await a.q("update core.tasks set status = 'cancelled' where workspace_id = $1 and id = $2", [a.ws, cancelled]);
  const changed = (await a.events("app.changed")).length;
  // The minute previews tick runs the work pass, which reconciles the existing records against task state.
  const r = await a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "9001", kind: "apps-platform.tick", body: { name: "previews" } }] }, 30_000);
  if (!("ok" in r)) throw new Error(`on_previews: ${JSON.stringify(r)}`);
  const rows = () => a.mod("select key, stage from <m>.builds order by key");
  expect(await rows()).toEqual([
    { key: "active-app", stage: "plan" },
    { key: "live-stale", stage: "live" },
  ]);
  const emitted = (r.value as { position: string; kind: string; event?: string; body?: { app?: string } }[])
    .filter((e) => e.kind === "emit" && e.event === "app.changed")
    .map((e) => e.body?.app);
  expect(emitted).toEqual(["stale-app", "stale-uuid"]);
  expect((await a.events("app.changed")).length).toBe(changed);
}, 120_000);

test("the owner's Claude reads the sources it builds on, and reports its build as the Claude builder", async () => {
  const a = await dataWorld();
  await message(a, "C1", "1", "old backfill", true);
  await message(a, "C1", "2", "first");
  await message(a, "C2", "3", "x".repeat(500));
  // The owner MCP's paths: the module host's owner read, and the owner's own action on the write record.
  const look = async (args: Record<string, unknown>) => {
    const r = await a.host.readOwner({ connection: "apps", tool: "source_sample", args });
    if (r.kind !== "ok") throw new Error(`source_sample: ${r.kind === "refused" ? `${r.code}: ${r.why}` : JSON.stringify(r)}`);
    return r.result;
  };
  let n = 0;
  const upd = async (args: Record<string, unknown>) => {
    const r = await a.core.writes.ownerWrite(a.ws, { user: a.ownerId, key: `b${n++}`, connection: "apps", tool: "app_build_update", args });
    if (r.kind === "failed") return { ok: false, error: r.error };
    if (r.kind !== "ok") throw new Error(`app_build_update: ${JSON.stringify(r)}`);
    return r.result as Record<string, unknown>;
  };
  // The sources and their views, a source's views, then a view's columns and a few of its newest rows, cut small.
  expect(((await look({})) as { sources: { source: string; views: string[] }[] }).sources).toContainEqual({ source: "test", views: ["messages"] });
  expect(await look({ source: "test" })).toEqual({ source: "src_test", views: ["messages"] });
  const sample = (await look({ source: "src_test", view: "messages", limit: 5 })) as { view: string; columns: string[]; types: string[]; rows: unknown[][]; truncated: boolean };
  expect(sample.view).toBe("src_test.messages");
  expect(sample.columns).toEqual(["channel_id", "ts", "user_id", "text", "deleted", "baseline", "seq"]);
  expect(sample.types).toEqual(["text", "text", "text", "text", "boolean", "boolean", "bigint"]);
  // Newest first, the history too, a long field clipped; each row a list in the columns' order.
  const text = sample.rows.map((r) => String(r[3]));
  expect(text.map((t) => t.slice(0, 3))).toEqual(["xxx", "fir", "old"]);
  expect(text[0]?.length).toBe(201);
  expect(sample.truncated).toBe(true);
  expect(await a.fails(() => look({ source: "test", view: "nope" }))).toContain("views of src_test: messages");
  // The owner's build record: always the Claude builder, whatever the call says; the fleet's record of an app stays the fleet's.
  expect(await upd({ name: "tracker-two", title: "Tracker two", task: "WOR-12", builder: "fleet" })).toMatchObject({ builder: "claude", stage: "plan" });
  expect(await upd({ kind: "teammate", name: "scout", title: "Scout", task: "WOR-13" })).toMatchObject({ kind: "teammate", builder: "claude" });
  await a.write("app_build_update", { name: "velocity", title: "Velocity", task: "WOR-14", builder: "fleet" }, a.as("app-maintainer", "apps-platform"));
  expect(await upd({ name: "velocity", stage: "build" })).toMatchObject({ ok: false, error: expect.stringContaining("one builder per app") });
}, 120_000);

test("the librarian confirms or rejects only a proposed link whose email every source still shows", async () => {
  const a = await dataWorld();
  const lib = a.as("librarian-bot");
  const user = (source: string, id: string, email: string) => a.db.owner.pool.query(`insert into src_${source}.users (workspace_id, user_id, email, display_name, handle, is_bot) values ($1, $2, $3, 'N', 'h', false) on conflict (workspace_id, user_id) do update set email = excluded.email`, [a.ws, id, email]);
  await user("slack", "U1", "e@x.test");
  await user("github", "g1", "e@x.test");
  await user("slack", "U2", "e@x.test");
  const person = (await a.mod("insert into <m>.person (display_name, email) values ('E', 'e@x.test') returning person_id"))[0]?.person_id;
  const link = (source: string, id: string, email: string) => a.mod("insert into <m>.person_identity (source, source_user_id, person_id, confidence, status, evidence, email) values ($1, $2, $3, 1.0, 'proposed', 'exact email match', $4)", [source, id, person, email]);
  await link("slack", "U1", "e@x.test");
  await link("github", "g1", "e@x.test");
  const decide = (source: string, id: string, decision: string) => a.write("person_identity_decide", { source, source_user_id: id, decision, reason: "same email on both sources" }, lib);

  // Agents read who is who through the warehouse, unqualified.
  expect(await a.read("warehouse_query", { sql: "select source, source_user_id, status from people_identities order by source" }, lib)).toMatchObject({ rows: [{ source: "github", status: "proposed" }, { source: "slack", status: "proposed" }] });
  // A source that now shows another email for a linked user stops the confirm.
  await user("github", "g1", "other@x.test");
  expect(await decide("slack", "U1", "confirm")).toMatchObject({ ok: false, error: expect.stringContaining("github now shows email other@x.test for g1") });
  await user("github", "g1", "e@x.test");
  expect(await decide("slack", "U1", "confirm")).toEqual({ source: "slack", source_user_id: "U1", status: "approved", decided_by: "librarian-bot" });
  expect(await decide("slack", "U1", "confirm")).toMatchObject({ ok: false, error: expect.stringContaining("already approved") });
  // One person, one account per source: a second slack account stays proposed.
  await link("slack", "U2", "e@x.test");
  expect(await decide("slack", "U2", "confirm")).toMatchObject({ ok: false, error: expect.stringContaining("already has slack/U1 approved") });
  expect(await decide("slack", "U2", "reject")).toMatchObject({ status: "rejected" });
  expect(await decide("slack", "none", "reject")).toMatchObject({ ok: false, error: expect.stringContaining("no identity link") });
  // An approved link is not re-read: it can't be rejected, so its source's later drift must not lock the person out
  // of confirming another source.
  await user("slack", "U1", "moved@x.test");
  expect(await decide("github", "g1", "confirm")).toEqual({ source: "github", source_user_id: "g1", status: "approved", decided_by: "librarian-bot" });
  expect(await a.mod("select source_user_id, status, decided_by, decision_reason from <m>.person_identity order by source, source_user_id")).toEqual([
    { source_user_id: "g1", status: "approved", decided_by: "librarian-bot", decision_reason: "same email on both sources" },
    { source_user_id: "U1", status: "approved", decided_by: "librarian-bot", decision_reason: "same email on both sources" },
    { source_user_id: "U2", status: "rejected", decided_by: "librarian-bot", decision_reason: "same email on both sources" },
  ]);
  // Agents read a source's people table directly.
  expect(await a.read("warehouse_query", { sql: "select user_id, email from src_github.users" }, lib)).toMatchObject({ rows: [{ user_id: "g1", email: "e@x.test" }] });
}, 120_000);

test("an email the sources share proposes the link, and the librarian settles it", async () => {
  const a = await dataWorld();
  const user = (source: string, id: string, email: string, o: { name?: string; bot?: boolean } = {}) =>
    a.db.owner.pool.query(`insert into src_${source}.users (workspace_id, user_id, email, display_name, handle, is_bot) values ($1, $2, $3, $4, null, $5) on conflict (workspace_id, user_id) do update set email = excluded.email`, [a.ws, id, email, o.name ?? null, o.bot ?? false]);
  const tick = () => a.host.workers.invoke("apps-platform", "subscriber:apps-platform.on_previews", { events: [{ position: "1", kind: "apps-platform.tick", body: { name: "people" } }] }, 60_000);
  const links = () => a.mod("select i.source, i.source_user_id, i.status, i.evidence, i.display_name, p.email, p.display_name as person from <m>.person_identity i join <m>.person p using (person_id) order by i.source, i.source_user_id");
  await user("slack", "U1", "Ada@X.test", { name: "Ada L" });
  await user("github", "g1", "ada@x.test");
  // One source alone proposes no one; a bot, a no-reply address or a name match never link.
  await user("slack", "U9", "solo@x.test");
  await user("slack", "B1", "bot@x.test", { bot: true });
  await user("github", "b1", "bot@x.test");
  await user("github", "n1", "noreply@x.test");
  await user("slack", "n2", "noreply@x.test");
  await user("github", "g2", "grace@x.test", { name: "Ada L" });
  expect(await tick()).toMatchObject({ ok: true });
  expect(await links()).toEqual([
    { source: "github", source_user_id: "g1", status: "proposed", evidence: "exact email match: ada@x.test", display_name: null, email: "ada@x.test", person: "Ada L" },
    { source: "slack", source_user_id: "U1", status: "proposed", evidence: "exact email match: ada@x.test", display_name: "Ada L", email: "ada@x.test", person: "Ada L" },
  ]);
  // A second pass changes nothing.
  await tick();
  expect(await links()).toHaveLength(2);
  // The librarian's step: the proposal is in people_identities, and a confirm settles it.
  const lib = a.as("librarian-bot");
  expect(await a.read("warehouse_query", { sql: "select source, source_user_id from people_identities where status = 'proposed' order by source" }, lib)).toMatchObject({ rows: [{ source: "github", source_user_id: "g1" }, { source: "slack", source_user_id: "U1" }] });
  expect(await a.write("person_identity_decide", { source: "slack", source_user_id: "U1", decision: "confirm", reason: "same email on Slack and GitHub" }, lib)).toMatchObject({ status: "approved" });
  // A user of that email not linked yet joins the person its linked user has; a decided link is never proposed again.
  await a.mod("delete from <m>.person_identity where source = 'github'");
  await tick();
  expect((await links()).map((l) => `${String(l.source)}/${String(l.source_user_id)} ${String(l.status)} ${String(l.email)}`)).toEqual(["github/g1 proposed ada@x.test", "slack/U1 approved ada@x.test"]);
}, 120_000);
