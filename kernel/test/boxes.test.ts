// The kernel owns an admitted job's computer (boxes.ts) against a fake launcher: admit → box → run, the job token as the box's
// only credential (its tools the frozen ones, its task its own, dead once the job ends), the box released at the end, and a
// restarted kernel renewing the lease of a job still running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerInspect, readSampler, samplerScript, SAMPLE_FILE, stopSampler } from "../src/boxes.ts";
import { gateway } from "./gateway-rig.ts";
import { wait, host, execDir, until, ledger } from "./boxes-rig.ts";

// The kernel's one inspect of a failed job's box: its State (OOMKilled, error, status) and the container's configured memory limit.
test("dockerInspect reads the box's State and its memory limit; a hosted box reports none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-inspect-"));
  writeFileSync(join(dir, "box-1.box.json"), JSON.stringify({ state: { OOMKilled: true, ExitCode: 137, Error: "", Status: "exited" }, memory: 12884901888 }));
  const prev = process.env.FAKE_BOXES;
  process.env.FAKE_BOXES = dir;
  t.after(() => { if (prev === undefined) delete process.env.FAKE_BOXES; else process.env.FAKE_BOXES = prev; rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await dockerInspect({ container: "box-1", envFile: "" }), { OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 });
  assert.equal(await dockerInspect({ container: "box-1", envFile: "", kube: true }), undefined, "a hosted box has no docker to ask");
  assert.equal(await dockerInspect({ container: "box-gone", envFile: "" }), undefined, "a container already removed is no state");
});

