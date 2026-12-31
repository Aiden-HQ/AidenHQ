import { expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, type KeyObject, verify } from "node:crypto";
import { join } from "node:path";
import type { AppPort } from "../../launcher/protocol.ts";
import { appsPart, identityProbes } from "../../src/apps/index.ts";
import { GATE_HEADER, gateSecret } from "../../src/modhost/index.ts";
import type { JobPort } from "../../src/sandbox/index.ts";
import { fixtures, hostWorld } from "../modhost-world.ts";
import { eventsBase, sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { appsImages, appsOfficial, appsPort, gateFor } from "../apps-world.ts";

type JobRun = Parameters<JobPort["run"]>[0];
type JobOutcome = Awaited<ReturnType<JobPort["run"]>>;

// Phase 3b Task 9, the page tools: app_view, web_view and app_check through the real apps-platform module and the
// kernel's `apps.render`, on a fake launcher (its `job` kind recorded, its answers scripted). The kernel picks the network
// and the identity; the identity never comes back; a private address never reaches the launcher.

const RENDER = join(fixtures, "apps-render");
const IMAGE = "example.test/computer@sha256:" + "c".repeat(64);
const ADDRESS = "10.232.0.2:8080";

// What the launcher's request route was asked with the platform's own identity (app_check's agent probe), and what the app answers.
type Asked = { name: string; gen: number; method: string; path: string; headers: Record<string, string> };
const asked: Asked[] = [];
let reply: (r: Asked) => { status: number; body: string; cut?: true } = () => ({ status: 200, body: '{"tools":[]}' });
// A request without a valid identity (the kernel's identity gate: a forged one, or none) meets the app's identity middleware: by
// default it refuses. `door` scripts it (a throw: no answer); `doors` records each, as "<gen> <method> <path> forged|none".
type Door = { gen: number; method: string; path: string; forged: boolean };
const doors: string[] = [];
let door: (r: Door) => number | Promise<number> = () => 401;
// Each world's apps platform key (read from its vault when asked): what tells the platform's identity from a forgery.
const platformKeys: (() => KeyObject | undefined)[] = [];
const signedByPlatform = (token: string) => {
  const [head = "", body = "", sig = ""] = token.split(".");
  return platformKeys.some((k) => {
    const key = k();
    return !!key && verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(sig, "base64url"));
  });
};
// The launcher's request route: a request without a valid platform identity meets the app's identity middleware, anything else
// is answered by `reply` and recorded in `asked`.
const launcherRequest: NonNullable<AppPort["request"]> = async (name, gen, r) => {
  const identity = r.headers["x-aidenhq-identity"];
  if (!identity || !signedByPlatform(identity)) {
    const d = { gen, method: r.method, path: r.path, forged: !!identity };
    doors.push(`${gen} ${d.method} ${d.path} ${d.forged ? "forged" : "none"}`);
    return { status: await door(d), headers: {}, body: "" };
  }
  const a = { name, gen, method: r.method, path: r.path, headers: r.headers };
  asked.push(a);
  return { headers: { "content-type": "application/json" }, ...reply(a) };
};

