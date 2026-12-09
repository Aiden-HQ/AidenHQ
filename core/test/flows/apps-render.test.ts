import { expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppPort, AppStatus } from "../../launcher/protocol.ts";
import type { AppImages } from "../../src/runtime/index.ts";
import type { JobOutcome, JobPort, JobRun } from "../../src/sandbox/index.ts";
import { identityProbes } from "../../modules/apps-platform/src/checks.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { eventsMark, moduleTables, sharedWorld, snapshotTables } from "../shared-flow-world.ts";
import { until } from "../until.ts";

// Phase 3b Task 9, the page tools: app_view, web_view and app_check through the real apps-platform module and the
// kernel's `apps.render`, on a fake launcher (its `job` kind recorded, its answers scripted). The kernel picks the network
// and the identity; the identity never comes back; a private address never reaches the launcher.

const MODULES = join(import.meta.dir, "../../modules");
const RUN = join(fixtures, "apps-run");
const RENDER = join(fixtures, "apps-render");
const IMAGE = "example.test/computer@sha256:" + "c".repeat(64);
const ADDRESS = "10.232.0.2:8080";

// What the launcher's request route was asked (app_check's agent probe), and what the app answers.
type Asked = { name: string; gen: number; method: string; path: string; headers: Record<string, string> };
const asked: Asked[] = [];
let reply: (r: Asked) => { status: number; body: string; cut?: true } = () => ({ status: 200, body: '{"tools":[]}' });
// The launcher cannot stop a container (docker is stuck).
let stopFails = false;
// What the launcher was asked, in order, and the image each generation runs; an image in `flaky` answers healthy to the first read after
// its start (the route's) and not to the next (the check's).
const ops: string[] = [];
const flaky = new Set<string>();
function fakePort() {
  const now = new Map<string, AppStatus>();
  const images = new Map<number, string>();
  const reads = new Map<number, number>();
  const port: AppPort = {
    async request(name, gen, r) {
      const a = { name, gen, method: r.method, path: r.path, headers: r.headers };
      asked.push(a);
      return { headers: { "content-type": "application/json" }, ...reply(a) };
    },
    async start(name, gen, spec) {
      ops.push(`start ${gen}`);
      images.set(gen, spec.image);
      const s: AppStatus = { gen, state: "running", healthy: true, restarts: 0, exitCode: null, oom: false, address: `10.232.0.2:${spec.port}`, startedAt: new Date().toISOString() };
      now.set(name, s);
      return s;
    },
    async stop(_name, gen) {
      ops.push(`stop ${gen}`);
      if (stopFails) throw new Error("docker is stuck");
    },
    async status(name) {
      const s = now.get(name);
      if (!s || !flaky.has(images.get(s.gen) ?? "")) return s ?? null;
      reads.set(s.gen, (reads.get(s.gen) ?? 0) + 1);
      return { ...s, healthy: (reads.get(s.gen) ?? 0) < 2 };
    },
    async logs() {
      return "";
    },
  };
  // Back to what the launcher held when the world was set up.
  const kept = { now: new Map<string, AppStatus>(), images: new Map<number, string>() };
  return {
    port,
    keep: () => {
      for (const [k, v] of now) kept.now.set(k, v);
      for (const [k, v] of images) kept.images.set(k, v);
    },
    reset: () => {
      now.clear();
      images.clear();
      reads.clear();
      for (const [k, v] of kept.now) now.set(k, v);
      for (const [k, v] of kept.images) images.set(k, v);
    },
  };
}

// The launcher's job kind: each run recorded; `answer` writes the job's result file from what the run was given.
function fakeJobs() {
  const runs: JobRun[] = [];
  // A page check's script is given the identity probes it sends: by default the app refuses every one and its front page loads.
  let answer: (job: JobRun, input: Record<string, unknown>) => unknown | Promise<unknown> = (_job, input) =>
    Array.isArray(input.probes)
      ? { probes: input.probes.map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] }
      : { status: 200, url: "http://x/", title: "T", timed_out: false, snapshot: "- heading \"T\"", truncated: false };
  const jobs: JobPort = {
    async run(job): Promise<JobOutcome> {
      runs.push(job);
      const out = await answer(job, JSON.parse(job.input));
      return { exitCode: 0, timedOut: false, output: out === undefined ? null : JSON.stringify(out), log: "" };
    },
  };
  const first = jobs.run;
  const idle = answer;
  return { jobs, runs, answer: (f: typeof answer) => (answer = f), reset: () => ((jobs.run = first), (answer = idle), (runs.length = 0)) };
}

