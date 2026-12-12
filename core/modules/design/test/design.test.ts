import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeHostFor, localCodeHost, type JobPort } from "../../../src/sandbox/index.ts";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { designWorld } from "./world.ts";

// One world for the plain journeys, emptied before each one. A journey that wires computers or jobs, edits the manifest or changes grants boots its own, closed after it.
const fresh = sharedWorld(() => designWorld());
const owned: HostWorld[] = [];
afterEach(async () => {
  for (const w of owned.splice(0)) await w.close();
});
const own = async (o: Parameters<typeof designWorld>[0]) => {
  const w = await designWorld(o);
  owned.push(w);
  return w;
};
let h: HostWorld;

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
  for (let i = 0; i < 200 && (await rows(x, "select 1 from mod_design.deliveries where position like 'on_pass|%'")).length < n; i++) await Bun.sleep(50);
  expect(await rows(x, "select 1 from mod_design.deliveries where position like 'on_pass|%'")).toHaveLength(n);
}

test("a deployed ui_testing app gets one review", async () => {
  h = await fresh();
  await setting(h, "ui_testing", { apps: [APP, { name: "other", url: "https://o.example.com", schedule: "on-request" }] });
  const first = event("app.deployed", "acme");
  const got = await deliver(h, "on_apps", [first, event("app.deployed", "other")]);
  expect(got).toEqual([
    expect.objectContaining({
      kind: "create_task",
      agent: "ui-reviewer",
      position: first.position,
      markers: [expect.stringMatching(/^design:pass:acme:r-/)],
      body: expect.stringContaining("Models: design role:vision"),
    }),
  ]);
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

test("one event reaching two handlers is acted on by each once, and a replayed batch acts once", async () => {
  h = await fresh();
  await setting(h, "ui_testing", { apps: [APP] });
  const e = event("app.deployed", "acme");
  expect(await deliver(h, "on_apps", [e])).toHaveLength(1);
  expect(await deliver(h, "on_apps", [e])).toHaveLength(1);
  // The same position at another handler is its own receipt: the app's slot is held, so it files nothing.
  expect(await deliver(h, "on_github", [{ ...e, source: "github", kind: "push", body: { resource: "acme/web" } }])).toEqual([]);
  expect(await rows(h, "select position from mod_design.deliveries order by position")).toEqual([{ position: `on_apps|${e.position}` }, { position: `on_github|${e.position}` }]);
  expect(await rows(h, "select 1 from mod_design.runs")).toHaveLength(1);
});

test("a push to an app's repo reviews it, a requested pass goes through the same slot, and a stop frees it", async () => {
  h = await fresh();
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
  h = await fresh();
  const x = h;
  const bad = await x.core.settings.checkSecret(x.ws, { module: "design", name: "ui_logins", key: "acme", op: "set", value: { login_url: "not a url", username: "u", password: "p" } });
  expect(bad).toMatchObject({ code: "invalid", errors: [{ field: "login_url" }] });
  expect(await x.core.settings.checkSecret(x.ws, { module: "design", name: "ui_logins", key: "acme", op: "set", value: { login_url: "https://acme.example.com/login", username: "u", password: "hunter2-secret" } })).toBeUndefined();
  // A TOTP seed is optional, and base32 when given.
  const check = (totp_secret: string) => x.core.settings.checkSecret(x.ws, { module: "design", name: "ui_logins", key: "acme", op: "set", value: { login_url: "https://acme.example.com/login", username: "u", password: "p", totp_secret } });
  expect(await check("JBSW Y3DP EHPK 3PXP")).toBeUndefined();
  expect(await check("not-a-seed!")).toMatchObject({ code: "invalid", errors: [{ field: "totp_secret" }] });
  // The module's own hook gets the secret's name and operation only; its answer holds no value.
  const r = await x.host.workers.invoke("design", "hook:validate", { secret: { name: "ui_logins", op: "set", key: "acme" } }, 10_000);
  expect(r).toMatchObject({ ok: true, value: { ok: true } });
});

test("a ui_testing change is checked whole, and the page proposes it", async () => {
  h = await fresh();
  const x = h;
  const bad = await x.host.workers.invoke("design", "hook:validate", { settings: { ui_testing: { apps: [{ name: "A", url: "ftp://x" }] } } }, 10_000);
  expect(bad).toMatchObject({ ok: true, value: { ok: false, errors: [{ field: "ui_testing" }, { field: "ui_testing" }] } });
  expect(await tool(x, "design_configure", { apps: [APP] })).toEqual({ ok: { changes: ["add acme"], _aidenhq: { settings_change: [{ kind: "setting", key: "ui_testing", value: { apps: [APP] } }] } } });
  expect(await tool(x, "design_configure", { apps: [{ name: "A" }] })).toEqual({ error: expect.stringContaining("apps[0]") });
});

test("evidence is stored for the run's own agent and read back in parts", async () => {
  h = await fresh();
  const x = h;
  const run = await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, agent, model, status) values ('r-1','t','review','nobody','m','running') returning id");
  expect(run.rowCount).toBe(1);
  // Another agent's run is refused.
  expect(await tool(x, "design_evidence_put", { run: "r-1", files: [{ name: "a.png", data: "aGVsbG8=" }] }, true)).toEqual({ error: expect.stringContaining("belongs to another agent") });
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-1','a.png', 'aGVsbG8=')");
  expect(await tool(x, "design_image", { run: "r-1", name: "a.png", offset: 1, length: 3 })).toEqual({ ok: { data: Buffer.from("ell").toString("base64"), type: "image/png", size: 5 } });
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-1','report.json', $1)", [Buffer.from('{"bugs":[]}').toString("base64")]);
  expect(await tool(x, "design_image", { run: "r-1", name: "report.json", offset: 1, length: 6 })).toEqual({ ok: { text: '"bugs"', type: "application/json", size: 11, next: 7 } });
  // A part that would end inside a character stops before it; the next part starts there.
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-1','notes.md', $1)", [Buffer.from('{"a":"é"}').toString("base64")]);
  expect(await tool(x, "design_image", { run: "r-1", name: "notes.md", offset: 0, length: 7 })).toEqual({ ok: { text: '{"a":"', type: "text/markdown", size: 10, next: 6 } });
  expect(await tool(x, "design_image", { run: "r-1", name: "notes.md", offset: 6, length: 7 })).toEqual({ ok: { text: 'é"}', type: "text/markdown", size: 10, next: 10 } });
});

test("design's agents hold only the tools they need", async () => {
  h = await fresh();
  const granted = async (key: string) => (await rows(h as HostWorld, `select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.id = g.agent_id where a.key = '${key}' and g.connection = 'design' order by 1`)).map((r) => r.t);
  expect(await granted("ui-designer")).toEqual([]);
  expect(await granted("ui-reviewer")).toContain("design.design_run_finish");
  expect(await granted("ui-reviewer")).not.toContain("design.design_configure");
});

// Computers wired (a launcher nobody answers): the code connection's tools exist, so the UI Reviewer holds code_session.
function computers() {
  const dir = mkdtempSync(join(tmpdir(), "ahq-design-code-"));
  return {
    launcher: { url: "http://127.0.0.1:9", key: () => "launcher-key", boxUrl: "http://10.231.10.1:8200" },
    codeHost: codeHostFor({ local: localCodeHost(join(dir, "local")) }),
    dataDir: dir,
    scope: { listed: () => false, agentsOrgs: () => [] },
    price: () => "unlisted" as const,
    openrouterKey: () => undefined,
    image: () => "aidenhq-computer:test",
    backstopMs: 60_000,
  };
}
// A pass's task as a subscriber (`filer`'s) files it (by the system, with its markers) or as an agent's task_create could, held by a
// live attempt of `agent` as a session's work item is. `filed`: how `filer`'s subscriber touched it, as the kernel records it:
//   input     it filed the task (stamped `filed_by`, with the input it put on it);
//   parked    it filed the task onto a team no member can take (stamped, and no input);
//   enqueued  it only put input on a task someone else made (not stamped).
async function heldTask(x: HostWorld, agent: string, by: { kind: string; agent?: string }, markers: string[], filer = "design", filed: "input" | "parked" | "enqueued" = "input") {
  const q = (sql: string, args: unknown[]) => x.db.owner.pool.query(sql, args);
  const task = String((await q("insert into core.tasks (workspace_id, number, title, assignee_agent_id, created_by, created_authority) values ($1, (select coalesce(max(number), 0) + 1 from core.tasks where workspace_id = $1), 'pass', $2, $3, 'owner') returning id", [x.ws, agent, JSON.stringify(by)])).rows[0]?.id);
  for (const m of markers) await q("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3)", [x.ws, m, task]);
  const item = `w-${task}`;
  const attempt = `run-${task}`;
  await q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [x.ws, item, agent, task]);
  await q("insert into core.pending (workspace_id, agent_id, task_id, revision, item, live_run) values ($1, $2, $3, 1, $4, $5)", [x.ws, agent, task, item, attempt]);
  // Only the system files a subscriber's task, and the kernel stamps the filer on the task it inserts.
  if (filed !== "enqueued" && by.kind === "system") await q("update core.tasks set filed_by = $1 where id = $2", [filer, task]);
  if (filed !== "parked") await q("insert into core.inputs (workspace_id, agent_id, task_id, revision, key, sender, authority, body) values ($1, $2, $3, 1, $4, '{\"kind\":\"system\"}', 'owner', $5)", [x.ws, agent, task, `in-${task}`, JSON.stringify({ kind: "subscriber", module: filer, position: "1" })]);
  await x.db.owner.pool.query("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, fence) values ($1, $2, $3, $4, $2, $5, 'owner', 1)", [x.ws, attempt, agent, task, item]);
  return { ws: x.ws, agent, task, attempt, fence: 1, authority: "owner" };
}