// The launcher's job kind: each run recorded; `answer` writes the job's result file from what the run was given.
function fakeJobs() {
  const runs: JobRun[] = [];
  // A page check (its input names pages) finds the front page loading; a page view answers a heading.
  let answer: (job: JobRun, input: Record<string, unknown>) => unknown | Promise<unknown> = (_job, input) =>
    Array.isArray(input.pages)
      ? { quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] }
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
  doors.length = 0;
  door = () => 401;
  reply = () => ({ status: 200, body: '{"tools":[]}' });
  const official = appsOfficial();
  const fake = fakeJobs();
  const launcher = appsPort({ request: launcherRequest });
  const images = appsImages(async (_app, sha) => ({ image: `example.test/site@sha256:${"1".repeat(64)}`, sha: sha ?? "a".repeat(40) }));
  const w = await hostWorld({
    http: true,
    livenessMs: 30_000,
    dirs: { official, local: join(RENDER, "local") },
    parts: { apps: appsPart }, apps: { port: launcher.port, door: gateFor(launcher.port, () => w.vault.vault), images, toolsUrl: "http://gate:3131/apps/v1", jobs: fake.jobs, ...(o.image === false ? {} : { renderImage: IMAGE }), lookup: async (host) => (dns[host] ?? []).map((address) => ({ address })) },
  });
  const refused = [...w.host.registry.refused.entries()];
  if (refused.length) throw new Error(`refused: ${JSON.stringify(refused)}`);
  platformKeys.push(() => {
    const pem = w.vault.vault.get("identity/apps.pem");
    return pem ? createPublicKey(createPrivateKey(pem)) : undefined;
  });
  const deployed = await w.core.writes.moduleWrite(w.ws, { module: "apps-platform", agent: "app-maintainer", authority: "external", key: "deploy-site", connection: "apps", tool: "app_deploy", args: { name: "site" } });
  if (deployed.kind !== "ok") throw new Error(`deploy: ${JSON.stringify(deployed)}`);
  // The deploy's own post-deploy check is not what the tests below look at.
  fake.runs.length = 0;
  asked.length = 0;
  launcher.keep();
  // The file's worlds: each test starts from the app as the setup deployed it, with the launcher and renderer as they were.
  const reset = async () => {
    asked.length = 0;
    doors.length = 0;
    door = () => 401;
    reply = () => ({ status: 200, body: '{"tools":[]}' });
    fake.reset();
    launcher.reset();
  };
  // Events since the test began (the world is shared, so earlier tests' are not this one's).
  const events = (kind: string) => w.q("select * from events.log where kind = $1 and position > $2 order by position", [kind, eventsBase(self)]);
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
  const self = { ...w, fake, launcher, read, ok, write, events, reset };
  return self;
}
const world = sharedWorld(() => makeWorld(), (w) => w.reset());
const bareWorld = sharedWorld(() => makeWorld({ image: false }), (w) => w.reset());

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());

