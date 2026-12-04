// The kernel owns an admitted job's computer (boxes.ts) against a fake launcher: admit → box → run, the job token as the box's
// only credential (its tools the frozen ones, its task its own, dead once the job ends), the box released at the end, and a
// restarted kernel renewing the lease of a job still running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { jobServers } from "../../services/computer/lib.ts";
import { buildJob } from "../src/sandbox.ts";
import { wait, host, until } from "./boxes-rig.ts";

test("a declared MCP server missing from the frozen tools fails the job by name, before the launcher", async (t) => {
  const h = await host(t);
  h.declared["agent-1"] = ["slack", "github", "tasks"];
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /github/.test(e.message) && /frozen authority has no tools/.test(e.message));
  const rows = h.db.prepare("SELECT state, final FROM jobs").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "failed");
  assert.match(rows[0].final, /github/);
  assert.match(rows[0].final, /frozen authority has no tools/);
  assert.equal(h.calls.filter((c) => c.route === "/job").length, 0); // never reached
  // A server in the frozen tools but absent from the connections is the same refusal.
  h.declared["agent-1"] = ["slack", "tasks"];
  delete h.conns.slack;
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /slack/.test(e.message));
  assert.match(h.db.prepare("SELECT final FROM jobs ORDER BY rowid DESC LIMIT 1").get().final, /slack/);
  assert.equal(h.calls.filter((c) => c.route === "/job").length, 0);
});

test("a check-profile job is exempt: its authority has no tools by design", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].profile = "check";
  h.declared["agent-1"] = ["slack", "tasks"];
  const job = await h.admit("task-1");
  const boxed = h.calls.some((c) => c.route === "/job");
  // The fake engine waits for the release file: let it finish even when an assertion below fails, or the file hangs to the timeout.
  // Only wait for a box that was actually launched, so cleanup never replaces the assertion that named the regression.
  try {
    assert.equal(job.state, "running");
    assert.equal(h.calls.filter((c) => c.route === "/job").length, 1);
    assert.doesNotMatch(h.calls.find((c) => c.route === "/job").body.mcp, /\[mcp_servers\./);
  } finally {
    h.release();
    if (boxed) await until("the box released", () => h.db.prepare("SELECT released FROM jobs WHERE id = ?").get(job.id).released > 0);
  }
});

test("a job resumes only a session its engine ran in: never one from before the kernel admitted jobs, never one whose resume died at start", async (t) => {
  const h = await host(t);
  const session = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  // `pid > 0`: these rows are jobs whose engine was spawned (a row with pid 0 never reached one).
  const row = (id, at, sessionId, offset, authority) => h.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, session, offset, released, box) VALUES (?, 'acme-dispatch', 'agent-1', 'task-1', 'wait', 7, '', '', ?, '[]', 0, 0, ?, ?, ?, ?, 1, '{\"container\":\"c\"}')").run(id, at, authority ? "failed" : "done", authority, sessionId, offset);
  row("j-old", 1, "s-old", 500, null); // the old executor's job: its session is in another engine home
  const first = await h.admit("task-1");
  assert.equal(session(first), undefined);
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  row("j-dead", Date.now() + 1000, "s-1", 0, "{}"); // resumed s-1, died before writing anything
  const second = await h.admit("task-1");
  assert.equal(session(second), undefined); // fresh, not s-1 again
});

/**
 * An Engineer's session ends at a landed publish: a wake before it resumes the session, the round after it starts a fresh
 * session whose prompt leads with the handoff (the PR, its branch and head, the reply the publishing job wrote), and a wake in
 * that round with no new publish resumes the round's own session.
 */