test("with computers wired, the UI Reviewer opens coding sessions from the first start", async () => {
  h = await own({ code: computers() });
  const got = await rows(h, "select g.tool from core.grants g join core.agents a on a.id = g.agent_id where a.key = 'ui-reviewer' and g.connection = 'code'");
  expect(got.map((r) => r.tool)).toEqual(["code_session"]);
});

// The kernel's one-shot jobs: each run's input kept, and the answer `reply` gives (a sign-in job's result file).
function fakeJobs(reply: (input: Record<string, string>) => { output: unknown; log?: string } | Promise<{ output: unknown; log?: string }>) {
  const ran: { image: string; command: string[]; input: Record<string, string>; network: unknown }[] = [];
  const jobs: JobPort = {
    async run(j) {
      const input = JSON.parse(j.input) as Record<string, string>;
      ran.push({ image: j.image, command: j.command, input, network: j.network });
      const r = await reply(input);
      return { exitCode: 0, timedOut: false, output: JSON.stringify(r.output), log: r.log ?? "" };
    },
  };
  return { jobs, ran };
}
// The box asking: a session on the app's repo (or an agent run's computer holding its repos), from the default branch's head
// unless said otherwise.
const box = (o: { repo?: string; repos?: string[]; defaultBase?: boolean } = {}) => ({ sandbox: "sbx_0123456789abcdef01234567" as never, gen: 1, repos: o.repos ?? [o.repo ?? "acme/web"], defaultBase: o.defaultBase ?? true });
// A password a JSON or URL encoder changes, so every form of it is looked for.
const PASSWORD = 'p7 "q" \\ w9';
const SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const signedInState = (extra: { cookies?: unknown[]; origins?: unknown[] } = {}) => ({
  state: {
    cookies: [
      { name: "sid", value: "s-1", domain: "acme.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
      { name: "pref", value: "p", domain: ".example.com", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" },
      { name: "track", value: "t", domain: "idp.other.test", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "None" },
      ...(extra.cookies ?? []),
    ],
    origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "user", value: "reviewer@acme.example.com" }] }, { origin: "https://idp.other.test", localStorage: [] }, ...(extra.origins ?? [])],
  },
  login: { loginPath: "/login", loginTitle: "Sign in", origin: "https://acme.example.com" },
});

