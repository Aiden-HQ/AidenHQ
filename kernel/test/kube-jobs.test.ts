// Hosted jobs (kernel/src/kube): an attempt is a Kubernetes Job followed by follow.ts, its files carried by files.ts. Against an
// in-memory Kubernetes API: a restart reattaches only by the Job's UID (another Job under the name ends the row lost, and its
// events never reach the kernel's file), a run whose files weren't committed never succeeds and leaves the workspace as it
// was, a commit swaps the files in, a stop deletes only its own Job, and a returned archive can't escape its folder or its cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { runFollow, EV } from "../src/kube/follow.ts";
import { createFiles, writeRegistry } from "../src/kube/files.ts";
import { mintToken } from "../src/gateway/token.ts";
import { createJobs, spawnDetached } from "../src/jobs.ts";
import { kubeComputers } from "../src/kube/computers.ts";

const SECRET = "s".repeat(32);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = () => mkdtempSync(join(tmpdir(), "kube-jobs-"));

/** The API as follow.ts uses it: Jobs by name, one pod per Job, its log lines, and every delete asked for. */
function fakeKube({ job, exitCode = 0, lines = [] as string[] }: { job?: { name: string; uid: string; nonce?: string }; exitCode?: number; lines?: string[] }) {
  const jobs = new Map<string, { uid: string; nonce?: string }>();
  if (job) jobs.set(job.name, { uid: job.uid, ...(job.nonce ? { nonce: job.nonce } : {}) });
  const removed: { path: string; uid?: string }[] = [];
  let running = true;
  const name = (p: string) => p.split("/").at(-1)!.split("?")[0]!;
  const kube = {
    async request(method: string, path: string, body?: any) {
      if (method === "POST" && path.endsWith("/jobs")) {
        if (jobs.has(body.metadata.name)) return { status: 409, json: {} };
        const uid = `uid-${body.metadata.name}`;
        jobs.set(body.metadata.name, { uid, nonce: body.metadata.annotations["aidenhq.ai/run"] });
        return { status: 201, json: { ...body, metadata: { ...body.metadata, uid } } };
      }
      if (method === "GET" && /\/jobs\/jobs\/[^/]+$/.test(path)) {
        const j = jobs.get(name(path));
        return j ? { status: 200, json: { metadata: { name: name(path), uid: j.uid, annotations: { "aidenhq.ai/run": j.nonce } }, status: {} } } : { status: 404, json: {} };
      }
      const term = running ? {} : { terminated: { exitCode } };
      if (method === "GET" && path.includes("/pods?")) return { status: 200, json: { items: [{ metadata: { name: "pod-1" }, status: { phase: "Running", containerStatuses: [{ name: "main", state: term }] } }] } };
      if (method === "GET" && path.endsWith("/pods/pod-1")) return { status: 200, json: { status: { containerStatuses: [{ name: "main", state: term }] } } };
      throw new Error(`unexpected ${method} ${path}`);
    },
    async stream() { running = false; return Readable.from(lines.map((l, i) => `2026-12-01T00:00:0${i}.000000000Z ${l}\n`)); },
    async apply(): Promise<never> { throw new Error("no"); },
    async remove(path: string, o: { uid?: string } = {}) { removed.push({ path, ...(o.uid ? { uid: o.uid } : {}) }); const j = jobs.get(name(path)); if (j && (!o.uid || o.uid === j.uid)) jobs.delete(name(path)); },
  };
  return { kube: kube as never, jobs, removed };
}

function spec(dir: string, extra: Record<string, unknown> = {}) {
  const file = join(dir, "run.log.kube.json");
  writeFileSync(file, JSON.stringify({ name: "aj-job-1-1", namespace: "jobs", nonce: "n1", manifest: { apiVersion: "batch/v1", kind: "Job", metadata: { name: "aj-job-1-1", annotations: { "aidenhq.ai/run": "n1" } } }, log: join(dir, "run.log"), events: join(dir, "events.jsonl"), committed: join(dir, "run.committed"), ...extra }));
  return file;
}

