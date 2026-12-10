import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppSpec, AppStatus } from "../../launcher/protocol.ts";
import { appSchema, gateTable, identityKeys, myAppsFor, whoIs, type GateDeps } from "../../src/modhost/index.ts";
import { appsPart } from "../../src/apps/index.ts";
import type { AppImages } from "../../src/apps/index.ts";
import type { JobOutcome, JobPort, JobRun } from "../../src/sandbox/index.ts";
import { fixtures, hostWorld, type HostWorld } from "../modhost-world.ts";
import { until } from "../until.ts";
import { z } from "zod";

// Pull request previews (legacy apps-mcp previews.ts): the real apps platform says which PRs of a shared app preview, from the
// change feed's events; the kernel builds and runs each at its head in the background, as `<app>-pr-<n>` with its parent's
// declaration and the preview overrides, and the gate opens it at pr-<n>.<host> with the parent's access.

const MODULES = join(import.meta.dir, "../../modules");
const RUN = join(fixtures, "apps-run");
const sha = (c: string) => c.repeat(40);
const Effects = z.array(z.object({ position: z.string(), tool: z.string(), args: z.object({ repo: z.string(), number: z.number(), marker: z.string(), body: z.string(), comment: z.number().optional() }), ref: z.string().optional() }));
const digest = (s: string) => `example.test/dash@sha256:${s.slice(0, 1).repeat(64)}`;