test("app_view renders the app through the gate's pass door as a read-only member, and the pass never comes back", async () => {
  const w = await world();
  const http = w.core.http;
  if (!http) throw new Error("no kernel http");
  // What the gate learns when it redeems a pass at the kernel (/v1/gate/app-session).
  const redeem = (token: string) => fetch(`${http.url}/v1/gate/app-session`, { method: "POST", headers: { "content-type": "application/json", [GATE_HEADER]: gateSecret(w.vault.vault) }, body: JSON.stringify({ token }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  let pass = "";
  let held: unknown;
  w.fake.answer(async (_job, input) => {
    pass = String((input.headers as Record<string, string>)["x-aidenhq-app-session"]);
    held = await redeem(pass);
    // A page that echoes what it was sent: the pass in its address, title, snapshot and an error-ish field.
    return { status: 200, url: `${input.url}?k=${pass}`, title: `hello ${pass}`, timed_out: false, snapshot: `- text "${pass}"`, truncated: false, png: "iVBORw0KGgo=" };
  });
  const r = await w.ok("app_view", { name: "site", path: "/board?tab=q1", screenshot: true });
  const [run] = w.fake.runs;
  if (!run) throw new Error("nothing rendered");
  // On a network of its own whose one other member is the gate (Kubernetes: its NetworkPolicy), so it renders hosted too.
  expect(run).toMatchObject({ image: IMAGE, network: { canary: "site" }, command: ["node", "-e", expect.stringContaining("Fetch.failRequest")] });
  const input = JSON.parse(run.input);
  expect(input).toMatchObject({ url: "http://gate:3132/board?tab=q1", origin: "http://gate:3132", width: 1280, screenshot: true });
  expect(pass).toMatch(/^ahqr_[A-Za-z0-9_-]{43}$/);
  // While it renders, the pass names this app, the calling agent and the generation's address: the gate signs a read-only member.
  expect(held).toEqual({ status: 200, body: { app: "site", agent: "scout", origin: "http://gate:3132", until: expect.any(Number), read_only: true, address: ADDRESS } });
  // Once the render is over, it is gone.
  expect((await redeem(pass)).status).toBe(401);
  expect(JSON.stringify(r)).not.toContain(pass);
  expect(r).toMatchObject({ app: "site", status: 200, title: "hello ***", untrusted_page_snapshot: '- text "***"', screenshot_png_base64: "iVBORw0KGgo=" });
}, 60_000);

test("a page's answer is capped, a screenshot rides along only when the answer fits, and a bad path, width or stopped renderer is refused before any render", async () => {
  const w = await world();
  w.fake.answer(() => ({ status: 200, url: "http://x/", title: "t".repeat(5000), timed_out: false, snapshot: "s".repeat(50_000), truncated: false, png: "A".repeat(800 * 1024) }));
  const r = await w.ok("app_view", { name: "site" });
  expect(r).toMatchObject({ truncated: true, screenshot_left_out: expect.any(String) });
  const o = r as { untrusted_page_snapshot: string; title: string };
  expect(o.untrusted_page_snapshot).toHaveLength(20_000);
  expect(o.title).toHaveLength(300);
  expect(JSON.stringify(r)).not.toContain("screenshot_png_base64");
  // A screenshot rides in the text answer only when the whole answer fits what the model keeps of a tool result.
  w.fake.answer(() => ({ status: 200, url: "http://x/", title: "T", timed_out: false, snapshot: "- heading", truncated: false, png: "A".repeat(30_000) }));
  const small = await w.ok("app_view", { name: "site", screenshot: true });
  expect(JSON.stringify(small).length).toBeLessThan(16_000);
  expect(small).toMatchObject({ screenshot_left_out: expect.any(String) });
  expect(JSON.stringify(small)).not.toContain("screenshot_png_base64");
  const before = w.fake.runs.length;
  for (const path of ["/a/../admin", "//evil.example/", "http://evil/", "/a#x", "/%2e%2e/x", "a"]) expect(await w.read("app_view", { name: "site", path }), path).toMatchObject({ kind: "failed" });
  expect(await w.read("app_view", { name: "site", width: 100 })).toMatchObject({ kind: "failed" });
  expect(await w.read("app_view", { name: "nope" })).toMatchObject({ kind: "failed" });
  expect(w.fake.runs).toHaveLength(before);
  // A ':' is a legal path character (an id can embed an ISO timestamp), so the render reaches the launcher with it intact.
  await w.ok("app_view", { name: "site", path: "/incidents/abc-2026-12-26T16:15:06Z" });
  expect(JSON.parse(w.fake.runs.at(-1)?.input ?? "{}")).toMatchObject({ url: "http://gate:3132/incidents/abc-2026-12-26T16:15:06Z" });
}, 60_000);

test("app_check probes every declared agent API prefix", () => {
  const probes = identityProbes({ expose: true, api_paths: ["/api/one", "/api/two"], health_path: "/health" });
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

test("app_check reads the kernel's identity gate and the renderer's pages, and fails an app that serves without sign-in", async () => {
  const w = await world();
  // Its front page loads with a console error; its health reports two checks.
  w.fake.answer(() => ({
    quality: JSON.stringify([{ name: "eta_sourced", ok: false, count: 3, sample: "row 7" }, { name: "fresh", ok: true }]),
    pages: [{ path: "/", status: 200, contentType: "text/html", console: ["boom <script>"], png: "iVBORw0KGgo=" }],
  }));
  const good = await w.ok("app_check", { name: "site" });
  const run = w.fake.runs[0];
  expect(run?.network).toEqual({ canary: "site" });
  const input = JSON.parse(run?.input ?? "{}");
  // The browser renders only: the identity gate is plain HTTP from the kernel to the exact generation, a forged identity and none.
  expect(input).toMatchObject({ app: "site", health_path: "/health", pages: [{ path: "/" }], url: "http://gate:3132/", origin: "http://gate:3132" });
  expect(input).not.toHaveProperty("probes");
  expect(doors).toEqual(["1 GET / forged", "1 GET / none", "1 GET /api/agent forged", "1 GET /api/agent none", "1 HEAD /health forged", "1 HEAD /health none"]);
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
  door = (r) => (r.path === "/" && r.forged ? 200 : 401);
  w.fake.answer(() => ({ quality: null, pages: [{ path: "/", status: 502 }] }));
  const bad = await w.ok("app_check", { name: "site" });
  expect(bad).toMatchObject({ ok: false, summary: expect.stringContaining("answers without the platform's sign-in"), quality: { state: "none" } });
  const identity = (r: unknown) => (r as { checks: { probe: string; ok: boolean; findings: { verdict?: string }[] }[] }).checks.find((c) => c.probe === "identity");
  expect(identity(bad)?.findings[0]?.verdict).toBe("open");
  expect((bad as { checks: { probe: string; ok: boolean }[] }).checks.find((c) => c.probe === "render")?.ok).toBe(false);
  // One request served without sign-in convicts it, whatever the rest did (no answer at all, here).
  let first = true;
  door = () => {
    if (first) return ((first = false), 200);
    throw new Error("timed out");
  };
  expect(identity(await w.ok("app_check", { name: "site" }))?.findings[0]?.verdict).toBe("open");
  door = () => 401;

  // Checks that couldn't be read are unknown, never "the app has none".
  w.fake.answer(() => ({ quality: null, quality_error: "the health path answered 500", pages: [{ path: "/", status: 200 }] }));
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

  // A door that never answers proves nothing: unconfirmed, and hard; a renderer with no answer leaves the checks unknown.
  door = () => {
    throw new Error("timed out");
  };
  w.fake.answer(() => undefined);
  const silent = await w.ok("app_check", { name: "site" });
  expect(silent).toMatchObject({ ok: false, quality: { state: "unknown" } });
  expect(identity(silent)?.findings[0]?.verdict).toBe("unconfirmed");
}, 60_000);

test("app_check renders the declared pages and reads the declared agent paths, strictly", async () => {
  const w = await world();
  await w.q(`update core.apps set decl = decl || '{"checks":{"render":["/","/audit"],"agent":["/api/agent/meta"]}}'::jsonb where workspace_id = $1 and name = 'site'`, [w.ws]);
  // A declared page the renderer began and never finished (no status, no error) did not answer: hard, not passed.
  w.fake.answer(() => ({ quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }, { path: "/audit" }] }));
  reply = () => ({ status: 200, body: "{}" });
  const silent = (await w.ok("app_check", { name: "site" })) as { checks: { probe: string; path: string; ok: boolean; findings: { what: string }[] }[] };
  expect(silent.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}: ${c.findings[0]?.what}`)).toEqual(["render /audit: the page didn't answer before the check ended"]);
  asked.length = 0;
  w.fake.answer(() => ({ quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }, { path: "/audit", status: 404 }] }));
  reply = () => ({ status: 404, body: "" });
  const r = (await w.ok("app_check", { name: "site" })) as { ok: boolean; checks: { probe: string; path: string; ok: boolean; findings: { hard: boolean; what: string }[] }[] };
  expect(JSON.parse(w.fake.runs[0]?.input ?? "{}").pages).toEqual([{ path: "/" }, { path: "/audit" }]);
  expect(asked.map((x) => x.path)).toEqual(["/api/agent/meta"]);
  // A declared page that 404s and a declared schema path that 404s are both hard.
  expect(r.ok).toBe(false);
  expect(r.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}`)).toEqual(["render /audit", "agent /api/agent/meta"]);
  // A declared page the renderer never reached fails too.
  w.fake.answer(() => ({ quality: null, pages: [{ path: "/", status: 200, contentType: "text/html" }] }));
  reply = () => ({ status: 200, body: "{}" });
  const missed = (await w.ok("app_check", { name: "site" })) as typeof r;
  expect(missed.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}`)).toEqual(["render /audit"]);
  // The renderer's own deadline sent a declared page it had not finished (its status came, its facts did not): not passed, and
  // checks it never read are unknown, never "none".
  w.fake.answer(() => ({ quality: null, error: "the check timed out", pages: [{ path: "/", status: 200, contentType: "text/html", read: true }, { path: "/audit", status: 200, contentType: "text/html" }] }));
  const cut = (await w.ok("app_check", { name: "site" })) as typeof r & { quality: unknown };
  expect(cut.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}: ${c.findings.at(-1)?.what}`)).toEqual(["render /audit: not checked: the renderer didn't finish this page"]);
  expect(cut.quality).toEqual({ state: "unknown", why: "the check timed out" });
}, 60_000);