test("a pass's session signs in through the kernel, which hands its box only the app's session and never the login", async () => {
  const logged: string[] = [];
  const spy = (orig: (...a: unknown[]) => void) => (...a: unknown[]) => (logged.push(a.map(String).join(" ")), orig(...a));
  const [log, err, warn] = [console.log, console.error, console.warn];
  console.log = spy(log);
  console.error = spy(err);
  console.warn = spy(warn);
  let reply: (i: Record<string, string>) => { output: unknown; log?: string } | Promise<{ output: unknown; log?: string }> = () => ({ output: signedInState(), log: `typed ${PASSWORD} into #password` });
  const fake = fakeJobs((i) => reply(i));
  try {
    h = await own({ code: computers(), jobs: fake.jobs });
    const x = h;
    const boxOp = x.core.boxOp;
    if (!boxOp) throw new Error("the kernel has no box ops");
    await setting(x, "ui_testing", { apps: [APP, { name: "board-app", url: "https://board-app.example.com", aidenhq_app: true }] });
    const login = { login_url: "https://acme.example.com/login", username: "reviewer@acme.example.com", password: PASSWORD, totp_secret: SEED };
    x.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: { ...login, extra: "not a declared field" }, "board-app": login }));
    const reviewer = String((await rows(x, "select id from core.agents where key = 'ui-reviewer'"))[0]?.id);
    const pass = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:acme:r-pass", "design:pass:board-app:r-board"]);
    const forged = await heldTask(x, reviewer, { kind: "agent", agent: reviewer }, ["design:pass:acme:r-pass"]);
    const foreign = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:acme:r-pass"], "github");
    // A task only enqueued on by this module (input it put on a task someone else made) is not its own; one it filed onto a team
    // no member can take (no input at all) is.
    const enqueued = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:acme:r-pass"], "design", "enqueued");
    const parked = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:acme:r-pass"], "design", "parked");
    const insert = (id: string, app: string, depth: string, t = pass.task) =>
      x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, task, agent, model, status, depth, slot) values ($1, 't', 'pass', $2, $3, $4, 'm', 'running', $5, 1)", [id, app, t, pass.agent, depth]);
    await insert("r-pass", "acme", "tester");
    const ask = (r: typeof pass, app: string, op = "login", b = box()) => boxOp(r as never, "design", op, { app }, b);

    // The kernel signs in with the declared fields of the app's entry, in the computer image's engine, on the boxes network.
    const got = await ask(pass, "acme");
    expect(fake.ran).toEqual([{ image: "aidenhq-computer:test", command: ["node", "/opt/aidenhq/ui-review/main.ts", "login", "job"], input: login, network: "boxes" }]);
    // The box gets the session cut to the login's own site: its cookies (the host and a domain it lies in) and its storage.
    const want = signedInState();
    expect(got).toEqual({ status: 200, body: { state: { cookies: want.state.cookies.slice(0, 2), origins: want.state.origins.slice(0, 1) }, login: want.login } });

    // Another task or agent (a second session, another agent's job) is refused, as is an unknown app or op.
    expect(await ask(await heldTask(x, reviewer, { kind: "system" }, []), "acme")).toEqual({ status: 403, body: { error: expect.stringContaining("isn't acme's running pass") } });
    expect(await ask({ ...pass, agent: randomUUID() }, "acme")).toMatchObject({ status: 403 });
    expect(await ask(pass, "nope")).toMatchObject({ status: 403 });
    expect(await ask(pass, "acme", "nope")).toMatchObject({ status: 403 });
    // A task whose pass marker an agent wrote itself, or another module's subscriber filed, gets nothing.
    for (const t of [forged, foreign, enqueued]) {
      await x.db.owner.pool.query("update mod_design.runs set task = $1 where id = 'r-pass'", [t.task]);
      expect(await ask(t, "acme")).toEqual({ status: 403, body: { error: expect.stringContaining("isn't acme's running pass") } });
    }
    await x.db.owner.pool.query("update mod_design.runs set task = $1 where id = 'r-pass'", [parked.task]);
    expect(await ask(parked, "acme")).toMatchObject({ status: 200 });
    await x.db.owner.pool.query("update mod_design.runs set task = $1 where id = 'r-pass'", [pass.task]);
    // A session on another repo, or one that didn't start at its default branch's head (a PR head), gets nothing.
    expect(await ask(pass, "acme", "login", box({ repo: "evil/fork" }))).toEqual({ status: 403, body: { error: expect.stringContaining("doesn't hold acme's repo") } });
    // An agent run's own computer that brought the app's repo among others signs in as a coding session on it does.
    expect(await ask(pass, "acme", "login", box({ repos: ["acme/docs", "Acme/Web"] }))).toMatchObject({ status: 200 });
    expect(await ask(pass, "acme", "login", box({ defaultBase: false }))).toEqual({ status: 403, body: { error: expect.stringContaining("default branch") } });
    // A revoked code_session grant stops it: the box acts under the grant that opened it.
    await x.db.owner.pool.query("delete from core.grants where agent_id = $1 and connection = 'code' and tool = 'code_session'", [reviewer]);
    expect(await ask(pass, "acme")).toMatchObject({ status: 403 });
    await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', 'code_session')", [x.ws, reviewer]);
    // An app with no repo has no session of its own to hand the browser state to: its saved login signs nothing in.
    await setting(x, "ui_testing", { apps: [{ name: APP.name, url: APP.url, schedule: APP.schedule }, { name: "board-app", url: "https://board-app.example.com", aidenhq_app: true }] });
    expect(await ask(pass, "acme")).toEqual({ status: 403, body: { error: expect.stringContaining("has no repo") } });
    await setting(x, "ui_testing", { apps: [APP, { name: "board-app", url: "https://board-app.example.com", aidenhq_app: true }] });
    // An AidenHQ app is read-only: it is never signed in with a supplied login, even with an entry set and a pass running.
    await insert("r-board", "board-app", "tester");
    expect(await ask(pass, "board-app")).toEqual({ status: 403, body: { error: expect.stringContaining("AidenHQ app") } });
    expect(fake.ran).toHaveLength(3);

    // An app that keeps the login itself in its session (a password in localStorage, a TOTP seed in a cookie), in any
    // encoding: the whole session is refused, and the refusal names no part of the login.
    for (const leak of [
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "pw", value: PASSWORD }] }] },
      { cookies: [{ name: "pw", value: encodeURIComponent(PASSWORD), domain: "acme.example.com", path: "/" }] },
      { cookies: [{ name: "seed", value: SEED, domain: "acme.example.com", path: "/" }] },
      { cookies: [{ name: "auth", value: Buffer.from(JSON.stringify({ u: login.username, p: PASSWORD })).toString("base64"), domain: "acme.example.com", path: "/" }] },
      // Split across two localStorage entries, two cookies, and a localStorage entry then a cookie: each page keeps the pieces on
      // its own, but the sequence reassembles the password.
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "a", value: PASSWORD.slice(0, 4) }, { name: "b", value: PASSWORD.slice(4) }] }] },
      { cookies: [{ name: "p1", value: PASSWORD.slice(0, 5), domain: "acme.example.com", path: "/" }, { name: "p2", value: PASSWORD.slice(5), domain: "acme.example.com", path: "/" }] },
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "half", value: PASSWORD.slice(0, 6) }] }], cookies: [{ name: "rest", value: PASSWORD.slice(6), domain: "acme.example.com", path: "/" }] },
      // A decoy entry between the halves still spells the password across the sequence.
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "a", value: `k${PASSWORD.slice(0, 3)}` }, { name: "decoy", value: "x" }, { name: "b", value: PASSWORD.slice(3, 7) }, { name: "c", value: `${PASSWORD.slice(7)}k` }] }] },
      // A cookie first and then localStorage, the two joined the other way round.
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "rest", value: PASSWORD.slice(6) }] }], cookies: [{ name: "half", value: PASSWORD.slice(0, 6), domain: "acme.example.com", path: "/" }] },
      // The suffix stored before the prefix, in localStorage and in cookies: neither entry on its own is the password, and only
      // reading the sequence backwards reassembles it.
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "b", value: PASSWORD.slice(5) }, { name: "a", value: PASSWORD.slice(0, 5) }] }] },
      { cookies: [{ name: "p2", value: PASSWORD.slice(4), domain: "acme.example.com", path: "/" }, { name: "p1", value: PASSWORD.slice(0, 4), domain: "acme.example.com", path: "/" }] },
    ]) {
      reply = () => ({ output: signedInState(leak) });
      const r = await ask(pass, "acme");
      expect(r).toEqual({ status: 403, body: { error: expect.stringContaining("keeps the login itself") } });
    }
    // A failed sign-in says the engine's own reason, with anything of the login in it blanked; the job's log never leaves.
    reply = () => ({ output: { error: `the sign-in was refused for ${login.username} with ${PASSWORD}` }, log: PASSWORD });
    const refused = await ask(pass, "acme");
    expect(refused).toEqual({ status: 403, body: { error: "the sign-in was refused for *** with ***" } });
    reply = () => ({ output: "not a session", log: PASSWORD });
    expect(await ask(pass, "acme")).toEqual({ status: 502, body: { error: "the sign-in gave no answer" } });

    // Two asks while one sign-in runs share it; a pass stopped while its browser signed in gets nothing of it.
    let release = () => {};
    let started = () => {};
    const running = new Promise<void>((ok) => (started = ok));
    const ran = fake.ran.length;
    reply = () => new Promise((ok) => { release = () => ok({ output: signedInState() }); started(); });
    const both = Promise.all([ask(pass, "acme"), ask(pass, "acme")]);
    await running;
    await x.db.owner.pool.query("update mod_design.runs set status = 'stopped', slot = null where id = 'r-pass'");
    release();
    const stopped = { status: 403, body: { error: expect.stringContaining("isn't acme's running pass") } };
    expect(await both).toEqual([stopped, stopped]);
    expect(fake.ran.length).toBe(ran + 1);
    await x.db.owner.pool.query("update mod_design.runs set status = 'running', slot = 1 where id = 'r-pass'");
    // A login saved again while the browser signed in with the old one: that session never leaves.
    reply = async () => (x.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: { ...login, password: "pw-new-0f1e" } })), { output: signedInState() });
    expect(await ask(pass, "acme")).toEqual({ status: 409, body: { error: expect.stringContaining("changed while signing in") } });
    // A short password counts too, when a value holds exactly it.
    x.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: { ...login, password: "p1" } }));
    for (const leak of [
      { cookies: [{ name: "pin", value: "p1", domain: "acme.example.com", path: "/" }] },
      // Standard Base64 keeps its padding: as stored, and URL-encoded.
      { cookies: [{ name: "pin", value: "cDE=", domain: "acme.example.com", path: "/" }] },
      { cookies: [{ name: "pin", value: "cDE%3D", domain: "acme.example.com", path: "/" }] },
      { origins: [{ origin: "https://acme.example.com", localStorage: [{ name: "remember", value: JSON.stringify({ user: login.username, pass: "p1" }) }] }] },
      { cookies: [{ name: "jwt", value: `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: "u", pw: "p1" })).toString("base64url")}.sig`, domain: "acme.example.com", path: "/" }] },
    ]) {
      reply = () => ({ output: signedInState(leak) });
      expect(await ask(pass, "acme")).toEqual({ status: 403, body: { error: expect.stringContaining("keeps the login itself") } });
    }
    reply = () => ({ output: signedInState() });
    expect(await ask(pass, "acme")).toMatchObject({ status: 200 });
    x.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: login }));

    // A scan doesn't sign in; a finished or stopped pass gets nothing.
    reply = () => ({ output: signedInState() });
    await x.db.owner.pool.query("update mod_design.runs set depth = 'scan' where id = 'r-pass'");
    expect(await ask(pass, "acme")).toMatchObject({ status: 403 });
    await x.db.owner.pool.query("update mod_design.runs set depth = 'tester', status = 'done', slot = null where id = 'r-pass'");
    expect(await ask(pass, "acme")).toMatchObject({ status: 403 });

    // The login is in no table the kernel or the module writes (events, journals, runs, call logs) and in no log line.
    const tables = await rows(x, "select table_schema as s, table_name as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')");
    for (const { s, t } of tables) {
      const hit = await rows(x, `select 1 from "${String(s)}"."${String(t)}" as r where r::text like '%7f3c9a%' or r::text like '%JBSWY3DP%' limit 1`);
      expect(`${String(s)}.${String(t)}: ${hit.length}`).toBe(`${String(s)}.${String(t)}: 0`);
    }
    expect(logged.filter((l) => l.includes("7f3c9a") || l.includes("JBSWY3DP"))).toEqual([]);
  } finally {
    [console.log, console.error, console.warn] = [log, err, warn];
  }
});