const dns: Record<string, string[]> = { "example.com": ["93.184.215.14"], "v6.example": ["2606:4700::1111"], "dual.example": ["2606:4700::1111", "93.184.215.14"], "rebind.example": ["93.184.215.14", "192.168.20.5"], kernel: ["172.18.0.4"] };

async function makeWorld(o: { image?: boolean } = {}) {
  asked.length = 0;
  ops.length = 0;
  flaky.clear();
  stopFails = false;
  reply = () => ({ status: 200, body: '{"tools":[]}' });
  const official = mkdtempSync(join(tmpdir(), "ahq-apps-render-"));
  cpSync(join(RUN, "official"), official, { recursive: true });
  cpSync(join(MODULES, "apps-platform"), join(official, "apps-platform"), { recursive: true });
  const fake = fakeJobs();
  const launcher = fakePort();
  const images: AppImages = { state: async () => ({ state: "missing" as const }), keep: async () => undefined, commit: async (_app, sha) => sha ?? "a".repeat(40), image: async (_app, sha) => ({ image: `example.test/site@sha256:${"1".repeat(64)}`, sha: sha ?? "a".repeat(40) }) };
  const w = await hostWorld({
    livenessMs: 30_000,
    dirs: { official, local: join(RENDER, "local") },
    apps: { port: launcher.port, images, toolsUrl: "http://gate:3131/apps/v1", jobs: fake.jobs, ...(o.image === false ? {} : { renderImage: IMAGE }), lookup: async (host) => (dns[host] ?? []).map((address) => ({ address })) },
  });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  const deployed = await w.core.writes.moduleWrite(w.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "deploy-site", connection: "apps", tool: "app_deploy", args: { name: "site" } });
  if (deployed.kind !== "ok") throw new Error(`deploy: ${JSON.stringify(deployed)}`);
  // The deploy's own post-deploy check is not what the tests below look at.
  fake.runs.length = 0;
  asked.length = 0;
  launcher.keep();
  // The file's worlds: each test starts from the app as the setup deployed it, with the launcher and renderer as they were.
  const restore = await snapshotTables(w.db.owner.pool, [...(await moduleTables(w.db.owner.pool, "apps-platform")), "core.apps", "core.app_access"]);
  const mark = await eventsMark(w.db.owner.pool);
  const reset = async () => {
    asked.length = 0;
    ops.length = 0;
    flaky.clear();
    stopFails = false;
    reply = () => ({ status: 200, body: '{"tools":[]}' });
    fake.reset();
    launcher.reset();
    await restore();
    await mark.rewind();
  };
  // Events since the test began (the world is shared, so earlier tests' are not this one's).
  const events = (kind: string) => w.q("select * from events.log where kind = $1 and position > $2 order by position", [kind, mark.base]);
  const read = (tool: string, args: Record<string, unknown>, agent = "scout") => w.host.readAs({ module: "viewer", agent }, { connection: "apps", tool, args }, "external");
  const ok = async (tool: string, args: Record<string, unknown>, agent = "scout") => {
    const r = await read(tool, args, agent);
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  let n = 0;
  // The app builder's own write through its grants (the apps-run world's).
  const write = async (tool: string, args: Record<string, unknown>) => {
    const r = await w.core.writes.moduleWrite(w.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: `w${n++}`, connection: "apps", tool, args });
    // A refusal the module documents as changing nothing is a failed write, in the module's words.
    if (r.kind === "failed") return { ok: false, detail: r.error };
    if (r.kind !== "ok") throw new Error(`${tool}: ${JSON.stringify(r)}`);
    return r.result;
  };
  return { ...w, fake, read, ok, write, events, reset };
}
const world = sharedWorld(() => makeWorld(), (w) => w.reset());
const bareWorld = sharedWorld(() => makeWorld({ image: false }), (w) => w.reset());

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());