test("an exposed app with no health path or declared pages has its front page checked", async () => {
  const w = await world();
  await w.q(`update core.apps set decl = decl - 'health' where workspace_id = $1 and name = 'site'`, [w.ws]);
  w.fake.answer(() => ({ quality: null, pages: [{ path: "/", status: 502 }] }));
  const r = (await w.ok("app_check", { name: "site" })) as { ok: boolean; checks: { probe: string; path: string; ok: boolean }[] };
  expect(JSON.parse(w.fake.runs[0]?.input ?? "{}").pages).toEqual([{ path: "/" }]);
  expect(r.ok).toBe(false);
  expect(r.checks.filter((c) => !c.ok).map((c) => `${c.probe} ${c.path}`)).toEqual(["render /"]);
}, 60_000);

// The deploy's verdict: health, then the kernel's identity gate on the exact generation before it is routed. A failed verdict brings
// back the generation it replaced. The page checks after routing are advisory: a hard finding raises an incident for the app's agent
// and never takes the generation down (the owner's decision).
const IMG = (c: string) => `example.test/site@sha256:${c.repeat(64)}`;
const page = (p: Record<string, unknown> = {}) => () => ({ quality: null, pages: [{ path: "/", status: 200, contentType: "text/html", ...p }] });
const inDeploys = async (w: Awaited<ReturnType<typeof makeWorld>>, sql: string) => (await w.db.owner.pool.query(`select ${sql} from "mod_apps_platform".deploys where app = 'site' order by gen`)).rows;
const statuses = async (w: Awaited<ReturnType<typeof makeWorld>>) => (await inDeploys(w, "gen, kind, state, image")).map((r) => `${r.gen} ${r.kind} ${r.state} ${String(r.image).slice(-1)}`);
// The kernel incidents the platform raised for the app's agent (lane H's marked tasks), oldest first.
const raised = async (w: Awaited<ReturnType<typeof makeWorld>>) =>
  (await w.q(
    `select t.title, t.status from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
     where t.workspace_id = $1 and m.marker like 'incident:apps-platform|app:site:%' order by t.number`,
    [w.ws],
  )).map((r) => `${String(r.title)}: ${String(r.status)}`);