test("an AidenHQ app's pass gets a read-only session for its box, never a supplied login", async () => {
  h = await own({ code: computers(), jobs: fakeJobs(() => ({ output: {} })).jobs });
  const x = h;
  const boxOp = x.core.boxOp;
  if (!boxOp) throw new Error("the kernel has no box ops");
  await setting(x, "ui_testing", { apps: [APP, { name: "board-app", url: "https://board-app.example.com", aidenhq_app: true }] });
  const reviewer = String((await rows(x, "select id from core.agents where key = 'ui-reviewer'"))[0]?.id);
  const pass = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:board-app:r-board", "design:pass:acme:r-pass"]);
  for (const [id, app] of [["r-board", "board-app"], ["r-pass", "acme"]]) {
    await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, task, agent, model, status, depth, slot) values ($1, 't', 'pass', $2, $3, $4, 'm', 'running', 'signed-in', 1)", [id, app, pass.task, reviewer]);
  }
  const ask = (app: string, b = box({ repo: "any/repo" })) => boxOp(pass as never, "design", "app-session", { app }, b);
  // Not an AidenHQ app: its session comes from a supplied login or the ladder's other rungs.
  expect(await ask("acme", box())).toEqual({ status: 403, body: { error: expect.stringContaining("isn't an AidenHQ app") } });
  // The pass's app must be one the apps platform runs.
  expect(await ask("board-app")).toEqual({ status: 403, body: { error: "no enabled app board-app" } });
  await x.db.owner.pool.query("insert into core.apps (workspace_id, name, module, owner, decl, address) values ($1, 'board-app', 'apps', 'ui-reviewer', '{}', '10.232.0.2:8080')", [x.ws]);
  const got = await ask("board-app");
  expect(got).toEqual({ status: 200, body: { app: "board-app", cookie: { name: "aidenhq-app-session", value: expect.stringMatching(/^ahqb_[A-Za-z0-9_-]{43}$/), expires: expect.any(String) } } });
  // Only an agent that may look at apps with app_view gets one.
  await x.db.owner.pool.query("delete from core.grants where agent_id = $1 and connection = 'apps' and tool = 'app_view'", [reviewer]);
  expect(await ask("board-app")).toMatchObject({ status: 403 });
  // A session that didn't start at its default branch's head gets none.
  await x.db.owner.pool.query("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'apps', 'app_view')", [x.ws, reviewer]);
  expect(await ask("board-app", box({ repo: "any/repo", defaultBase: false }))).toMatchObject({ status: 403 });
});