// The deploy port: every start answers healthy at once, unless its image is in `bad`; `held` keeps a build waiting.
function fakePort() {
  const starts: { name: string; gen: number; spec: AppSpec }[] = [];
  const stops: { name: string; gen: number; remove: boolean }[] = [];
  const bad = new Set<string>();
  const now = new Map<string, AppStatus>();
  const port: AppPort = {
    async start(name, gen, spec) {
      starts.push({ name, gen, spec });
      const s: AppStatus = { gen, state: "running", healthy: !bad.has(spec.image), restarts: 0, exitCode: null, oom: false, address: `10.232.0.${starts.length + 1}:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    async stop(name, gen, o) {
      stops.push({ name, gen, remove: o?.remove === true });
      if (o?.remove) now.delete(name);
    },
    async status(name) {
      return now.get(name) ?? null;
    },
    async logs() {
      return "";
    },
  };
  return { port, starts, stops, bad };
}

let h: HostWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

// The renderer, for the identity gate: `answer` is what a page check's probes got (by default every one refused).
function fakeJobs() {
  const runs: JobRun[] = [];
  let answer: (job: JobRun, input: Record<string, unknown>) => unknown = (_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [] });
  const jobs: JobPort = {
    async run(job): Promise<JobOutcome> {
      runs.push(job);
      const out = await answer(job, JSON.parse(job.input));
      return { exitCode: out === undefined ? 1 : 0, timedOut: false, output: out === undefined ? null : JSON.stringify(out), log: "" };
    },
  };
  return { jobs, runs, answer: (f: typeof answer) => (answer = f) };
}

async function previewWorld(o: { render?: boolean } = {}) {
  const official = mkdtempSync(join(tmpdir(), "ahq-previews-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const fake = fakePort();
  const built: { name: string; sha: string | undefined; repo: string | undefined; branch: string | undefined }[] = [];
  const held = new Map<string, () => void>();
  const images: AppImages = {
    state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40),
    async image(app, at) {
      built.push({ name: app.name, sha: at, repo: app.repo, branch: app.branch });
      if (at && held.has(at)) await new Promise<void>((ok) => held.set(at, ok));
      if (at === sha("f")) throw new Error("npm ci failed");
      return { image: digest(at ?? "a"), sha: at ?? sha("a") };
    },
  };
  const jobs = fakeJobs();
  const render = o.render ? { jobs: jobs.jobs, renderImage: `example.test/computer@sha256:${"c".repeat(64)}` } : {};
  const w = await hostWorld({ livenessMs: 30_000, dirs: { official, local: join(RUN, "local") }, parts: { apps: appsPart }, apps: { port: fake.port, images, agentsOrgs: () => ["Example-Org"], toolsUrl: "http://gate:3131/apps/v1", ...render } });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  w.vault.put("apps/dash/DASH_SALT", "salt-value");
  const setting = async (key: string, value: unknown) => {
    await w.q("insert into core.settings (workspace_id, key, value) values ($1, $2, $3) on conflict (workspace_id, key) do update set value = excluded.value", [w.ws, key, JSON.stringify(value)]);
    await w.q("select pg_notify('core_settings', $1)", [w.ws]);
  };
  const share = (app: string, host: string, aud?: string) => w.q("insert into core.app_access (workspace_id, app, host, aud, default_role) values ($1, $2, $3, $4, 'blocked') on conflict (workspace_id, app) do update set host = excluded.host", [w.ws, app, host, aud ?? null]);
  let n = 0;
  const invoke = async (handler: string, events: unknown[]) => {
    const r = await w.host.workers.invoke("apps-platform", `subscriber:apps-platform.${handler}`, { events }, 30_000);
    if (!("ok" in r)) throw new Error(`${handler}: ${JSON.stringify(r)}`);
    const out = Effects.parse(r.value);
    sent.push(...out);
    return out;
  };
  // Every note owed so far that the test hasn't read yet.
  const sent: z.infer<typeof Effects> = [];
  const take = async () => (await tick(), sent.splice(0));
  // A change-feed event on example-org/dash, as the github module emits it.
  const event = (kind: string, number: number, head: string, more: Record<string, unknown> = {}) => ({ position: String(++n), kind, body: { resource: "example-org/dash", data: { number, head, base_ref: "main", fork: false, ...more } } });
  const pr = (kind: string, number: number, head: string, more: Record<string, unknown> = {}) => invoke("on_github", [event(kind, number, head, more)]);
  // The feed's baseline for example-org/dash: until it is seen, the repository's open PRs are unknown.
  const resync = (open: { number: number; head: string }[] = []) => invoke("on_github", [{ position: String(++n), kind: "github.resync", body: { resource: "Example-Org/dash", data: { open: open.map((o) => ({ ...o, author: "zed", draft: false, base_ref: "main", fork: false })) } } }]);
  const tick = () => invoke("on_previews", [{ position: String(++n), kind: "apps-platform.tick", body: { name: "previews" } }]);
  const rows = async () => (await w.q("select name, sha, state, reason, address from core.app_previews where workspace_id = $1 order by name", [w.ws])).map((r) => ({ ...r }));
  const upNow = (names: string[]) => until(`previews ${names.join(", ")} upNow`, async () => {
    const r = await rows();
    return names.every((x) => r.some((p) => p.name === x && (p.state === "healthy" || p.state === "failed"))) && r;
  });
  const gate = (settings: Record<string, unknown>): GateDeps => ({ store: w.core.store, ws: w.ws, vault: w.vault.vault, signin: () => "https://board.example.com", setting: (k) => settings[k], session: async () => undefined });
  return { ...w, fake, jobs, built, held, setting, share, event, pr, resync, tick, take, invoke, rows, upNow, gate };
}

test("a shared app's newest three same-repository PRs into its branch preview at their heads, as the parent with the overrides", async () => {
  const a = await previewWorld();
  h = a;
  // Previews off, or the app not shared: nothing runs.
  await a.pr("pull_request.opened", 1, sha("1"));
  expect(await a.rows()).toEqual([]);
  await a.share("dash", "dash.example.com", "aud-dash");
  await a.setting("app_previews", true);
  // A repository the change feed doesn't watch gets none.
  await Bun.sleep(300);
  await a.tick();
  expect(await a.rows()).toEqual([]);
  // Watched by the change feed: previews follow its events.
  await a.setting("github_repos", ["Example-Org/dash"]);
  await until("previews on", async () => (await a.tick(), (await a.rows()).length > 0));
  await a.upNow(["dash-pr-1"]);

  // PRs 2 to 5 into main from the same repository, 6 from a fork, 7 into another branch: the newest three of 1-5 preview.
  await a.invoke("on_github", [...[2, 3, 4, 5].map((x) => a.event("pull_request.opened", x, sha(String(x)))), a.event("pull_request.opened", 6, sha("6"), { fork: true }), a.event("pull_request.opened", 7, sha("7"), { base_ref: "dev" })]);
  await a.upNow(["dash-pr-3", "dash-pr-4", "dash-pr-5"]);
  await until("dash-pr-1 removed", async () => (await a.rows()).length === 3);
  expect((await a.rows()).map((r) => r.name)).toEqual(["dash-pr-3", "dash-pr-4", "dash-pr-5"]);
  // Built from the parent's repository and branch at the PR's head.
  expect(a.built.filter((b) => b.name === "dash-pr-5")).toEqual([{ name: "dash-pr-5", sha: sha("5"), repo: "example-org/dash", branch: "main" }]);

  // The parent's declaration with the overrides: its own login and placeholders, no calls, never stateful, the parent's limits.
  const start = a.fake.starts.find((s) => s.name === "dash-pr-5");
  if (!start) throw new Error("dash-pr-5 never started");
  const login = await a.host.apps.login("dash-pr-5");
  const db = String((await a.q("select current_database() as d"))[0]?.d);
  expect(start.spec).toEqual({
    image: digest(sha("5")),
    port: 8080,
    health: "/api/health?deep=1",
    limits: { memoryMb: 1024, cpus: 2, pids: 300 },
    stateful: false,
    startBy: expect.any(Number),
    env: { AIDENHQ_APP: "dash-pr-5", AIDENHQ_APP_URL: "https://pr-5.dash.example.com" },
    secrets: { DASH_SALT: expect.stringMatching(/^[0-9a-f]{48}$/), DATABASE_URL: `postgres://${login}:${encodeURIComponent(await a.host.apps.password("dash-pr-5"))}@postgres:5432/${db}`, AIDENHQ_IDENTITY_KEYS: identityKeys(a.vault.vault) },
  });
  expect(start.spec.secrets.DASH_SALT).not.toBe("salt-value");
  expect(login).not.toBe(await a.host.apps.login("dash"));
  expect((await a.q("select 1 from pg_namespace where nspname = $1", [appSchema("dash-pr-5")])).length).toBe(1);

  // Each PR gets one note once its preview is up: the address, rewritten in place (one marker per app).
  // PR 1 fell out of the newest three before its note was said: it gets none.
  const notes = await a.take();
  expect(notes.map((x) => `${x.tool} ${x.args.number} ${x.args.marker}${x.args.body.endsWith("removed.") ? " removed" : ""}`).sort()).toEqual([
    "pr_note_put 3 aidenhq-preview-dash",
    "pr_note_put 4 aidenhq-preview-dash",
    "pr_note_put 5 aidenhq-preview-dash",
  ]);
  expect(notes.find((x) => x.args.number === 5)?.args.body).toContain("https://pr-5.dash.example.com");
  expect(notes.find((x) => x.args.number === 5)?.args.body).toStartWith("<!-- aidenhq-preview-dash -->\n**Preview** of `555555555555`");
  expect(await a.take()).toEqual([]);

  // A push: the preview follows its head (a new generation, the same placeholders), and the note says the new head.
  await a.pr("pull_request.synchronize", 5, sha("8"));
  await until("dash-pr-5 at its new head", async () => (await a.rows()).find((r) => r.name === "dash-pr-5" && r.sha === sha("8") && r.state === "healthy"));
  const again = a.fake.starts.filter((s) => s.name === "dash-pr-5");
  expect(again.map((s) => s.gen)).toEqual([1, 2]);
  expect(again[1]?.spec.secrets.DASH_SALT).toBe(start.spec.secrets.DASH_SALT);
  expect((await a.take()).map((x) => [x.args.number, x.args.body.includes("`888888888888`")])).toEqual([[5, true]]);

  // A close: that preview goes with everything it had and its note says so; PR 2 is among the newest three now.
  await a.pr("pull_request.closed", 4, sha("4"), { merged: true });
  expect((await a.take()).filter((x) => x.args.number === 4).map((x) => x.args.body)).toEqual(["<!-- aidenhq-preview-dash -->\n**Preview** of `444444444444` removed."]);
  await until("dash-pr-4 removed", async () => !(await a.rows()).some((r) => r.name === "dash-pr-4"));
  expect(a.fake.stops).toContainEqual({ name: "dash-pr-4", gen: 1, remove: true });
  expect((await a.q("select 1 from pg_roles where rolname = $1", [await a.host.apps.login("dash-pr-4")])).length).toBe(0);
  await a.upNow(["dash-pr-2"]);

  // The gate: each preview at pr-<n>.<host> with the parent's audience, and only while previews are on.
  const on = await gateTable(a.gate({ app_previews: true }));
  expect(on.hosts["pr-5.dash.example.com"]).toEqual({ app: "dash-pr-5", origin: "https://pr-5.dash.example.com", aud: "aud-dash", parent: "dash" });
  expect(on.apps["dash-pr-5"]?.address).toStartWith("10.232.0.");
  expect(Object.keys((await gateTable(a.gate({}))).hosts).filter((x) => x.startsWith("pr-"))).toEqual([]);

  // Previews off: every one goes.
  await a.setting("app_previews", false);
  await until("previews off", async () => (await a.tick(), (await a.rows()).length === 0));
}, 90_000);