test("a page check's hard finding leaves the deploy live and raises one incident for the app's agent; a passing check closes it, and the record carries only generated text", async () => {
  const w = await world();
  const before = await raised(w);
  w.fake.answer(page({ status: 502 }));
  expect(await w.write("app_deploy", { name: "site", image: IMG("2") })).toEqual({ ok: true, app: "site", gen: 2, image: IMG("2") });
  expect(await statuses(w)).toEqual(["1 deploy healthy 1", "2 deploy healthy 2"]);
  expect(await w.q("select address, gen from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: ADDRESS, gen: 2 }]);
  expect(String((await inDeploys(w, "gen, detail")).find((r) => r.gen === 2)?.detail)).toContain("render /: the page answered 502");
  expect((await raised(w)).slice(before.length)).toEqual(["App checks found a problem: site: open"]);
  expect(await w.events("app.incident")).toHaveLength(0);
  // A warning (a console error) is no failure; the record says so in words made here, never the page's.
  w.fake.answer(page({ console: ["boom <script>"] }));
  expect(await w.write("app_deploy", { name: "site", image: IMG("3") })).toMatchObject({ ok: true, gen: 3 });
  const detail = String((await inDeploys(w, "gen, detail")).find((r) => r.gen === 3)?.detail);
  expect(detail).toContain("1 warning");
  expect(detail).not.toContain("boom");
  expect((await raised(w)).slice(before.length)).toEqual(["App checks found a problem: site: done"]);
}, 90_000);

test("a candidate that serves without sign-in is probed at its own generation, never routed, and its image is no rollback target; the generation it replaced serves again", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  await w.write("app_deploy", { name: "site", image: IMG("3") });
  // While the gate probes generation 4, the route stays on generation 3.
  const routes: unknown[] = [];
  door = async (r) => {
    routes.push((await w.q("select gen from core.apps where workspace_id = $1 and name = 'site'", [w.ws]))[0]?.gen);
    return r.gen === 4 && r.path === "/" && r.forged ? 200 : 401;
  };
  doors.length = 0;
  w.launcher.starts.length = 0;
  w.launcher.stops.length = 0;
  const open = await w.write("app_deploy", { name: "site", image: IMG("2") });
  expect(open).toMatchObject({ ok: false, gen: 4, restored: true, detail: expect.stringContaining("answers without the platform's sign-in") });
  expect(doors.every((d) => d.startsWith("4 "))).toBe(true);
  expect(new Set(routes)).toEqual(new Set([3]));
  // Nothing new started in its place: the kept generation came back.
  expect(w.launcher.starts.map((x) => x.gen)).toEqual([4]);
  expect(w.launcher.stops).toEqual([]);
  expect(await w.q("select address, gen from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: ADDRESS, gen: 3 }]);
  // Outside an agent's run nobody reads the answer: the app's agent hears of it.
  expect(await w.events("app.incident")).toHaveLength(1);
  // Image 2's earlier healthy record goes with it: the rollback skips to image 1, and the health path never reaches a record.
  expect((await statuses(w)).filter((x) => x.includes("healthy"))).toEqual(["1 deploy healthy 1", "3 deploy healthy 3"]);
  door = () => 401;
  expect(await w.write("app_rollback", { name: "site" })).toEqual({ ok: true, app: "site", gen: 5, image: IMG("1") });
  expect(JSON.stringify(await inDeploys(w, "detail"))).not.toContain("health?");
}, 90_000);

test("a rollback is judged by health and the identity gate, never its pages; an open target leaves the serving generation", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  // The older image's pages are not looked at, nor its agent API: a 502 front page still rolls back.
  w.fake.answer(page({ status: 502 }));
  w.fake.runs.length = 0;
  asked.length = 0;
  expect(await w.write("app_rollback", { name: "site" })).toEqual({ ok: true, app: "site", gen: 3, image: IMG("1") });
  expect(w.fake.runs).toHaveLength(0);
  expect(asked).toEqual([]);
  // The next target (image 2) serves without sign-in: generation 3 serves again, and image 2 is no target any more.
  door = (r) => (r.gen === 4 ? 200 : 401);
  expect(await w.write("app_rollback", { name: "site" })).toMatchObject({ ok: false, restored: true, detail: expect.stringContaining("answers without the platform's sign-in") });
  expect(await w.q("select address, gen from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ address: ADDRESS, gen: 3 }]);
  expect(await w.write("app_rollback", { name: "site" })).toMatchObject({ ok: false, detail: expect.stringContaining("no earlier healthy image") });
}, 90_000);

test("a target that stops answering healthy between its health and its route is not routed, and the serving generation comes back", async () => {
  const w = await world();
  await w.write("app_deploy", { name: "site", image: IMG("2") });
  w.launcher.flaky.add(IMG("1"));
  const failed = await w.write("app_rollback", { name: "site" });
  expect(failed).toMatchObject({ ok: false, restored: true, detail: expect.stringContaining("stopped answering healthy") });
  expect(await statuses(w)).toContain("3 rollback failed 1");
  expect(await w.q("select gen from core.apps where workspace_id = $1 and name = 'site'", [w.ws])).toEqual([{ gen: 2 }]);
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