test("the box puts its own run's files and reads any run's, as bytes", async () => {
  h = await own({ code: computers() });
  const x = h;
  const reviewer = String((await rows(x, "select id from core.agents where key = 'ui-reviewer'"))[0]?.id);
  const pass = await heldTask(x, reviewer, { kind: "system" }, []);
  await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, task, agent, model, status) values ('r-pass', 't', 'pass', 'acme', $1, $2, 'm', 'running')", [pass.task, reviewer]);
  await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, task, agent, model, status) values ('r-old', 't', 'pass', 'acme', null, 'someone', 'm', 'done')");
  const op = (r: typeof pass, name: string, body: unknown) => x.core.boxOp?.(r as never, "design", name, body, box());
  // The pass's evidence goes onto its own run; another agent's box can't write to it.
  expect(await op(pass, "evidence-put", { run: "r-pass", files: [{ name: "queue.json", data: Buffer.from('{"a":"é"}').toString("base64") }] })).toEqual({ status: 200, body: { stored: 1 } });
  expect(await op({ ...pass, agent: randomUUID() }, "evidence-put", { run: "r-pass", files: [{ name: "a.png", data: "aGVsbG8=" }] })).toMatchObject({ status: 403 });
  expect(await op(pass, "evidence-put", { run: "r-old", files: [{ name: "a.png", data: "aGVsbG8=" }] })).toEqual({ status: 403, body: { error: expect.stringContaining("isn't this task's") } });
  // Reading is byte-exact, a text file too, cut wherever the part ends; an earlier run's queue restores the same way.
  expect(await op(pass, "evidence-get", { run: "r-pass", name: "queue.json", offset: 0, length: 7 })).toEqual({ status: 200, body: { data: Buffer.from('{"a":"é"}').subarray(0, 7).toString("base64"), type: "application/json", size: 10 } });
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-old', 'queue.json', 'W10=')");
  expect(await op(pass, "evidence-get", { run: "r-old", name: "queue.json", offset: 0, length: 600000 })).toEqual({ status: 200, body: { data: "W10=", type: "application/json", size: 2 } });
  expect(await op(pass, "evidence-get", { run: "r-old", name: "nope.json", offset: 0, length: 10 })).toMatchObject({ status: 403 });
  expect(await op(pass, "evidence-get", { run: "r-old" })).toEqual({ status: 403, body: { error: "send { run, name, offset, length }" } });
  // Attach: a file of this task's run lands on this task, by the kernel; the answer names it and carries none of its bytes.
  const png = Buffer.from("png-bytes-4e1d").toString("base64");
  await x.db.owner.pool.query("insert into mod_design.evidence (run, name, data) values ('r-pass', 'fix-1-before.png', $1), ('r-old', 'old.png', $1)", [png]);
  const attached = await op(pass, "evidence-attach", { run: "r-pass", names: ["fix-1-before.png"] });
  expect(attached).toEqual({ status: 200, body: { attached: [{ name: "fix-1-before.png", id: expect.any(String) }] } });
  expect(JSON.stringify(attached)).not.toContain(png);
  expect(await rows(x, `select task_id::text as task, name, mime, convert_from(bytes, 'utf8') as text from core.attachments`)).toEqual([{ task: pass.task, name: "fix-1-before.png", mime: "image/png", text: "png-bytes-4e1d" }]);
  // Another task's run, or another task asking, attaches nothing.
  expect(await op(pass, "evidence-attach", { run: "r-old", names: ["old.png"] })).toEqual({ status: 403, body: { error: expect.stringContaining("isn't this task's") } });
  const other = await heldTask(x, reviewer, { kind: "system" }, []);
  expect(await op(other, "evidence-attach", { run: "r-pass", names: ["fix-1-before.png"] })).toMatchObject({ status: 403 });
  // Called as a tool, it says where it runs: no image through the model.
  expect(await tool(x, "design_evidence_attach", { run: "r-pass", names: ["fix-1-before.png"] }, true)).toEqual({ error: expect.stringContaining("ui-review attach") });
  await x.db.owner.pool.query("delete from core.grants where agent_id = $1 and connection = 'design' and tool = 'design_evidence_attach'", [reviewer]);
  expect(await op(pass, "evidence-attach", { run: "r-pass", names: ["fix-1-before.png"] })).toEqual({ status: 403, body: { error: expect.stringContaining("design_evidence_attach") } });
  expect(await rows(x, "select 1 from core.attachments")).toHaveLength(1);
  // Each acts as its tool: without the agent's grant, nothing is read or stored.
  await x.db.owner.pool.query("delete from core.grants where agent_id = $1 and connection = 'design' and tool in ('design_image', 'design_evidence_put')", [reviewer]);
  expect(await op(pass, "evidence-get", { run: "r-old", name: "queue.json", offset: 0, length: 10 })).toEqual({ status: 403, body: { error: expect.stringContaining("design_image") } });
  expect(await op(pass, "evidence-put", { run: "r-pass", files: [{ name: "b.png", data: "aGVsbG8=" }] })).toEqual({ status: 403, body: { error: expect.stringContaining("design_evidence_put") } });
  expect(await rows(x, "select 1 from mod_design.evidence where name = 'b.png'")).toEqual([]);
});