test("the gate opens a preview with its parent's role, never lists it on My apps, and a blocked person stays out", async () => {
  const a = await previewWorld();
  h = a;
  await a.share("dash", "dash.example.com");
  await a.setting("app_previews", true);
  await a.setting("github_repos", ["example-org/dash"]);
  await a.resync();
  await a.pr("pull_request.opened", 9, sha("9"));
  // A preview is made by a reconcile tick: drive it, so the wait doesn't depend on a timer under machine load.
  await until("previews dash-pr-9 upNow", async () => (await a.tick(), (await a.rows()).some((p) => p.name === "dash-pr-9" && (p.state === "healthy" || p.state === "failed"))));
  await a.q("insert into core.app_roles (workspace_id, app, email, role) values ($1, 'dash', 'ann@example.test', 'member')", [a.ws]);
  const g = a.gate({ app_previews: true, my_apps: { host: "apps.example.com" } });
  // The parent's role, answered for the preview: its identity token is for the preview alone.
  expect(await whoIs(g, { host: "pr-9.dash.example.com", email: "ann@example.test" })).toEqual({ email: "ann@example.test", name: "", role: "member", app: "dash-pr-9" });
  expect(await whoIs(g, { host: "pr-9.dash.example.com", email: "bob@example.test" })).toEqual({ status: 403, why: "forbidden: this app isn't shared with you" });
  // A preview of a PR with no preview, or of a host that isn't shared, is no host.
  expect(await whoIs(g, { host: "pr-8.dash.example.com", email: "ann@example.test" })).toMatchObject({ status: 403 });
  const mine = await myAppsFor(g, { host: "apps.example.com", email: "ann@example.test" });
  expect("apps" in mine ? mine.apps.map((x) => x.host) : mine).toEqual(["dash.example.com"]);
}, 60_000);

