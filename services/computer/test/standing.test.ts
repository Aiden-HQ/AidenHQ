// The standing session box (standing.ts): one container, many leases, each session stopped by its own process group.
// The launcher's Docker is a fake that records every call; nothing here needs Docker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_BOX, Jobs, claudeBoxArgs, claudeLoginMount, jobEnvFile, standingMounts } from "../lib.ts";
import type { Box } from "../lib.ts";
import { ClaudeBox, ON_DEMAND_MS, SESSION_STOP, Standing } from "../standing.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const envDir = join(dir, "jobs"), repo = join(dir, "repo");
  mkdirSync(join(repo, "modules/engine-opencode"), { recursive: true });
  writeFileSync(join(dir, "resolv.conf"), "nameserver 192.0.2.1\n");
  const jobs = new Jobs();
  const boxes = new Map<string, Box>();
  const calls: string[][] = [];
  let n = 0, image = "sha256:1";
  let boxState = "running";
  const docker = async (args: string[]) => { calls.push(args); return boxState === "running" || args[0] !== "exec" ? { exitCode: 0, stdout: "", stderr: "" } : { exitCode: 1, stdout: "", stderr: "container is not running" }; };
  const removed: string[] = [];
  const destroy = async (name: string) => { removed.push(name); boxes.delete(name); jobs.delete(name); return true; };
  const standing = new Standing({
    jobs, boxes, docker, save: () => {}, log: () => {}, envDir,
    newName: () => `aidenhq-computer-b${++n}`,
    jobState: async () => boxState,
    retire: async (name) => { jobs.retire(name); return destroy(name); },
    destroy,
    draining: () => false,
  });
  let issue = 0;
  const lease = (identifier = `PEN-${++issue}`, agentId = "a1") => standing.lease({
    agentId, issueId: `i-${identifier}`, identifier, workspace: join(dir, "work/sessions", identifier), token: `ahqj_${identifier}.sig`, roles: ["kernel.session"], stateIn: `/engine-state/a1_i-${identifier}`,
    runArgs: (name) => ["run", "-d", "--name", name, ...standingMounts({ resolvConf: join(dir, "resolv.conf"), sessionsDir: join(dir, "work/sessions"), outDir: join(envDir, "standing"), stateDir: join(dir, "state/opencode"), runnerWork: join(dir, "work"), engineDir: join(repo, "modules/engine-opencode") }).flatMap((m) => ["-v", m]), image, "sleep", "infinity"],
    env: (l) => jobEnvFile({ token: `ahqj_${identifier}.sig`, gatewayUrl: "http://gw", lease: l }),
  });
  const done = () => rmSync(dir, { recursive: true, force: true });
  return { dir, jobs, calls, setState: (st: string) => { boxState = st; }, removed, lease, standing, setImage: (i: string) => { image = i; }, done, runs: () => calls.filter((c) => c[0] === "run"), stops: () => calls.filter((c) => c[2] === SESSION_STOP).map((c) => c[3]) };
}

test("two sessions share one box", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  assert.equal(a.container, b.container);
  assert.equal(t.runs().length, 1, "one docker run");
  assert.notEqual(a.lease, b.lease);
  assert.notEqual(a.envFile, b.envFile);
  assert.match(a.lease, /^l-[0-9a-f]{8}$/);
  assert.deepEqual(t.jobs.leases(a.container).map((l) => l.ports), [{ serve: 20000, term: 20001 }, { serve: 20002, term: 20003 }]);
  assert.equal(a.boxOut, `/aidenhq-out/${a.lease}`);
  assert.equal(a.workdir, "/sessions/PEN-1");
  assert.equal(a.stateIn, "/engine-state/a1_i-PEN-1");
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-1.sig")!.container, a.container);
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-2.sig")!.container, a.container);
  assert.ok(existsSync(a.envFile) && existsSync(a.outDir));
  t.done();
});

test("release stops only its lease", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  assert.equal(await t.standing.stop(a.container, a.lease), true);
  assert.deepEqual(t.stops(), [a.lease]);
  assert.ok(!t.calls.some((c) => c[0] === "restart" || c[0] === "rm"), "the shared box is never restarted or removed");
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-1.sig"), undefined, "the stopped session's token opens nothing");
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-2.sig")!.container, b.container);
  assert.ok(!existsSync(a.outDir) && !existsSync(a.envFile), "its out folder and env file are gone");
  assert.ok(existsSync(b.outDir));
  assert.equal(await t.standing.stop(a.container, a.lease), false, "idempotent");
  assert.deepEqual(t.jobs.leases(a.container).map((l) => l.lease), [b.lease]);
  t.done();
});

test("a box that exited releases its lease", async () => {
  const t = setup();
  const a = await t.lease("PEN-1");
  t.setState("exited");
  assert.equal(await t.standing.stop(a.container, a.lease), true, "an exited box holds no process: the lease is over");
  assert.deepEqual(t.jobs.leases(a.container), []);
  t.done();
});

test("a new image replaces the box", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  t.setImage("sha256:2");
  const c = await t.lease("PEN-3");
  assert.deepEqual(t.stops().sort(), [a.lease, b.lease].sort(), "each live lease is stopped once");
  assert.deepEqual(t.removed, [a.container]);
  assert.notEqual(c.container, a.container);
  assert.equal(t.runs().length, 2);
  assert.deepEqual(t.jobs.leases(c.container).map((l) => l.issueId), ["i-PEN-3"]);
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-1.sig"), undefined);
  t.done();
});