test("the sampler runs once and writes the box's top processes by RSS to the out folder, redacted", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(execDir(), ".sampler-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out"), bin = join(root, "bin");
  for (const d of [out, bin]) mkdirSync(d);
  // A `ps` stand-in: a burst whose top row carries the shipped terminal's `--credential` flag, as the box's `ps` would show it.
  const ps = ["#!/bin/sh", "cat <<'EOF'", "  PID  PGID   RSS COMMAND", " 7000  7000 8388608 opencode --serve", " 7001  7000 4194304 node worker.mjs", " 7002  7000 524288 ttyd --credential TERM_SECRET_PW --debug 3", " 8001  8000 1048576 codex run", "EOF"].join("\n");
  writeFileSync(join(bin, "ps"), ps, { mode: 0o755 });
  writeFileSync(join(root, "sample.sh"), `#!/bin/sh\n${samplerScript(out, { every: 0, life: 2 })}`, { mode: 0o755 });
  const rk = spawnSync(join(root, "sample.sh"), [], { cwd: root, timeout: 20_000, encoding: "utf8", env: { ...process.env, PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` } });
  assert.equal(rk.status, 0, `the sampler ran: ${rk.stderr}`);
  const rows = readSampler(out);
  assert.deepEqual(rows?.map((r) => r.split(/\s+/)[0]), ["7000", "7001", "7002"], "the top three of the burst, largest first");
  assert.match(rows![0]!, /opencode --serve/, "the command is shown");
  assert.doesNotMatch(rows!.join("\n"), /TERM_SECRET_PW/, "the terminal's credential never reaches the sample file");
  assert.match(rows![2]!, /--credential REDACTED/, "the flag is named, its value blanked");
  assert.ok(existsSync(join(out, SAMPLE_FILE)));
  // The stop marker ends the loop at its next tick (a kernel dies before it could: the clock backstops it, here `life`).
  stopSampler(out);
  assert.ok(existsSync(join(out, ".memory-samples.stop")));
});

/** A directory a test-written `sh` script can execute from: `tmpdir()` normally, and only when it mounts noexec (some sandboxes do) a
 * writable workspace directory instead. `AIDENHQ_SAMPLER_TEST_DIR` names one explicitly. */
test("a launch whose clone finishes after the kernel began draining starts no run (no kernel would follow it): its box goes back", async (t) => {
  const h = await host(t);
  assert.equal((await h.admit("eng-drain")).state, "deferred"); // its wake goes to the next kernel
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  assert.ok(h.calls.some((c) => c.route === "/job/release"), "the box is released");
});

test("engine-claude settles once: a run whose claude reports total_cost_usd 0.42 leaves one ledger row of 0.42", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  const job = await h.admit("cl-1");
  assert.equal(job.state, "running");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.claudeLogin, true); // the plan login mounted into its box
  // The budget it ran with: its hold (10 with headroom), within the limits' room.
  const spec = JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8"));
  assert.equal(spec.budget_usd, 12);
  await until("the job ended", () => h.db.prepare("SELECT state FROM jobs WHERE id = ? AND state = 'done'").get(job.id));
  await until("its hold settled", () => ledger(h, job.id)[0]?.status === "ok");
  // Every settle path again (the end pass, a second end): still one row, at what claude said.
  h.make().tend();
  await wait(100);
  assert.deepEqual(ledger(h, job.id), [{ status: "ok", cost_usd: 0.42 }]);
  assert.deepEqual(h.paused, []); // the agent's words are never classified
});

test("only claude's own error result pauses the provider, never the agent's words", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  const said = await h.admit("cl-3", { full: "our usage limit was hit" }); // the agent says it; claude's result is a success
  await until("the first job ended", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'done'").get(said.id));
  const limited = await h.admit("cl-4", { full: "limit" }); // claude's own error result
  await until("the second job failed", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'failed'").get(limited.id));
  await until("the provider paused", () => h.paused.length);
  assert.deepEqual(h.paused, ["quota"]);
});

test("killed run settles at the hold", async (t) => {
  process.env.PATH = `${join(import.meta.dirname, "../../modules/engine-claude/test/bin")}:${process.env.PATH}`;
  const h = await host(t, { metered: true });
  // The task has $3 of room left: the hold, and the budget claude gets, are that, never the full 12.
  writeFileSync(join(h.dir, "gateway.json"), JSON.stringify({ task_usd: 3 }));
  const job = await h.admit("cl-2", { full: "hang" }); // the stand-in claude never answers this prompt
  await until("the run started", () => h.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND state = 'running'").get(job.id));
  assert.deepEqual(ledger(h, job.id), [{ status: "reserved", cost_usd: 3 }]);
  assert.equal(JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).budget_usd, 3);
  h.jobs.stopRunning({ job: job.id }, "owner");
  await until("the job ended", () => h.db.prepare("SELECT state FROM jobs WHERE id = ? AND state = 'cancelled'").get(job.id));
  await until("its hold settled", () => ledger(h, job.id)[0]?.status !== "reserved");
  assert.deepEqual(ledger(h, job.id), [{ status: "unsettled", cost_usd: 3 }]);
});

test("admit → box → run: the kernel's key, the job token as the box's credential, the frozen tools in its config, the handbook home", async (t) => {
  const h = await host(t);
  const job = await h.admit("task-1");
  assert.equal(job.state, "running");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.auth, "Bearer kernel-key");
  assert.equal(acquire.body.image, undefined, "every box runs the one image");
  assert.deepEqual(acquire.body.roles, ["notes"]); // the launcher's record: what /repo checks for this box
  assert.deepEqual(acquire.body.identity, { name: "Kai", email: "acme-crew@acme.aidenhq.ai" }); // commits as the agent, never the owner
  assert.equal(acquire.body.workspace, join(h.cfg.workDir, "tasks", "PEN-1"));
  assert.match(acquire.body.token, /^ahqj_/);
  // The box's MCP config names exactly the frozen tools; a grant added after admission doesn't reach it.
  assert.match(acquire.body.mcp, /\[mcp_servers\.slack\][^[]*enabled_tools = \["search"\]/);
  assert.match(acquire.body.mcp, /\[mcp_servers\.tasks\]/);
  h.grants["agent-1"].tools.github = ["read"];
  assert.deepEqual(Object.keys((await h.whoami(acquire.body.token)).tools).sort(), ["slack", "tasks"]);
  // Its engine home is this agent's on this task, with its compiled handbook as the instructions file.
  assert.equal(acquire.body.state, join(h.cfg.stateDir, "wait", "agent-1_task-1"));
  assert.equal(readFileSync(join(acquire.body.state, "AGENTS.md"), "utf8"), "# Acme crew handbook\n");
  // The token is this job's, on its own task: another task's job is another token.
  const who = await h.whoami(acquire.body.token);
  assert.deepEqual([who.agent, who.task, who.roles], ["agent-1", "task-1", ["notes"]]);
  const other = await h.admit("task-2");
  const tokenB = h.calls.filter((c) => c.route === "/job")[1].body.token;
  assert.equal((await h.whoami(tokenB)).task, "task-2");
  assert.notEqual(tokenB, acquire.body.token);
  // The end: the box is released, and the token buys nothing any more.
  h.release();
  await until("both boxes released", () => h.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE released > 0").get().n === 2);
  // Each release names the lease it ends (the box's generation), and parks the box for the task's next job (no destroy).
  assert.deepEqual(h.calls.filter((c) => c.route === "/job/release").map((c) => [c.body.gen, c.body.destroy]), [[1, false], [1, false]]);
  await assert.rejects(h.whoami(acquire.body.token), /ended/);
  assert.ok(other.id);
});

/**
 * A declared MCP server the frozen authority or the connections don't emit never starts the run: the job fails naming the
 * server, and the launcher's /job is never called (no box is made).
 */