test("a preview that fails says why on its PR and never holds up a production deploy", async () => {
  const a = await previewWorld();
  h = a;
  await a.share("dash", "dash.example.com");
  await a.setting("app_previews", true);
  await a.setting("github_repos", ["example-org/dash"]);
  await a.resync();
  // A build that never comes back while the app deploys: the deploy goes through.
  a.held.set(sha("c"), () => undefined);
  await a.pr("pull_request.opened", 11, sha("c"));
  await until("the held build", async () => a.built.some((b) => b.sha === sha("c")));
  const deployed = await a.core.writes.moduleWrite(a.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "d1", connection: "apps", tool: "app_deploy", args: { name: "dash" } });
  expect(deployed).toMatchObject({ kind: "ok", result: { ok: true, app: "dash" } });
  a.held.get(sha("c"))?.();

  // A build that fails, and one that never answers healthy: each settles failed, its note says why, and a tick says it once.
  await a.q("update core.apps set decl = jsonb_set(decl, '{health,grace_sec}', '1') where workspace_id = $1 and name = 'dash'", [a.ws]);
  await a.pr("pull_request.opened", 12, sha("f"));
  a.fake.bad.add(digest(sha("d")));
  await a.pr("pull_request.opened", 13, sha("d"));
  const r = await a.upNow(["dash-pr-12", "dash-pr-13"]);
  expect(r.find((x) => x.name === "dash-pr-12")).toMatchObject({ state: "failed", reason: "it couldn't be built or started (npm ci failed)", address: null });
  expect(r.find((x) => x.name === "dash-pr-13")).toMatchObject({ state: "failed", address: null });
  expect(a.fake.stops).toContainEqual({ name: "dash-pr-13", gen: 1, remove: false });
  const notes = await a.take();
  expect(notes.find((x) => x.args.number === 12)?.args.body).toContain("didn't come up: it couldn't be built or started (npm ci failed). The next push tries again.");
  expect(notes.find((x) => x.args.number === 13)?.args.body).toContain("didn't come up: it wasn't healthy after 1s");
  expect(await a.take()).toEqual([]);
  // The same head is not tried again; a note that failed to post is said again on the next pass.
  const builds = a.built.length;
  const ref = notes.find((x) => x.args.number === 12)?.ref ?? "";
  expect(await a.invoke("on_previews", [{ position: "outcome-1", kind: "call.outcome", body: { position: "x", ref, connection: "github", tool: "pr_note_put", outcome: "failed", why: "502" } }])).toEqual([]);
  expect((await a.take()).map((x) => x.args.number)).toEqual([12]);
  expect(a.built.length).toBe(builds);
}, 90_000);