test("reattach adopts only its own UID", async () => {
  const dir = tmp();
  writeFileSync(join(dir, "events.jsonl"), '{"t":"progress","text":"one"}\n{"t":"progress","text":"two"}\n');
  const { kube } = fakeKube({ job: { name: "aj-job-1-1", uid: "impostor" }, lines: [`${EV}3 {"t":"final","text":"not mine"}`] });
  const out: string[] = [];
  const code = await runFollow(spec(dir, { uid: "mine" }), kube, { out: (s) => void out.push(s), sleep: async () => {} });
  assert.equal(code, 137);
  assert.ok(existsSync(join(dir, "run.log.gone")));
  assert.equal(readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).length, 2, "no event of the impostor's");

  // The kernel's side: a running row whose follower died with its kernel is followed again; a gone attempt ends lost.
  const db = new DatabaseSync(":memory:");
  const logs = join(dir, "state/logs");
  mkdirSync(logs, { recursive: true });
  const cfg = { workDir: join(dir, "work"), stateDir: join(dir, "state"), logsDir: logs, secretsDir: dir, enginesFile: join(dir, "engines.json"), gatewayUrl: "", boxGatewayUrl: "", boxDir: join(dir, "boxes"), timeout_minutes: 2 };
  const log = join(logs, "PEN-1.log");
  const gone = `require("fs").writeFileSync(${JSON.stringify(`${log}.gone`)}, "x"); process.exit(137)`;
  const jobs = createJobs({ db, cfg, log: () => {}, boxWrap: "", mayDispatch: () => true, cp: { task: async () => undefined }, kube: { jobArgv: () => [], reattach: (l) => spawnDetached([process.execPath, "-e", gone], l) } });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, box, state, authority) VALUES ('j1', 'm', 'a', 't', 'e', 999999, ?, ?, ?, '[]', 0, 0, ?, 'running', '{}')").run(log, join(dir, "jobdir"), Date.now(), JSON.stringify({ container: "aj-j1", envFile: "", outDir: "", kube: true }));
  jobs.adopt();
  for (let n = 0; n < 100 && (db.prepare("SELECT state FROM jobs WHERE id = 'j1'").get() as { state: string }).state === "running"; n++) await wait(100);
  assert.equal((db.prepare("SELECT state FROM jobs WHERE id = 'j1'").get() as { state: string }).state, "lost");
  jobs.detach();
});

