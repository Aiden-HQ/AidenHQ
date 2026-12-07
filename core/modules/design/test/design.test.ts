import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { designWorld } from "./world.ts";

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const APP = { name: "acme", url: "https://acme.example.com", repo: "acme/web", schedule: "after-deploy" };

async function setting(x: HostWorld, key: string, value: unknown) {
  const subject = { kind: "setting" as const, key };
  const rev = (await x.core.settings.read(x.ws, [subject]))[0]?.rev ?? 0;
  const r = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject, value, base: rev }], "board");
  if ("kind" in r && r.kind === "refused") throw new Error(`setting ${key}: ${JSON.stringify(r)}`);
}
const ref = (x: HostWorld) => ({ ws: x.ws, agent: randomUUID(), task: randomUUID(), attempt: "a1", fence: 1, authority: "owner" });
async function tool(x: HostWorld, name: string, args: unknown, agent = false) {
  const r = await x.host.workers.invoke("design", `tool:design.${name}`, args, 20_000, { bound: { connection: "design", account: "default" }, ...(agent ? { ref: ref(x) as never } : {}) });
  return "ok" in r ? { ok: r.value } : { error: r.why };
}
let pos = 100;
const event = (kind: string, resource: string, source = "apps") => ({ position: String(pos++), source, kind, actor: { kind: "connector", connection: source }, body: { resource, kind } });
async function deliver(x: HostWorld, handler: string, events: unknown[]) {
  const r = await x.host.workers.invoke("design", `subscriber:design.${handler}`, { events }, 20_000);
  if (!("ok" in r)) throw new Error(r.why);
  return r.value;
}
const rows = async (x: HostWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
// The core delivers each requested pass to on_pass by itself: wait until it has handled `n`, so its slot claims don't race the test's.
async function delivered(x: HostWorld, n: number) {
  for (let i = 0; i < 200 && (await rows(x, "select 1 from mod_design.deliveries where handler = 'on_pass'")).length < n; i++) await Bun.sleep(50);
  expect(await rows(x, "select 1 from mod_design.deliveries where handler = 'on_pass'")).toHaveLength(n);
}

test("a deployed ui_testing app gets one review", async () => {
  h = await designWorld();
  await setting(h, "ui_testing", { apps: [APP, { name: "other", url: "https://o.example.com", schedule: "on-request" }] });
  const first = event("app.deployed", "acme");
  const got = await deliver(h, "on_apps", [first, event("app.deployed", "other")]);
  expect(got).toEqual([expect.objectContaining({ kind: "create_task", agent: "ui-reviewer", position: first.position, markers: [expect.stringMatching(/^design:pass:acme:r-/)] })]);
  // A second deploy while the pass runs files nothing; a replay of the first returns its task and no second run.
  expect(await deliver(h, "on_apps", [event("app.deployed", "acme")])).toEqual([]);
  expect(await deliver(h, "on_apps", [first])).toHaveLength(1);
  expect(await rows(h, "select app, status, slot from mod_design.runs")).toEqual([{ app: "acme", status: "running", slot: 1 }]);
  // The reviewer's run is that pass; finishing it frees the app for the next deploy.
  const waiting = String((await rows(h, "select id from mod_design.runs"))[0]?.id);
  expect(await tool(h, "design_run_start", { target: "t", kind: "pass", model: "m", app: "acme", run: "r-other" }, true)).toEqual({ error: expect.stringContaining("not a waiting pass") });
  expect(await tool(h, "design_run_start", { target: "t", kind: "review", model: "m", app: "acme" }, true)).toEqual({ ok: { run: expect.not.stringMatching(waiting) } });
  expect(await tool(h, "design_run_start", { target: "https://acme.example.com", kind: "pass", model: "m", app: "acme", run: waiting }, true)).toEqual({ ok: { run: waiting } });
  expect(await tool(h, "design_run_start", { target: "t", kind: "pass", model: "m", app: "acme", run: waiting }, true)).toEqual({ error: expect.stringContaining("not a waiting pass") });
  expect(await tool(h, "design_run_finish", { run: "x", report: {} }, true)).toEqual({ error: expect.stringContaining("no run") });
});

test("a push to an app's repo reviews it, a requested pass goes through the same slot, and a stop frees it", async () => {
  h = await designWorld();
  await setting(h, "ui_testing", { apps: [APP] });
  expect(await deliver(h, "on_github", [event("push", "ACME/web", "github")])).toHaveLength(1);
  expect(await tool(h, "design_pass_start", { app: "acme" })).toEqual({ error: expect.stringContaining("already running") });
  expect(await tool(h, "design_pass_start", { app: "nope" })).toEqual({ error: expect.stringContaining("unknown app") });
  expect(await tool(h, "design_pass_stop", { app: "acme" })).toEqual({ ok: { stopped: expect.any(String) } });
  expect(await tool(h, "design_pass_start", { app: "acme", depth: "scan" })).toEqual({ ok: { requested: "acme" } });
  const asked = await rows(h, "select body from events.log where kind = 'design.pass'");
  expect(asked).toHaveLength(1);
  await delivered(h, 1);
  // A later manual request is a new event, not a duplicate of the first.
  await rows(h, "update mod_design.runs set slot = null, status = 'done' where app = 'acme'");
  expect(await tool(h, "design_pass_start", { app: "acme" })).toEqual({ ok: { requested: "acme" } });
  expect(await rows(h, "select 1 from events.log where kind = 'design.pass'")).toHaveLength(2);
  await delivered(h, 2);
  await rows(h, "delete from mod_design.runs");
  expect(await deliver(h, "on_pass", [{ ...event("design.pass", "acme", "design"), body: asked[0]?.body }])).toEqual([expect.objectContaining({ kind: "create_task", body: expect.stringContaining("Depth scan") })]);
});

test("a secret's format is checked without the worker seeing it", async () => {
  h = await designWorld();
  const x = h;
  const bad = await x.core.settings.checkSecret(x.ws, { module: "design", name: "ui_logins", key: "acme", op: "set", value: { login_url: "not a url", username: "u", password: "p" } });
  expect(bad).toMatchObject({ code: "invalid", errors: [{ field: "login_url" }] });
  expect(await x.core.settings.checkSecret(x.ws, { module: "design", name: "ui_logins", key: "acme", op: "set", value: { login_url: "https://acme.example.com/login", username: "u", password: "hunter2-secret" } })).toBeUndefined();
  // The module's own hook gets the secret's name and operation only; its answer holds no value.
  const r = await x.host.workers.invoke("design", "hook:validate", { secret: { name: "ui_logins", op: "set", key: "acme" } }, 10_000);
  expect(r).toMatchObject({ ok: true, value: { ok: true } });
});

test("a ui_testing change is checked whole, and the page proposes it", async () => {
  h = await designWorld();
  const x = h;
  const bad = await x.host.workers.invoke("design", "hook:validate", { settings: { ui_testing: { apps: [{ name: "A", url: "ftp://x" }] } } }, 10_000);
  expect(bad).toMatchObject({ ok: true, value: { ok: false, errors: [{ field: "ui_testing" }, { field: "ui_testing" }] } });
  expect(await tool(x, "design_configure", { apps: [APP] })).toEqual({ ok: { changes: ["add acme"], _aidenhq: { settings_change: [{ kind: "setting", key: "ui_testing", value: { apps: [APP] } }] } } });
  expect(await tool(x, "design_configure", { apps: [{ name: "A" }] })).toEqual({ error: expect.stringContaining("apps[0]") });
});

test("evidence is stored for the run's own agent and read back in parts", async () => {
  h = await designWorld();
  const x = h;
  const run = await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, agent, model, status) values ('r-1','t','review','nobody','m','running') returning id");
  expect(run.rowCount).toBe(1);
  // Another agent's run is refused.
  expect(await tool(x, "design_evidence_put", { run: "r-1", files: [{ name: "a.png", data: "aGVsbG8=" }] }, true)).toEqual({ error: expect.stringContaining("belongs to another agent") });
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-1','a.png', 'aGVsbG8=')");
  expect(await tool(x, "design_image", { run: "r-1", name: "a.png", offset: 1, length: 3 })).toEqual({ ok: { data: Buffer.from("ell").toString("base64"), type: "image/png", size: 5 } });
});