test("a note carried from legacy waits for its repository's baseline, then rewrites legacy's comment", async () => {
  const a = await previewWorld();
  h = a;
  await a.share("dash", "dash.example.com");
  await a.setting("app_previews", true);
  await a.setting("github_repos", ["example-org/dash"]);
  await a.db.owner.pool.query(`insert into "mod_apps_platform".previews (name, app, pr, said, comment) values ('dash-pr-4', 'dash', 4, $1, 4242)`, [`${sha("4")}:carried`]);
  // Before the feed's first read nothing says PR 4 closed: the note stays.
  expect(await a.take()).toEqual([]);
  expect((await a.db.owner.pool.query(`select name from "mod_apps_platform".previews`)).rows).toEqual([{ name: "dash-pr-4" }]);
  // The baseline has it closed: legacy's own comment says the preview is gone.
  await a.resync();
  const gone = await a.take();
  expect(gone.map((x) => [x.args.number, x.args.comment, x.args.body])).toEqual([[4, 4242, "<!-- aidenhq-preview-dash -->\n**Preview** of `444444444444` removed."]]);
  // GitHub refused it: said again on the next pass; once delivered, the note is done.
  const outcome = (o: string) => a.invoke("on_previews", [{ position: `o-${o}`, kind: "call.outcome", body: { ref: gone[0]?.ref ?? "", connection: "github", tool: "pr_note_put", outcome: o } }]);
  expect(await a.take()).toEqual([]);
  await outcome("refused");
  expect((await a.take()).map((x) => x.args.number)).toEqual([4]);
  await outcome("delivered");
  expect((await a.db.owner.pool.query(`select name from "mod_apps_platform".previews`)).rows).toEqual([]);
}, 60_000);