test("a round after a publish starts a fresh session from a handoff; a wake before it resumes", async (t) => {
  const h = await host(t);
  const job = (j) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(j.id).dir, "job.json"), "utf8"));
  const done = async (j, session, final) => {
    h.release();
    await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(j.id).state === "done");
    h.db.prepare("UPDATE jobs SET session = ?, offset = 900, final = ? WHERE id = ?").run(session, final, j.id);
  };
  const first = await h.admit("eng-1", { full: "FULL PROMPT" });
  await done(first, "s-1", "Started on the change.");
  // A wake before any publish: the session resumes.
  const second = await h.admit("eng-1", { full: "FULL PROMPT" });
  assert.equal(job(second).session, "s-1");
  assert.equal(job(second).prompt, "hello");
  // The second job publishes (its record lands), then ends with its reply.
  const at = new Date(Date.now() + 10).toISOString();
  h.published["eng-1"] = [{ agent: "agent-7", branches: [{ repo: "acme/widget", branch: "agent/PEN-1/fix", sha: "a".repeat(40) }], outcome: `PRs: https://github.com/acme/widget/pull/7 at \`${"b".repeat(40)}\``, filed: at, landed: at }];
  await wait(20);
  await done(second, "s-1", "Published #7. Decided: kept the cache per task, because a shared one raced.");
  // The round after the publish (a review finding's wake): a fresh session, led by the handoff, then the full prompt.
  const third = await h.admit("eng-1", { full: "FULL PROMPT" });
  const p = job(third).prompt;
  assert.equal(job(third).session, undefined);
  assert.match(p, /^## Handoff: the published work on this task/);
  assert.match(p, /`acme\/widget` branch `agent\/PEN-1\/fix` pushed at `a{40}`/);
  assert.match(p, /pull\/7 at `b{40}`/);
  assert.match(p, /Decided: kept the cache per task, because a shared one raced\./);
  assert.match(p, /FULL PROMPT$/);
  await done(third, "s-2", "Fixed the finding.");
  // A wake in that round with no new publish resumes the round's own session.
  const fourth = await h.admit("eng-1", { full: "FULL PROMPT" });
  assert.equal(job(fourth).session, "s-2");
  assert.equal(job(fourth).prompt, "hello");
  await done(fourth, "s-2", "Answered.");
});

test("every prompt, resumed or full, leads with the image's shell tools; the box's row doesn't keep them", async (t) => {
  const h = await host(t);
  h.launcher.shellTools = "`gh`, `jq`.";
  const job = (j) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(j.id).dir, "job.json"), "utf8"));
  const first = await h.admit("eng-5", { full: "FULL PROMPT" });
  assert.equal(job(first).prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nFULL PROMPT");
  assert.equal(JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(first.id).box).shellTools, undefined);
  h.release();
  await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(first.id);
  const second = await h.admit("eng-5", { full: "FULL PROMPT" });
  assert.equal(job(second).session, "s-1");
  assert.equal(job(second).prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nhello");
  assert.equal(h.db.prepare("SELECT full_prompt FROM jobs WHERE id = ?").get(second.id).full_prompt, "(Shell tools in your computer: `gh`, `jq`.)\n\nFULL PROMPT");
});

/**
 * A launch that never ran the engine (an MCP preflight refusal here) must not become the session's newest word: the job after
 * it resumes the session the engine actually ran.
 */