test("app_view renders the app on its own network as a read-only member, and the identity never comes back", async () => {
  const w = await world();
  let token = "";
  w.fake.answer((_job, input) => {
    token = String((input.headers as Record<string, string>)["x-aidenhq-identity"]);
    // A page that echoes what it was sent: the token in its address, title, snapshot and an error-ish field.
    return { status: 200, url: `${input.url}?k=${token}`, title: `hello ${token}`, timed_out: false, snapshot: `- text "${token}"`, truncated: false, png: "iVBORw0KGgo=" };
  });
  const r = await w.ok("app_view", { name: "site", path: "/board?tab=q1", screenshot: true });
  const [run] = w.fake.runs;
  if (!run) throw new Error("nothing rendered");
  expect(run).toMatchObject({ image: IMAGE, network: { app: "site" }, command: ["node", "-e", expect.stringContaining("Fetch.failRequest")] });
  const input = JSON.parse(run.input);
  expect(input).toMatchObject({ url: `http://${ADDRESS}/board?tab=q1`, origin: `http://${ADDRESS}`, width: 1280, screenshot: true });
  // A five-minute member token for this app and this agent, that may only read, signed with the apps platform's key.
  expect(claims(token)).toMatchObject({ iss: "aidenhq-apps", aud: "site", sub: "agent:scout", kind: "agent", role: "member", methods: ["GET", "HEAD"] });
  const c = claims(token);
  expect(c.exp - c.iat).toBe(300);
  const [head = "", body = "", sig = ""] = token.split(".");
  const key = createPublicKey(createPrivateKey(w.vault.vault.get("identity/apps.pem") ?? ""));
  expect(verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(sig, "base64url"))).toBe(true);
  expect(JSON.stringify(r)).not.toContain(token);
  expect(r).toMatchObject({ app: "site", status: 200, title: "hello ***", untrusted_page_snapshot: '- text "***"', screenshot_png_base64: "iVBORw0KGgo=" });
}, 60_000);

test("a page's answer is capped, and a bad path, width or stopped renderer is refused before any render", async () => {
  const w = await world();
  w.fake.answer(() => ({ status: 200, url: "http://x/", title: "t".repeat(5000), timed_out: false, snapshot: "s".repeat(50_000), truncated: false, png: "A".repeat(800 * 1024) }));
  const r = await w.ok("app_view", { name: "site" });
  expect(r).toMatchObject({ truncated: true, screenshot_left_out: expect.any(String) });
  const o = r as { untrusted_page_snapshot: string; title: string };
  expect(o.untrusted_page_snapshot).toHaveLength(20_000);
  expect(o.title).toHaveLength(300);
  expect(JSON.stringify(r)).not.toContain("screenshot_png_base64");
  const before = w.fake.runs.length;
  for (const path of ["/a/../admin", "//evil.example/", "http://evil/", "/a#x", "/%2e%2e/x", "a"]) expect(await w.read("app_view", { name: "site", path }), path).toMatchObject({ kind: "failed" });
  expect(await w.read("app_view", { name: "site", width: 100 })).toMatchObject({ kind: "failed" });
  expect(await w.read("app_view", { name: "nope" })).toMatchObject({ kind: "failed" });
  expect(w.fake.runs).toHaveLength(before);
}, 60_000);

test("a screenshot rides in the text answer only when the whole answer fits what the model keeps of a tool result", async () => {
  const w = await world();
  w.fake.answer(() => ({ status: 200, url: "http://x/", title: "T", timed_out: false, snapshot: "- heading", truncated: false, png: "A".repeat(30_000) }));
  const r = await w.ok("app_view", { name: "site", screenshot: true });
  expect(JSON.stringify(r).length).toBeLessThan(16_000);
  expect(r).toMatchObject({ screenshot_left_out: expect.any(String) });
  expect(JSON.stringify(r)).not.toContain("screenshot_png_base64");
});

test("app_check probes every declared agent API prefix", () => {
  const probes = identityProbes({ api_paths: ["/api/one", "/api/two"], health_path: "/health" });
  expect(probes.filter((p) => p.method === "GET").map((p) => p.path)).toEqual(["/", "/", "/api/one", "/api/one", "/api/two", "/api/two"]);
});