test("restart keeps leases", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  const again = new Jobs();
  again.load(JSON.parse(JSON.stringify(t.jobs.dump())));
  assert.deepEqual(again.leases(a.container), t.jobs.leases(a.container));
  assert.equal(again.leases(a.container).length, 2);
  assert.equal(again.byKernelToken("ahqj_PEN-2.sig")!.container, b.container);
  assert.equal(again.standingBox()!.compat, t.jobs.standingBox()!.compat);
  t.done();
});

test("a lapsed lease drops only itself", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  const now = Date.now();
  // Lease 2 is renewed ten minutes in (a lease lasts 15), lease 1 is not: twenty minutes in only lease 1 has lapsed.
  assert.ok(t.jobs.renew(b.container, { issueId: "i-PEN-2", gen: 1, lease: b.lease }, now + 10 * 60_000));
  const lapsed = t.jobs.lapsed(now + 20 * 60_000);
  assert.deepEqual(lapsed, [{ container: a.container, lease: a.lease }], "the box itself and lease 2 never lapse");
  t.standing.reap(lapsed);
  await t.standing.stop(a.container, a.lease);
  assert.deepEqual(t.stops(), [a.lease]);
  assert.ok(t.jobs.get(a.container), "the standing box stays");
  assert.equal(t.jobs.byKernelToken("ahqj_PEN-2.sig")!.container, b.container);
  assert.equal(t.jobs.renew(a.container, { issueId: "i-PEN-1", gen: 1, lease: a.lease }), undefined, "a stopped lease renews nothing");
  t.done();
});

test("the claude box follows the provider, and the model step can start it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-box-"));
  let state = "missing";
  let runningImage = "sha256:img";
  const calls: string[][] = [];
  const docker = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "image") return { exitCode: 0, stdout: "sha256:img\n", stderr: "" };
    if (args[0] === "inspect" && args[2] === "{{.Image}}") return state === "running" ? { exitCode: 0, stdout: `${runningImage}\n`, stderr: "" } : { exitCode: 1, stdout: "", stderr: "no such object" };
    if (args[0] === "inspect") return state === "missing" ? { exitCode: 1, stdout: "", stderr: "Error: No such object: aidenhq-claude" } : { exitCode: 0, stdout: `${state}\n`, stderr: "" };
    if (args[0] === "run") state = "running";
    if (args[0] === "rm") state = "missing";
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const loginDir = join(dir, "claude-login");
  const box = new ClaudeBox({ docker, name: CLAUDE_BOX, log: () => {}, runArgs: async () => claudeBoxArgs({ image: "sha256:img", network: "net", limits: { memory: "1g", cpus: 1, shm: "64m", pids: 64 }, resolvConf: join(dir, "resolv.conf"), loginDir }) });
  const runs = () => calls.filter((c) => c[0] === "run");
  await box.tick("openrouter", 0);
  assert.equal(runs().length, 0, "not on another provider");
  await box.tick("claude", 0);
  await box.tick("claude", 60_000);
  assert.equal(runs().length, 1, "started once, kept");
  const run = runs()[0]!;
  assert.ok(run.includes(`${loginDir}:/claude`) && run.includes("CLAUDE_CONFIG_DIR=/claude") && run.includes("--runtime=runsc"));
  assert.ok(run.indexOf("CLAUDE_CONFIG_DIR=/claude") < run.indexOf("sha256:img"), "env before the image");
  await box.tick("openrouter", 120_000);
  assert.equal(state, "missing", "gone when the provider isn't claude");
  await box.ensure(200_000);
  await box.tick("openrouter", 200_000 + ON_DEMAND_MS - 1);
  assert.equal(state, "running", "the model step's start holds a while");
  // A release rebuilds agent-base (a new image tag): the running box keeps the old pinned `claude` unless it is replaced.
  runningImage = "sha256:older";
  await box.ensure(200_000 + ON_DEMAND_MS);
  assert.equal(runs().length, 3, "the changed image replaced the box");
  assert.equal(state, "running");
  assert.throws(() => claudeLoginMount(loginDir), /isn't signed in/);
  writeFileSync(join(loginDir, ".credentials.json"), "");
  assert.equal(claudeLoginMount(loginDir), `${loginDir}:/claude-login`);
  rmSync(dir, { recursive: true, force: true });
});

test("a stale box moves to the current image only once every session in it is quiet", async () => {
  const t = setup();
  const a = await t.lease("PEN-1"), b = await t.lease("PEN-2");
  const log = (l: { outDir: string }) => { mkdirSync(join(l.outDir, "job"), { recursive: true }); const f = join(l.outDir, "job/events.jsonl"); writeFileSync(f, '{"t":"turn","busy":false}\n'); return f; };
  log(a); log(b);
  const later = Date.now() + 40 * 60_000;
  writeFileSync(join(b.outDir, "job/events.jsonl"), '{"t":"turn","busy":true}\n');
  await t.standing.refresh("sha256:new", 30 * 60_000, later);
  assert.deepEqual(t.stops(), [], "a session mid-turn keeps the box");
  writeFileSync(join(b.outDir, "job/events.jsonl"), '{"t":"turn","busy":false}\n');
  await t.standing.refresh("sha256:new", 30 * 60_000, Date.now());
  assert.deepEqual(t.stops(), [], "a session that just wrote keeps the box");
  await t.standing.refresh("sha256:new", 30 * 60_000, later);
  assert.deepEqual(t.stops().sort(), [a.lease, b.lease].sort());
  t.done();
});