test("the kernel signs in only with a secret the module marks for boxes", async () => {
  const fake = fakeJobs(() => ({ output: signedInState() }));
  h = await own({ code: computers(), jobs: fake.jobs, edit: { "manifest.yaml": (t) => t.replace("    box: true\n", "") } });
  const x = h;
  await setting(x, "ui_testing", { apps: [APP] });
  x.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: { login_url: "https://acme.example.com/login", username: "u", password: "pw-unmarked" } }));
  const reviewer = String((await rows(x, "select id from core.agents where key = 'ui-reviewer'"))[0]?.id);
  const held = await heldTask(x, reviewer, { kind: "system" }, ["design:pass:acme:r-pass"]);
  await x.db.owner.pool.query("insert into mod_design.runs (id, target, kind, app, task, agent, model, status, depth, slot) values ('r-pass', 't', 'pass', 'acme', $1, $2, 'm', 'running', 'tester', 1)", [held.task, reviewer]);
  const r = await x.core.boxOp?.(held as never, "design", "login", { app: "acme" }, box());
  expect(r).toEqual({ status: 502, body: { error: expect.stringContaining("doesn't declare as a box map") } });
  expect(fake.ran).toEqual([]);
});

test("the UI testing page is a served view over tools Design declares, with the sign-ins its secret allows", async () => {
  h = await fresh();
  // The Board registers `page` with its page routes; this world has no Board.
  h.host.registerOpNamespace("page", z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  const r = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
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
  expect(await tool(h, "design_overview", {})).toMatchObject({ ok: { apps: [{ name: "acme", login: false, today_usd: 0 }] } });
  expect(await tool(h, "design_apps", {})).toMatchObject({ ok: { apps: [{ name: "acme", login: false }] } });
  // A supplied login is reported as set (never its contents), for that app only.
  h.vault.put("secrets/design/ui_logins", JSON.stringify({ acme: { login_url: "https://acme.example.com/login", username: "u", password: "hunter2-secret" } }));
  const withLogin = JSON.stringify(await tool(h, "design_overview", {}));
  expect(withLogin).toContain('"login":true');
  expect(withLogin).not.toContain("hunter2-secret");
  expect(await tool(h, "design_apps", {})).toMatchObject({ ok: { apps: [{ name: "acme", login: true }] } });
  expect(await tool(h, "design_runs", { limit: 12 })).toEqual({ ok: { runs: [] } });
});