test("an agent not granted the page tools is refused, and the canary signs in only on an agent's own task", async () => {
  const w = await world();
  for (const tool of ["app_view", "web_view", "app_check", "app_page_canary"]) expect(await w.read(tool, { name: "site", url: "https://example.com/", text: "hi" }, "site-bot"), tool).toMatchObject({ kind: "refused" });
  // A read as the agent's grants, outside any attempt, has no task of its own: no session, no browser.
  expect(await w.read("app_page_canary", { name: "site", action: "send-feedback", text: "hi" })).toMatchObject({ kind: "failed", error: expect.stringContaining("own task") });
  expect(w.fake.runs).toHaveLength(0);
}, 60_000);

test("web_view renders a public page on the boxes network with no identity; a private address never reaches the launcher", async () => {
  const w = await world();
  await w.ok("web_view", { url: "https://example.com/a?b=1" });
  // The renderer's network has no IPv6: a host with only AAAA records is refused before a render starts.
  expect(await w.read("web_view", { url: "http://v6.example/" })).toMatchObject({ kind: "failed", error: expect.stringContaining("only IPv6") });
  await w.ok("web_view", { url: "http://dual.example/", screenshot: true });
  expect(w.fake.runs.map((r) => r.network)).toEqual(["boxes", "boxes"]);
  const input = JSON.parse(w.fake.runs[0]?.input ?? "{}");
  expect(input).toEqual({ width: 1280, screenshot: false, url: "https://example.com/a?b=1", origin: "https://example.com" });
  for (const url of ["http://127.0.0.1/", "http://10.231.10.1:8200/", "http://172.20.0.2:8080/", "https://192.168.20.5:8443/", "http://100.100.1.2/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/", "http://2130706433/", "http://rebind.example/", "http://kernel:3000/", "http://nowhere.example/", "http://[2001:db8::1]/", "http://[64:ff9b::808:808]/"])
    expect(await w.read("web_view", { url }), url).toMatchObject({ kind: "failed", error: expect.stringMatching(/not a public address|doesn't resolve/) });
  for (const url of ["file:///etc/passwd", "ftp://example.com/", "javascript:alert(1)", "https://user:pw@example.com/", "not a url", `https://example.com/${"a".repeat(2000)}`])
    expect(await w.read("web_view", { url }), url).toMatchObject({ kind: "failed", error: expect.stringMatching(/http|too long/) });
  expect(w.fake.runs).toHaveLength(2);
}, 60_000);

test("without the computer image no page renders, and the answer says why", async () => {
  const w = await bareWorld();
  expect(await w.read("web_view", { url: "https://example.com/" })).toMatchObject({ kind: "failed", error: expect.stringContaining("no computer image") });
}, 60_000);

test("app_check passes an app that refuses a forged or missing identity, and fails one that serves without it", async () => {
  const w = await world();
  // The app's door refuses every probe; its front page loads with a console error; its health reports two checks.
  w.fake.answer((_job, input) => ({
    probes: (input.probes as unknown[]).map(() => ({ status: 401 })),
    quality: JSON.stringify([{ name: "eta_sourced", ok: false, count: 3, sample: "row 7" }, { name: "fresh", ok: true }]),
    pages: [{ path: "/", status: 200, contentType: "text/html", console: ["boom <script>"], png: "iVBORw0KGgo=" }],
  }));
  const good = await w.ok("app_check", { name: "site" });
  const run = w.fake.runs[0];
  expect(run?.network).toEqual({ app: "site" });
  const input = JSON.parse(run?.input ?? "{}");
  expect(input.probes).toEqual([
    { method: "GET", path: "/", forged: true },
    { method: "GET", path: "/", forged: false },
    { method: "GET", path: "/api/agent", forged: true },
    { method: "GET", path: "/api/agent", forged: false },
    { method: "HEAD", path: "/health", forged: true },
    { method: "HEAD", path: "/health", forged: false },
  ]);
  expect(input).toMatchObject({ app: "site", health_path: "/health", pages: [{ path: "/" }] });
  expect(input).not.toHaveProperty("budget_ms");
  expect(good).toMatchObject({
    app: "site",
    ok: true,
    summary: expect.stringContaining("1 warning"),
    quality: { state: "ok", checks: [{ name: "eta_sourced", ok: false, count: 3, sample: "row 7" }, { name: "fresh", ok: true, count: null, sample: null }] },
    screenshot_png_base64: "iVBORw0KGgo=",
  });
  expect((good as { checks: { probe: string; ok: boolean }[] }).checks.map((c) => [c.probe, c.ok])).toEqual([["health", true], ["identity", true], ["render", true], ["agent", true]]);
  // The agent probe: the guessed schema path, GET, as the platform's own deploy-check identity bound to that one path.
  expect(asked.map((x) => `${x.name} g${x.gen} ${x.method} ${x.path}`)).toEqual(["site g1 GET /api/agent/schema"]);
  expect(claims(asked[0]?.headers["x-aidenhq-identity"] ?? "")).toMatchObject({ aud: "site", sub: "agent:deploy-check", role: "admin", methods: ["GET"], path: "/api/agent/schema" });
  // A page text sample is sanitized data.
  expect(JSON.stringify(good)).toContain('"untrusted_page_text":"boom script"');

  // The forged token is served: the app answers without the platform's sign-in.
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map((_p, i) => ({ status: i === 0 ? 200 : 401 })), quality: null, pages: [{ path: "/", status: 502 }] }));
  const bad = await w.ok("app_check", { name: "site" });
  expect(bad).toMatchObject({ ok: false, summary: expect.stringContaining("answers without the platform's sign-in"), quality: { state: "none" } });
  expect((bad as { checks: { probe: string; ok: boolean; findings: { verdict?: string }[] }[] }).checks.find((c) => c.probe === "identity")?.findings[0]?.verdict).toBe("open");
  expect((bad as { checks: { probe: string; ok: boolean }[] }).checks.find((c) => c.probe === "render")?.ok).toBe(false);

  // Checks that couldn't be read are unknown, never "the app has none".
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, quality_error: "the health path answered 500", pages: [{ path: "/", status: 200 }] }));
  expect(await w.ok("app_check", { name: "site" })).toMatchObject({ quality: { state: "unknown", why: "the health path answered 500" } });

  // The guessed schema path missing only warns; a 200 that isn't JSON, or a 5xx, fails; no answer warns for a guess.
  const agentCheck = async () => (await w.ok("app_check", { name: "site" }) as { checks: { probe: string; ok: boolean; findings: { hard: boolean; what: string }[] }[] }).checks.find((c) => c.probe === "agent");
  reply = () => ({ status: 404, body: "no" });
  expect(await agentCheck()).toMatchObject({ ok: true, findings: [{ hard: false, what: expect.stringContaining("no schema at the guessed path (404)") }] });
  reply = () => ({ status: 200, body: "<html>" });
  expect(await agentCheck()).toMatchObject({ ok: false, findings: [{ hard: true, what: "answered 200 but not with JSON" }] });
  // A schema too long to read whole is unverified, not invalid.
  reply = () => ({ status: 200, body: '{"tools":[', cut: true });
  expect(await agentCheck()).toMatchObject({ ok: true, findings: [{ hard: false, what: expect.stringContaining("too long or broke off") }] });
  reply = () => ({ status: 200, body: "", cut: true });
  expect(await agentCheck()).toMatchObject({ ok: true, findings: [{ hard: false }] });
  reply = () => ({ status: 200, body: "<html>", cut: true });
  expect(await agentCheck()).toMatchObject({ ok: false, findings: [{ hard: true, what: "answered 200 but not with JSON" }] });
  reply = () => ({ status: 503, body: "" });
  expect(await agentCheck()).toMatchObject({ ok: false, findings: [{ hard: true, what: "answered 503" }] });
  reply = () => {
    throw new Error("connection refused");
  };
  expect(await agentCheck()).toMatchObject({ ok: true, findings: [{ hard: false, what: "no answer" }] });

  // A probe that never answered proves nothing: unconfirmed, and hard.
  w.fake.answer(() => undefined);
  expect(await w.ok("app_check", { name: "site" })).toMatchObject({ ok: false, quality: { state: "unknown" } });
}, 60_000);