test("a preview is routed only once it passes the identity gate: one serving without sign-in fails, one the platform couldn't check goes again", async () => {
  const a = await previewWorld({ render: true });
  h = a;
  await a.share("dash", "dash.example.com");
  await a.setting("app_previews", true);
  await a.setting("github_repos", ["example-org/dash"]);
  await a.resync();
  // What each check saw: the preview's own generation, reached directly while the gate held no address for it.
  const seen: { app: unknown; url: unknown; network: unknown; address: unknown }[] = [];
  // dash-pr-23: the launcher refuses the first check's job, and the second exits without an answer.
  let faults = 0;
  a.jobs.answer(async (job, input) => {
    const [row] = await a.q("select address from core.app_previews where workspace_id = $1 and name = $2", [a.ws, input.app]);
    seen.push({ app: input.app, url: input.url, network: job.network, address: row?.address });
    if (input.app === "dash-pr-23" && faults++ === 0) throw new Error("the launcher refused the job");
    if (input.app === "dash-pr-23" && faults === 2) return undefined;
    return { probes: (input.probes as unknown[]).map((_p, i) => ({ status: input.app === "dash-pr-22" && i === 0 ? 200 : 401 })), quality: null, pages: [] };
  });
  await a.invoke("on_github", [21, 22, 23].map((x) => a.event("pull_request.opened", x, sha(String(x - 20)))));
  const r = await a.upNow(["dash-pr-21", "dash-pr-22"]);

  // Passed: routed at the address it was checked at.
  const passed = seen.find((x) => x.app === "dash-pr-21");
  expect(passed).toMatchObject({ network: { app: "dash-pr-21" }, address: null });
  expect(r.find((x) => x.name === "dash-pr-21")).toMatchObject({ state: "healthy" });
  expect(String(passed?.url)).toStartWith(`http://${r.find((x) => x.name === "dash-pr-21")?.address}`);

  // Serves without the platform's sign-in: stopped, never routed, failed for this head.
  expect(r.find((x) => x.name === "dash-pr-22")).toMatchObject({ state: "failed", address: null, reason: expect.stringContaining("answers without the platform's sign-in") });
  expect(a.fake.stops).toContainEqual({ name: "dash-pr-22", gen: 1, remove: false });
  expect((await gateTable(a.gate({ app_previews: true }))).apps["dash-pr-22"]?.address).toBeNull();

  // Couldn't be checked: stopped and left `unknown`; the next passes try the same head again until it passes.
  await until("dash-pr-23 unknown", async () => (await a.rows()).find((x) => x.name === "dash-pr-23" && x.state === "unknown"));
  expect(a.fake.stops).toContainEqual({ name: "dash-pr-23", gen: 1, remove: false });
  expect((await a.rows()).find((x) => x.name === "dash-pr-23")).toMatchObject({ address: null, reason: expect.stringContaining("not checked:") });
  await until("dash-pr-23 healthy", async () => (await a.tick(), (await a.rows()).find((x) => x.name === "dash-pr-23" && x.state === "healthy")));
  expect(a.fake.starts.filter((x) => x.name === "dash-pr-23").map((x) => [x.gen, x.spec.image])).toEqual([1, 2, 3].map((g) => [g, digest(sha("3"))]));
  expect(a.fake.stops.filter((x) => x.name === "dash-pr-23").map((x) => x.gen)).toEqual([1, 2]);
  // A failed head is not tried again.
  expect(a.fake.starts.filter((x) => x.name === "dash-pr-22")).toHaveLength(1);
}, 90_000);