test("a session's frozen handbook is kept off the job's writable home, and a link planted at the path never reaches the host", async (t) => {
  const h = await host(t);
  const home = join(h.cfg.stateDir, "wait", "agent-1_task-1");
  const book = () => readFileSync(join(home, "AGENTS.md"), "utf8");
  const sessionOf = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  const froz = () => join(h.cfg.stateDir, "frozen-handbooks", "wait_agent-1_task-1");
  const done = async (job) => { h.release(); await until("a job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state === "done"); };
  const first = await h.admit("task-1");
  await done(first);
  assert.equal(book(), "# Acme crew handbook\n");
  // The authoritative copy is in kernel-only storage, not in the home the job writes: nothing named for it is left there.
  assert.equal(readFileSync(froz(), "utf8"), "# Acme crew handbook\n");
  assert.equal(existsSync(join(home, ".handbook-frozen.md")), false);
  // Resume, with a link the job left at the home's AGENTS.md (and an old frozen-name file beside it) pointing at a host file: the
  // kernel reads its own copy under the state root, so the job's AGENTS.md is the frozen handbook, never the host's secret, and the
  // host file is untouched.
  h.db.prepare("UPDATE jobs SET session = 's-1', offset = 900 WHERE id = ?").run(first.id);
  const secret = join(h.dir, "host-secret.txt");
  writeFileSync(secret, "host secret");
  for (const name of ["AGENTS.md", ".handbook-frozen.md"]) {
    rmSync(join(home, name), { force: true });
    symlinkSync(secret, join(home, name));
  }
  writeFileSync(join(h.dir, "config/handbooks/agent-1.md"), "# Changed handbook\n");
  const second = await h.admit("task-1");
  try {
    assert.equal(book(), "# Acme crew handbook\n", "the frozen text, not the link's target");
    assert.equal(readFileSync(secret, "utf8"), "host secret", "the host file is never written through the link");
  } finally { await done(second); }
  // A resumed session whose frozen text is gone (a swept state root, a host upgraded from the older file) starts fresh with today's
  // handbook: it is never resumed onto it.
  h.db.prepare("UPDATE jobs SET session = 's-2', offset = 900 WHERE id = ?").run(second.id);
  rmSync(froz());
  const third = await h.admit("task-1");
  try {
    assert.equal(sessionOf(third), undefined, "a fresh session, not the one whose text is gone");
    assert.equal(book(), "# Changed handbook\n");
  } finally { await done(third); }
  // A staging name the job could guess is not used either: a link planted at every `.AGENTS.<pid>.tmp` the kernel might try is
  // never written through (the file is created exclusive under a random name), so the host file stays as it was and the launch runs.
  for (const pid of [process.pid, 1, 2, 3, 4]) { rmSync(join(home, `.AGENTS.${pid}.tmp`), { force: true }); symlinkSync(secret, join(home, `.AGENTS.${pid}.tmp`)); }
  h.db.prepare("UPDATE jobs SET session = 's-4', offset = 900 WHERE id = ?").run(third.id);
  const planted = await h.admit("task-1");
  try {
    assert.equal(book(), "# Changed handbook\n", "the handbook, not the link's target");
    assert.equal(readFileSync(secret, "utf8"), "host secret", "a planted staging link is never written through");
  } finally { await done(planted); }
  // A link at the frozen path is never followed: the kernel's own file is a regular one, so this is refused before the box.
  rmSync(froz(), { force: true });
  mkdirSync(join(h.cfg.stateDir, "frozen-handbooks"), { recursive: true });
  symlinkSync(secret, froz());
  h.db.prepare("UPDATE jobs SET session = 's-3', offset = 900 WHERE id = ?").run(planted.id);
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && e.code === "frozen-handbook-refused" && /not a regular file/.test(e.message));
  assert.equal(readFileSync(secret, "utf8"), "host secret", "the link's target is never read or written");
});

test("a launch that never ran the engine does not erase the session a real run left", async (t) => {
  const h = await host(t);
  const session = (job) => JSON.parse(readFileSync(join(h.db.prepare("SELECT dir FROM jobs WHERE id = ?").get(job.id).dir, "job.json"), "utf8")).session;
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  // The run left a resumable session; the next launch is refused before a box.
  h.db.prepare("UPDATE jobs SET session = 's-real', offset = 900 WHERE id = ?").run(first.id);
  h.declared["agent-1"] = ["slack", "github", "tasks"];
  await assert.rejects(h.admit("task-1"), (e) => e.status === 500 && /github/.test(e.message));
  const refused = h.db.prepare("SELECT state, pid FROM jobs ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(refused.state, "failed");
  assert.equal(refused.pid, 0); // no engine was spawned, so it never ran
  // The refusal alone, with nothing else newer, must not turn the resume into a fresh start.
  h.declared["agent-1"] = ["slack", "tasks"];
  const afterRefusal = await h.admit("task-1");
  try {
    assert.equal(session(afterRefusal), "s-real");
  } finally {
    // The fake engine waits for the release file: let it finish even when the assertion fails.
    h.release();
    await until("the job after the refusal ends", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(afterRefusal.id).state === "done");
  }
  // A box whose exec never started the engine records no session and reads no events: it never ran, so it must be skipped
  // for the session before it to come back. (The refusal above is the no-box case.)
  h.db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, session, offset, released, box) VALUES ('j-exec-failed', 'acme-dispatch', 'agent-1', 'task-1', 'wait', 7, '', '', ?, '[]', 0, 0, 'failed', '{}', NULL, 0, 1, '{\"container\":\"c\"}')").run(Date.now() + 1000);
  const boxed = await h.admit("task-1");
  try {
    assert.ok(session(boxed), "a box whose engine never ran must not mask the session before it");
  } finally {
    h.release();
    await until("the boxed job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(boxed.id).state === "done");
  }
});

test("a job's .aidenhq/out files are attached to its task when it ends: regular files only (a link is refused, never read), at most 20, once", async (t) => {
  const h = await host(t);
  const secretFile = join(h.dir, "host-secret.txt");
  writeFileSync(secretFile, "host secret");
  const out = join(h.cfg.workDir, "tasks", "PEN-1", ".aidenhq", "out");
  const job = await h.admit("task-1"); // creates the workspace
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.md"), "# done\n");
  writeFileSync(join(out, "home.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(out, ".hidden"), "x");
  symlinkSync(secretFile, join(out, "leak.txt"));
  mkdirSync(join(out, "sub"));
  for (let i = 0; i < 25; i++) writeFileSync(join(out, `z${String(i).padStart(2, "0")}.txt`), `n${i}`);
  h.release();
  await until("the box released", () => h.db.prepare("SELECT released FROM jobs WHERE id = ?").get(job.id).released > 0);
  const names = h.attached.map((a) => a.name);
  assert.equal(names.length, 20);
  assert.deepEqual(names.slice(0, 2), ["home.png", "report.md"]);
  assert.equal(h.attached[0].type, "image/png");
  assert.ok(!names.includes("leak.txt") && !names.includes(".hidden") && !names.includes("sub"));
  assert.ok(h.attached.every((a) => a.task === "task-1" && !a.data.includes("host secret")));
});

/**
 * The stale-session recovery: a turn that resumed a session its engine can no longer find (Codex's "no rollout found") is
 * cleared and re-run at once on a fresh one, with the full first-turn prompt — not reported failed, and never twice.
 */
test("a resumed session Codex can't record a rollout for is cleared and the turn runs again fresh", async (t) => {
  const h = await host(t);
  h.grants["agent-1"].engine = "stale-record";
  h.grants["agent-1"].engines = ["stale-record"];
  // A finished run on this engine first, so the session's frozen handbook is in place and the next run resumes it.
  const first = await h.admit("task-1");
  h.release();
  await until("the first job's end", () => h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(first.id).state === "done");
  h.db.prepare("UPDATE jobs SET session = 's-gone', offset = 900 WHERE id = ?").run(first.id);
  const job = await h.admit("task-1", { full: "the whole conversation" });
  await until("the job to end", () => ["done", "failed"].includes(h.db.prepare("SELECT state FROM jobs WHERE id = ?").get(job.id).state));
  const v = h.db.prepare("SELECT state, exit, session, final FROM jobs WHERE id = ?").get(job.id);
  assert.deepEqual([v.state, v.exit], ["done", 0], "the stale resume is not the run's end: the fresh one is");
  assert.equal(v.session, "s-new");
  const outDir = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE id = ?").get(job.id).box).outDir;
  const spec = (dir) => JSON.parse(readFileSync(join(outDir, dir, "job.json"), "utf8"));
  assert.equal(spec("job").session, "s-gone");
  assert.equal(spec("job-2").session, undefined, "the turn runs again on a fresh session");
  assert.equal(spec("job-2").prompt, "the whole conversation", "with the full first-turn prompt");
  assert.equal(h.db.prepare("SELECT session FROM jobs WHERE id = ?").get(first.id).session, null, "the stored session is cleared");
  assert.equal(v.final, "fresh: the whole conversation");
  assert.ok(!v.final.includes("failed to record rollout items"), "nothing told the task its run failed");
});

test("buildJob writes the job's connections, its models, and a standing box's own folders", async (t) => {
  const h = await host(t);
  const jobDir = join(h.dir, "boxes", "job-x");
  mkdirSync(jobDir);
  const servers = jobServers({ github: ["github_issue_read"] }, { github: { tool_timeout_sec: 60 } }, "http://gw");
  const box = { container: "c1", envFile: "/e", outDir: join(h.dir, "boxes"), boxOut: "/aidenhq-out/l1", workdir: "/sessions/PEN-1", stateIn: "/engine-state/agent-9_session-1", servers };
  const { argv, spec } = buildJob({ cfg: h.cfg, engine: { kind: "wait", model: "acme/m1" }, worktree: "/w", jobDir, box, boxWrap: "", models: ["acme/m1", "acme/m2"], api: "responses" });
  assert.equal(spec.model.api, "responses");
  assert.deepEqual(spec.mcp, [{ name: "github", url: "http://gw/c/github/mcp", token_env: "AIDENHQ_RUN_TOKEN", tools: ["github_issue_read"], tool_timeout_s: 60 }]);
  assert.deepEqual(spec.model.models, ["acme/m1", "acme/m2"]);
  assert.equal(spec.state, "/engine-state/agent-9_session-1");
  assert.equal(argv[argv.indexOf("-w") + 1], "/sessions/PEN-1");
  assert.equal(argv.at(-1), "/aidenhq-out/l1/job-x");
});

test("a session job: the standing box, its sessions workspace, a long token, and a release that names its lease", async (t) => {
  const h = await host(t);
  await h.admit("session-1");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.standing, true);
  assert.equal(acquire.body.workspace, join(h.cfg.workDir, "sessions", "PEN-1"));
  const exp = JSON.parse(Buffer.from(acquire.body.token.slice("ahqj_".length).split(".")[0], "base64url").toString()).x;
  assert.ok(exp - Date.now() > 300 * 24 * 3600_000, "the token outlives the job's deadline; whoami ends it with the job");
  const row = h.db.prepare("SELECT box FROM jobs WHERE task = 'session-1'").get();
  assert.deepEqual(JSON.parse(row.box).servers.map((s) => s.name), ["slack"], "the job's connections stay on its row");
  h.release();
  await until("the lease released", () => h.calls.find((c) => c.route === "/job/release"));
  const { container, ...rest } = h.calls.find((c) => c.route === "/job/release").body;
  assert.match(container, /^aidenhq-computer-k/);
  assert.deepEqual(rest, { gen: 1, lease: "l-00000001", destroy: false }, "only its lease ends: the standing box stays");
});

test("a code-mode engine's launch: no MCP config, its tools listed through the kernel's proxy as the job and published in its home", async (t) => {
  const h = await host(t);
  await h.admit("code-1");
  const acquire = h.calls.find((c) => c.route === "/job");
  assert.equal(acquire.body.mcp, "", "no Codex MCP block");
  const box = JSON.parse(h.db.prepare("SELECT box FROM jobs WHERE task = 'code-1'").get().box);
  assert.deepEqual(box.servers, [], "no engine@1 mcp list");
  assert.deepEqual(box.tools, { dir: "/engine-state/agent-8_code-1/aidenhq-tools", index: "/engine-state/agent-8_code-1/aidenhq-tools/README.md" });
  assert.ok(h.kernelSeen.some((s) => s.url === "/c/slack/mcp" && s.method === "tools/list" && s.auth === `Bearer ${acquire.body.token}`), "listed as the job");
  const home = join(h.cfg.stateDir, "code", "agent-8_code-1", "aidenhq-tools");
  assert.match(readFileSync(join(home, "README.md"), "utf8"), /`slack\/`: 1 tool, available/);
  assert.match(readFileSync(join(home, "slack", "search.ts"), "utf8"), /call\("slack", "search", args, \{ timeoutS: 330 \}\)/);
  h.release();
});