test("app_check renders the declared pages and reads the declared agent paths, strictly", async () => {
  const w = await world();
  await w.q(`update core.apps set decl = decl || '{"checks":{"render":["/","/audit"],"agent":["/api/agent/meta"]}}'::jsonb where workspace_id = $1 and name = 'site'`, [w.ws]);
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }, { path: "/audit", status: 404 }] }));
  // A declared page the renderer began and never finished (no status, no error) did not answer: hard, not passed.
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }, { path: "/audit" }] }));
  reply = () => ({ status: 200, body: "{}" });
  const silent = (await w.ok("app_check", { name: "site" })) as { checks: { probe: string; path: string; ok: boolean; findings: { what: string }[] }[] };
  expect(silent.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}: ${c.findings[0]?.what}`)).toEqual(["render /audit: the page didn't answer before the check ended"]);
  asked.length = 0;
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }, { path: "/audit", status: 404 }] }));
  reply = () => ({ status: 404, body: "" });
  const r = (await w.ok("app_check", { name: "site" })) as { ok: boolean; checks: { probe: string; path: string; ok: boolean; findings: { hard: boolean; what: string }[] }[] };
  expect(JSON.parse(w.fake.runs[0]?.input ?? "{}").pages).toEqual([{ path: "/" }, { path: "/audit" }]);
  expect(asked.map((x) => x.path)).toEqual(["/api/agent/meta"]);
  // A declared page that 404s and a declared schema path that 404s are both hard.
  expect(r.ok).toBe(false);
  expect(r.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}`)).toEqual(["render /audit", "agent /api/agent/meta"]);
  // A declared page the renderer never reached fails too.
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] }));
  reply = () => ({ status: 200, body: "{}" });
  const missed = (await w.ok("app_check", { name: "site" })) as typeof r;
  expect(missed.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}`)).toEqual(["render /audit"]);
}, 60_000);

// The post-deploy checks (legacy apps-mcp's verify): a deploy is judged by app_check's identity gate, front page and agent API after
// health, and a hard finding fails it into the rollback. A rollback target is judged by health and its identity gate alone.
const IMG = (c: string) => `example.test/site@sha256:${c.repeat(64)}`;
const refusing = (input: Record<string, unknown>, page: Record<string, unknown> = { path: "/", status: 200, contentType: "text/html" }) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 401 })), quality: null, pages: [page] });
const inDeploys = async (w: Awaited<ReturnType<typeof makeWorld>>, sql: string) => (await w.db.owner.pool.query(`select ${sql} from "mod_apps-platform".deploys where app = 'site' order by gen`)).rows;
const statuses = async (w: Awaited<ReturnType<typeof makeWorld>>) => (await inDeploys(w, "gen, kind, state, image")).map((r) => `${r.gen} ${r.kind} ${r.state} ${String(r.image).slice(-1)}`);

test("a deploy whose page check finds a hard problem fails and rolls back; a warning passes, and the record carries only generated text", async () => {
  const w = await world();
  // Gen 2 serves an error page: hard. The rollback to gen 1's image is judged by its identity gate alone and passes.
  let checks = 0;
  w.fake.answer((_job, input) => (checks++ === 0 ? refusing(input, { path: "/", status: 502 }) : refusing(input)));
  const bad = await w.write("app_deploy", { name: "site", image: IMG("2") });
  expect(bad).toMatchObject({ ok: false, gen: 2, detail: expect.stringContaining("render /: the page answered 502"), rolled_back: { gen: 3, to: 1, healthy: true } });
  expect(await statuses(w)).toEqual(["1 deploy healthy 1", "2 deploy failed 2", "3 rollback healthy 1"]);
  // A deploy's check is told the budget the call can spare (so its script answers before the launcher stops it), a rollback's too.
  const budgets = w.fake.runs.map((r) => JSON.parse(r.input).budget_ms);
  expect(budgets).toHaveLength(2);
  for (const b of budgets) {
    expect(b).toBeGreaterThan(15_000);
    expect(b).toBeLessThanOrEqual(75_000);
  }
  expect(await w.events("app.incident")).toHaveLength(0);
  // Only the setup deploy announced itself: the failed one and its rollback did not (events here are counted from the test's start).
  expect(await w.events("app.deployed")).toHaveLength(0);
  // A warning (a console error) is not a failure; the record says so in words made here, never the page's.
  w.fake.answer((_job, input) => refusing(input, { path: "/", status: 200, contentType: "text/html", console: ["boom <script>"] }));
  expect(await w.write("app_deploy", { name: "site", image: IMG("3") })).toMatchObject({ ok: true, gen: 4 });
  const detail = String((await inDeploys(w, "gen, detail")).find((r) => r.gen === 4)?.detail);
  expect(detail).toContain("1 warning");
  expect(detail).not.toContain("boom");
  // An app that serves without the platform's sign-in fails its deploy, and the rollback target is probed too.
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map((_p, i) => ({ status: i === 0 ? 200 : 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] }));
  const open = await w.write("app_deploy", { name: "site", image: IMG("4") });
  expect(open).toMatchObject({ ok: false, gen: 5, detail: expect.stringContaining("answers without the platform's sign-in"), rolled_back: { healthy: false } });
  // The target answered without sign-in too: stopped, never a target again, an incident.
  expect(await w.events("app.incident")).toHaveLength(1);
  expect(await w.q("select address from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: null }]);
  expect((await statuses(w)).filter((x) => x.includes("healthy"))).toEqual(["1 deploy healthy 1", "3 rollback healthy 1"]);
}, 90_000);

test("a rollback is judged by its identity gate only: a broken page does not fail it, an open target is stopped, one that couldn't be probed is routed", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  // The older image's pages are not judged: a 502 front page still rolls back.
  w.fake.answer((_job, input) => refusing(input, { path: "/", status: 502 }));
  expect(await w.write("app_rollback", { name: "site" })).toEqual({ ok: true, app: "site", gen: 3, image: IMG("1") });
  // The next target (image 2) is probed: a probe that never answers could not run, so it is routed and recorded "not checked".
  w.fake.answer(() => undefined);
  expect(await w.write("app_rollback", { name: "site" })).toEqual({ ok: true, app: "site", gen: 4, image: IMG("2") });
  expect(await w.q("select address from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: ADDRESS }]);
  expect(await inDeploys(w, "gen, state, detail")).toContainEqual({ gen: 4, state: "healthy", detail: expect.stringContaining("not checked") });
  expect(await w.events("app.incident")).toHaveLength(0);
  // One that answers without sign-in is stopped, and its image is no rollback target any more.
  w.fake.answer((_job, input) => ({ probes: (input.probes as unknown[]).map(() => ({ status: 200 })), quality: null, pages: [] }));
  const stopped = await w.write("app_rollback", { name: "site" });
  expect(stopped).toMatchObject({ ok: false, detail: expect.stringContaining("stopped") });
  expect(await w.q("select address from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: null }]);
  expect(await w.events("app.incident")).toHaveLength(1);
  expect(await w.write("app_rollback", { name: "site" })).toMatchObject({ ok: false, detail: expect.stringContaining("no earlier healthy image") });
}, 90_000);

test("a candidate that answers without sign-in is checked at its own address and never routed", async () => {
  const w = await world();
  // What the gate routes to while each check runs: the candidate is reached directly, so the route must still be the old generation's.
  const seen: { gen: unknown; address: unknown; url: unknown; network: unknown }[] = [];
  let checks = 0;
  w.fake.answer(async (job, input) => {
    const [row] = await w.q("select gen, address from core.apps where workspace_id = $1 and name = 'site'", [w.ws]);
    seen.push({ gen: row?.gen, address: row?.address, url: input.url, network: job.network });
    const first = checks++ === 0;
    return { probes: (input.probes as unknown[]).map((_p, i) => ({ status: first && i === 0 ? 200 : 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] };
  });
  const open = await w.write("app_deploy", { name: "site", image: IMG("2") });
  expect(open).toMatchObject({ ok: false, gen: 2, detail: expect.stringContaining("answers without the platform's sign-in") });
  // Gen 2 was checked while the gate still held no route to it (gen 1, replaced at the cutover, left none), at the launcher's address for it.
  expect(seen[0]).toMatchObject({ gen: 1, address: null, url: expect.stringContaining("10.232.0.2:8080"), network: { app: "site" } });
  // The route was only ever given to the rollback, which was checked first too.
  expect(ops).toContain("stop 2");
  expect(await statuses(w)).toEqual(["1 deploy healthy 1", "2 deploy failed 2", "3 rollback healthy 1"]);
}, 90_000);

test("a restart runs no page check, and an install with no renderer deploys with a note that nothing was checked", async () => {
  const w = await world();
  w.fake.runs.length = 0;
  expect(await w.write("app_restart", { name: "site" })).toMatchObject({ ok: true });
  expect(w.fake.runs).toHaveLength(0);
  const bare = await bareWorld();
  const rows = await inDeploys(bare, "state, detail");
  expect(rows).toEqual([{ state: "healthy", detail: expect.stringContaining("renders no pages") }]);
}, 90_000);

test("page renders queue for a slot with no refusal, in order, as long as their call lives", async () => {
  const w = await world();
  const gates: (() => void)[] = [];
  w.fake.jobs.run = async (job) => {
    w.fake.runs.push(job);
    await new Promise<void>((go) => gates.push(go));
    return { exitCode: 0, timedOut: false, output: JSON.stringify({ status: 200, url: "http://x/", title: "T", timed_out: false, snapshot: "-", truncated: false }), log: "" };
  };
  const views = [1, 2, 3, 4].map(() => w.ok("app_view", { name: "site" }));
  await until("two browsers to start", async () => w.fake.runs.length >= 2 || undefined);
  // Two browsers at once; the other two wait their turn, however long it takes.
  await Bun.sleep(200);
  expect(w.fake.runs).toHaveLength(2);
  gates.shift()?.();
  await until("the third to start", async () => w.fake.runs.length >= 3 || undefined);
  await Bun.sleep(200);
  expect(w.fake.runs).toHaveLength(3);
  gates.shift()?.();
  await until("the fourth to start", async () => w.fake.runs.length >= 4 || undefined);
  while (gates.length) gates.shift()?.();
  expect((await Promise.all(views)).every((v) => (v as { status: number }).status === 200)).toBe(true);
}, 60_000);

test("a probe that stops short still convicts an app it saw serving without sign-in; a rollback runs only the identity gate; a stuck stop still withdraws the route", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  // Rollback verification asks no agent API: only the sign-in gate.
  w.fake.answer((_job, input) => refusing(input));
  asked.length = 0;
  expect(await w.write("app_rollback", { name: "site" })).toMatchObject({ ok: true });
  expect(asked).toEqual([]);
  // The renderer answered the first request (served without sign-in), then ran out of time: open, not unconfirmed.
  w.fake.answer(() => ({ probes: [{ status: 200 }], quality: null, pages: [] }));
  stopFails = true;
  expect(await w.write("app_rollback", { name: "site" })).toMatchObject({ ok: false, detail: expect.stringContaining("stopped") });
  // The container would not stop, and the generation is still not routed.
  expect(await w.q("select address from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: null }]);
  expect(JSON.stringify(await w.events("app.incident"))).toContain("stopping generation");
}, 90_000);

test("an image found open on a deploy is condemned with its older records: the recovery runs another one, and the health path never reaches a record", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  await w.write("app_deploy", { name: "site", image: IMG("3") });
  let checks = 0;
  w.fake.answer((_job, input) => {
    const first = checks++ === 0;
    return { probes: (input.probes as unknown[]).map((_p, i) => ({ status: first && i === 0 ? 200 : 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] };
  });
  const again = await w.write("app_deploy", { name: "site", image: IMG("2") });
  // Image 2 had a healthy record below; it is gone too, so the recovery runs image 3.
  expect(again).toMatchObject({ ok: false, rolled_back: { to: 3, healthy: true } });
  expect((await statuses(w)).filter((x) => x.includes("healthy")).map((x) => x.at(-1))).toEqual(["1", "3", "3"]);
  const record = JSON.stringify(await inDeploys(w, "detail"));
  expect(record).not.toContain("health?");
}, 90_000);

test("a rollback target that stops answering healthy between its check and its route is not healthy, and a deploy found open stops before the rollback starts", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  // The target's health read by the route (after its check) fails: the rollback does not count as healthy.
  flaky.add(IMG("1"));
  const failed = await w.write("app_rollback", { name: "site" });
  expect(failed).toMatchObject({ ok: false, detail: expect.stringContaining("stopped answering healthy") });
  expect(await statuses(w)).toContain("3 rollback failed 1");
  // A deploy that answers without sign-in is stopped (and unrouted) before the older image is started in its place.
  flaky.clear();
  let checked = 0;
  w.fake.answer((_job, input) => {
    const first = checked++ === 0;
    return { probes: (input.probes as unknown[]).map((_p, i) => ({ status: first && i === 0 ? 200 : 401 })), quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] };
  });
  ops.length = 0;
  const open = await w.write("app_deploy", { name: "site", image: IMG("4") });
  expect(open).toMatchObject({ ok: false, rolled_back: { healthy: true } });
  expect(ops).toEqual(["start 5", "stop 5", "start 6"]);
}, 90_000);