test("design's agents hold only the tools they need", async () => {
  h = await designWorld();
  const granted = async (key: string) => (await rows(h as HostWorld, `select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.id = g.agent_id where a.key = '${key}' and g.connection = 'design' order by 1`)).map((r) => r.t);
  expect(await granted("ui-designer")).toEqual([]);
  expect(await granted("ui-reviewer")).toContain("design.design_run_finish");
  expect(await granted("ui-reviewer")).not.toContain("design.design_configure");
});

test("the UI testing page is a served view over tools Design declares, with the sign-ins its secret allows", async () => {
  h = await designWorld();
  // The Board registers `page` with its page routes; this world has no Board.
  h.host.registerOpNamespace("page", z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const page = r.manifest.pages?.["ui-testing"];
  expect(page).toMatchObject({ connection: "design", view: "ui://design/page", settings: ["ui_testing"] });
  const tools = r.manifest.connections?.design?.tools;
  for (const t of page?.tools ?? []) expect([...(tools?.read ?? []), ...(tools?.write ?? [])]).toContain(t);
  // The sign-ins panel offers exactly the fields the secret's shape holds: a stored entry with any other field is refused.
  const shape = r.manifest.secrets?.ui_logins?.shape?.fields?.map((f) => f.name).sort();
  expect(page?.secret_maps?.[0]?.fields.map((f) => f.name).sort()).toEqual(shape);
  const served = await h.host.workers.invoke("design", "page:ui-testing", {}, 20_000, {});
  if (!("ok" in served)) throw new Error(served.why);
  const view = served.value as { contents: { uri: string; mimeType: string; text: string }[] };
  expect(view.contents[0]).toMatchObject({ uri: "ui://design/page", mimeType: "text/html;profile=mcp-app" });
  expect(view.contents[0]?.text).toContain("/*kit:css*/");
  expect(view.contents[0]?.text).toContain("/*kit:js*/");
  // The page's reads: each app with its last run, and the recent runs.
  await setting(h, "ui_testing", { apps: [APP] });
  expect(await tool(h, "design_overview", {})).toMatchObject({ ok: { apps: [{ name: "acme" }] } });
  expect(await tool(h, "design_runs", { limit: 12 })).toEqual({ ok: { runs: [] } });
});