/** A real files API on loopback: one attempt whose workspace comes back. */
async function filesApi(max?: number) {
  const dir = tmp();
  const ws = join(dir, "work/tasks/PEN-1");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "sentinel"), "before");
  const runs = join(dir, "runs");
  writeRegistry(runs, "aj-job-1-1", { roots: [{ name: "workspace", dir: ws, at: "/workspace", out: true }], committed: join(dir, "run.committed") });
  const files = createFiles({ secret: () => SECRET, runsDir: runs, tasksDir: join(dir, "work/tasks"), whoami: (async () => { throw new Error("no"); }) as never, ...(max ? { max } : {}) });
  const server = http.createServer((req, res) => void files.handle(req, res).then((hit) => hit || res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/jobtools/files`;
  const auth = { authorization: `Bearer ${mintToken(SECRET, { kind: "files", component: "aj-job-1-1" })}` };
  const send = (path: string, body?: Buffer) => fetch(`${url}${path}`, { method: "POST", headers: auth, ...(body ? { body } : {}) });
  const tgz = (from: string) => execFileSync("tar", ["-czf", "-", "-C", from, "."]);
  return { dir, ws, url, auth, send, tgz, close: () => server.close() };
}

test("a run whose files were not committed does not succeed", async () => {
  const f = await filesApi();
  try {
    const index = await (await fetch(f.url, { headers: f.auth })).json();
    assert.deepEqual(index.roots, [{ name: "workspace", at: "/workspace", out: true }]);
    const pod = join(f.dir, "pod");
    mkdirSync(pod);
    writeFileSync(join(pod, "sentinel"), "after");
    assert.equal((await f.send("/workspace", f.tgz(pod))).status, 200, "staged");
    const { kube } = fakeKube({ lines: ["engine says hi", `${EV}1 {"t":"final","text":"done"}`] });
    const s = spec(f.dir, { committed: join(f.dir, "run.committed") });
    const code = await runFollow(s, kube, { out: () => {}, sleep: async () => {}, commitWaitMs: 0 });
    assert.equal(code, 1, "no commit: never a success");
    assert.equal(readFileSync(join(f.ws, "sentinel"), "utf8"), "before", "the workspace is as it was");
    assert.equal(readFileSync(join(f.dir, "events.jsonl"), "utf8"), '{"t":"final","text":"done"}\n');

    // The commit swaps it in, and a follower that finds the marker reports the container's code.
    assert.equal((await f.send("/commit")).status, 200);
    assert.equal(readFileSync(join(f.ws, "sentinel"), "utf8"), "after");
    const again = fakeKube({ job: { name: "aj-job-1-1", uid: "uid-aj-job-1-1" }, exitCode: 0, lines: [`${EV}1 {"t":"final","text":"done"}`] });
    assert.equal(await runFollow(s, again.kube, { out: () => {}, sleep: async () => {}, commitWaitMs: 0 }), 0);
    assert.equal(readFileSync(join(f.dir, "events.jsonl"), "utf8"), '{"t":"final","text":"done"}\n', "an event is written once");
  } finally { f.close(); }
});

test("a stop deletes only its own attempt's Job, by its UID", async () => {
  const dir = tmp();
  const { kube, removed } = fakeKube({ job: { name: "aj-job-1-1", uid: "mine" }, lines: [] });
  const stop = new AbortController();
  stop.abort();
  assert.equal(await runFollow(spec(dir, { uid: "mine" }), kube, { out: () => {}, sleep: async () => {}, signal: stop.signal }), 143);
  await wait(10);
  assert.deepEqual(removed, [{ path: "/apis/batch/v1/namespaces/jobs/jobs/aj-job-1-1", uid: "mine" }]);
});

test("a stop whose Job deletion stalls says so before the follower exits", async () => {
  // A Job whose pod never starts: the follower polls, and the stop lands in that poll. Its delete stalls, so the budget times out.
  const kube = {
    async request(method: string, path: string) {
      if (method === "GET" && path.endsWith("/jobs/aj-job-1-1")) return { status: 200, json: { metadata: { name: "aj-job-1-1", uid: "mine" } } };
      if (method === "GET" && path.includes("/pods?")) return { status: 200, json: { items: [{ metadata: { name: "pod-1" }, status: { phase: "Pending" } }] } };
      return { status: 200, json: {} };
    },
    async remove() { return new Promise<void>(() => {}); },
  } as never;
  const stop = new AbortController();
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); if (ms === 2000) stop.abort(); };
  const said: string[] = [];
  const code = await runFollow(spec(tmp(), { uid: "mine" }), kube, { out: (s: string) => void said.push(s), sleep, signal: stop.signal });
  assert.equal(code, 143);
  assert.deepEqual(sleeps, [2000, 5_000], "the budget starts at the stop and times out once");
  assert.match(said.join(""), /aborted Job aj-job-1-1 not confirmed removed: it may still be running/);

  // A read that never ends at the stop still leaves at the budget: the loop never reaches its own abort check.
  const stalledKube = {
    async request(method: string, path: string) { if (method === "GET" && path.endsWith("/jobs/aj-job-1-1")) return { status: 200, json: { metadata: { name: "aj-job-1-1", uid: "mine" } } }; if (method === "GET" && path.includes("/pods?")) return new Promise(() => {}); return { status: 200, json: {} }; },
    async remove() { return new Promise<void>(() => {}); },
  } as never;
  const stalled = new AbortController();
  const said2: string[] = [];
  globalThis.setTimeout(() => stalled.abort(), 5);
  assert.equal(await runFollow(spec(tmp(), { uid: "mine" }), stalledKube, { out: (s: string) => void said2.push(s), sleep: async () => {}, signal: stalled.signal }), 143);
  assert.match(said2.join(""), /not confirmed removed/);
});

test("a stop during a reattach retry still deletes its Job and leaves as a stop", async () => {
  // A kernel restart reattaches with a UID; the API answers 503 to the Job GET, so `ask` retries. SIGTERM lands in that retry:
  // the follower leaves as 143 only after the Job's deletion, never as a rejection cut off before the DELETE was made.
  const dir = tmp();
  const removed: { path: string; uid?: string }[] = [];
  const kube = {
    async request(method: string) {
      if (method === "GET") return { status: 503, json: {} };
      return { status: 200, json: {} };
    },
    async remove(path: string, o: { uid?: string } = {}) { removed.push({ path, ...(o.uid ? { uid: o.uid } : {}) }); },
  } as never;
  const stop = new AbortController();
  const said: string[] = [];
  const sleep = async (ms: number) => { if (ms === 5_000) return new Promise<void>((r) => setTimeout(r, 5)); if (!stop.signal.aborted) stop.abort(); };
  assert.equal(await runFollow(spec(dir, { uid: "mine" }), kube, { out: (s: string) => void said.push(s), sleep, signal: stop.signal }), 143);
  assert.deepEqual(removed, [{ path: "/apis/batch/v1/namespaces/jobs/jobs/aj-job-1-1", uid: "mine" }]);
  assert.doesNotMatch(said.join(""), /not confirmed removed/);
});

test("a stop while waiting for the files marker leaves as a stop (143), not the run's code", async () => {
  // The container ended, its commit marker never appears, and SIGTERM lands during the wait: the follower must stop, not report
  // the run's own exit (or "files were not returned") while its Job deletion is cut off.
  const dir = tmp();
  const kube = {
    async request(method: string, path: string) {
      if (method === "GET" && path.endsWith("/jobs/aj-job-1-1")) return { status: 200, json: { metadata: { name: "aj-job-1-1", uid: "mine" } } };
      if (method === "GET" && path.includes("/pods?")) return { status: 200, json: { items: [{ metadata: { name: "pod-1" }, status: { phase: "Running", containerStatuses: [{ name: "main", state: { terminated: { exitCode: 0 } } }] } }] } };
      if (method === "GET" && path.endsWith("/pods/pod-1")) return { status: 200, json: { status: { containerStatuses: [{ name: "main", state: { terminated: { exitCode: 0 } } }] } } };
      return { status: 200, json: {} };
    },
    async stream() { return Readable.from(["2026-12-01T00:00:00.000000000Z done\n"]); },
    async remove() { return new Promise<void>(() => {}); },
  } as never;
  const stop = new AbortController();
  let markerWaits = 0;
  // The stop lands in the marker wait; its 5 s budget then times out at once.
  const sleep = async (ms: number) => { if (ms === 500 && ++markerWaits === 1) stop.abort(); };
  const said: string[] = [];
  const code = await runFollow(spec(dir, { uid: "mine", committed: join(dir, "never.committed") }), kube, { out: (s: string) => void said.push(s), sleep, signal: stop.signal, commitWaitMs: 60_000 });
  assert.equal(code, 143);
  assert.equal(markerWaits, 1, "the wait loop stopped at once, not spun through its deadline");
  assert.match(said.join(""), /aborted Job aj-job-1-1 not confirmed removed/);
  assert.doesNotMatch(said.join(""), /files were not returned/);
});

test("files-out refuses a link escape and an over-cap archive", async () => {
  const f = await filesApi(16384);
  try {
    const outside = join(f.dir, "outside");
    mkdirSync(outside);
    for (const target of [outside, "../../outside"]) {
      const pod = mkdtempSync(join(f.dir, "pod-"));
      symlinkSync(target, join(pod, "x"));
      const r = await f.send("/workspace", f.tgz(pod));
      assert.equal(r.status, 400, `a link to ${target}`);
      assert.equal((await f.send("/commit")).status, 409, "nothing staged");
    }
    // A link that reads as inside but climbs out through another link (a/b/s points at the root; its `..` climbs from there).
    const through = mkdtempSync(join(f.dir, "pod-"));
    mkdirSync(join(through, "a", "b"), { recursive: true });
    symlinkSync("../..", join(through, "a", "b", "s"));
    symlinkSync("a/b/s/../../q", join(through, "x"));
    assert.equal((await f.send("/workspace", f.tgz(through))).status, 400, "a link through a link");
    const big = mkdtempSync(join(f.dir, "pod-"));
    writeFileSync(join(big, "big"), Buffer.alloc(64 * 1024, 1));
    assert.equal((await f.send("/workspace", f.tgz(big))).status, 413);
    assert.equal(readFileSync(join(f.ws, "sentinel"), "utf8"), "before");
    assert.equal((await fetch(f.url, { headers: { authorization: `Bearer ${mintToken(SECRET, { kind: "check", component: "aj-job-1-1" })}` } })).status, 401, "only a files token");
  } finally { f.close(); }
});

test("the owner's Claude login goes to a job that may have it and comes back with the commit; a check never gets it", async () => {
  const dir = tmp();
  const login = join(dir, "state/claude/login");
  const engines = join(dir, "engines.json");
  writeFileSync(engines, JSON.stringify({
    claude: { box: true, tree: "product", dir: "modules/engine-claude", state: "task" },
    gw: { box: true, tree: "product", dir: "modules/engine-gw", state: "task", gateway: true },
  }));
  const cfg = { workDir: join(dir, "work"), stateDir: join(dir, "state"), logsDir: join(dir, "logs"), secretsDir: dir, enginesFile: engines, gatewayUrl: "", boxGatewayUrl: "", boxDir: join(dir, "boxes"), timeout_minutes: 2 };
  const cluster = { namespace: "ns", instance: "i", labels: {}, images: { "computer-engineer": "reg/engineer@sha256:1" }, boxUrl: "http://kernel:8200" };
  const c = kubeComputers({ cluster, kube: {} as never, cfg: cfg as never, secret: () => SECRET, product: dir, claudeLoginDir: login });
  const job = (engine: string) => ({ job: "j1", identifier: "PEN-1", token: "ahqj_t", mcp: "", workspace: join(dir, "work/tasks/PEN-1"), state: join(dir, "codex"), engine, image: "engineer", claudeLogin: true });
  mkdirSync(join(dir, "work/tasks/PEN-1"), { recursive: true });
  mkdirSync(join(dir, "codex"));

  await assert.rejects(c.call("/job", job("claude")), /isn't signed in/, "no login yet");
  mkdirSync(login, { recursive: true });
  writeFileSync(join(login, ".credentials.json"), "old-token");
  await assert.rejects(c.call("/job", job("gw")), /may not have the owner's Claude login/, "an engine that calls through the gateway");
  await assert.rejects(c.call("/check", { check: "c-0123456789abcdef", image: "engineer", out: "/x/out", claudeLogin: true }), /never gets the Claude login/);

  const box = (await c.call("/job", job("claude"))) as { container: string; envFile: string; outDir: string };
  c.jobArgv(box as never, { jobDir: join(dir, "jobdir/job"), log: join(dir, "run.log"), inBox: ["true"], workdir: "/workspace" });
  const runs = join(cfg.boxDir, "runs");
  const files = createFiles({ secret: () => SECRET, runsDir: runs, tasksDir: join(dir, "work/tasks"), whoami: (async () => { throw new Error("no"); }) as never });
  const server = http.createServer((req, res) => void files.handle(req, res).then((hit) => hit || res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/jobtools/files`;
    const auth = { authorization: `Bearer ${mintToken(SECRET, { kind: "files", component: `${box.container}-1` })}` };
    const index = await (await fetch(url, { headers: auth })).json();
    assert.deepEqual(index.roots.find((r: { name: string }) => r.name === "claude-login"), { name: "claude-login", at: "/claude-login", out: true });
    const got = execFileSync("tar", ["-xzOf", "-", ".credentials.json"], { input: Buffer.from(await (await fetch(`${url}/claude-login`, { headers: auth })).arrayBuffer()) });
    assert.equal(got.toString(), "old-token", "the pod gets the login");
    // The pod's refreshed login comes back with the other roots at the commit.
    for (const [root, from] of [["workspace", join(dir, "work/tasks/PEN-1")], ["codex-home", join(dir, "codex")], ["claude-login", ""]] as const) {
      const sent = from || mkdtempSync(join(dir, "pod-"));
      if (!from) writeFileSync(join(sent, ".credentials.json"), "new-token");
      const r = await fetch(`${url}/${root}`, { method: "POST", headers: auth, body: execFileSync("tar", ["-czf", "-", "-C", sent, "."]) });
      assert.equal(r.status, 200, root);
    }
    assert.equal(readFileSync(join(login, ".credentials.json"), "utf8"), "old-token", "nothing changes before the commit");
    assert.equal((await fetch(`${url}/commit`, { method: "POST", headers: auth })).status, 200);
    assert.equal(readFileSync(join(login, ".credentials.json"), "utf8"), "new-token");
  } finally { server.close(); }
});
