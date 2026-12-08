// Jobs in the kernel (K7, jobs.ts): an admitted job's run followed to its end, its env, a comment mid-run, a stop, adoption across
// kernel processes (a restart by SIGUSR2, a SIGKILL, a run that died while no kernel ran), and the one entrance (POST /v1/jobs
// takes only an admitted wake). Every job runs in its agent's computer: here a stand-in `docker` (fixtures/docker.ts) runs the
// engine on the host with the box's paths mapped back; the real box is services/computer's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boxFailure, createJobs, firstError, logTail, stripSentinels, writeLastMessage } from "../src/jobs.ts";
import { openFacts } from "../src/facts.ts";
import { createWakes } from "../src/wakes.ts";
import { hasToolMarkup, sanitizeReply, sanitizeToolText } from "../sdk/src/model-text.ts";
import { quietRun } from "../src/quiet.ts";
import { until, sandbox, inProcess, finished } from "./jobs-rig.ts";

test("a job runs for its task, in its workspace, and reports its end: final words, session, usage", async () => {
  const sb = sandbox();
  const { cfg } = sb;
  const jobs = inProcess(cfg);
  const j = jobs.run(sb);
  assert.equal(j.state, "running");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done");
  assert.equal(v.exit, 0);
  assert.equal(v.final, "hello there");
  assert.equal(v.session, `echo-${j.dir.split("/").pop()}`);
  assert.deepEqual(v.usage, { input: 11, cached: 0, output: 11 });
  assert.match(v.progress.said, /^echo: hello there/);
  const spec = JSON.parse(readFileSync(join(j.dir, "job.json"), "utf8"));
  assert.equal(spec.contract, "engine@1");
  assert.equal(spec.task, "task-1");
  assert.deepEqual([spec.sandbox.kind, spec.model.token_env, spec.model.base_url, spec.mcp], ["box", "AIDENHQ_RUN_TOKEN", "http://10.231.2.1:8200/api/v1", []]);
  assert.equal(j.dir, join(cfg.boxDir, j.dir.split("/").at(-2), "job"), "its job dir is in the box's out folder");
  assert.ok(readFileSync(j.log, "utf8").includes(join(cfg.workDir, "tasks/PEN-1")));
  assert.equal((await jobs.get("other-module", j.id).catch((e) => e)).status, 404, "another module never sees it");
});

// A failed run's box is inspected once: an OOM kill says so instead of quoting the exec's `WaitPID … EOF`, and the container's
// HostConfig.Memory is said as its configured limit, never as the cap that enforced the kill.
test("a job whose box was OOM-killed says so, with the container's configured limit, not the exec's WaitPID EOF", async () => {
  const sb = sandbox();
  const inspected = [];
  const jobs = inProcess(sb.cfg, {}, undefined, async (box) => {
    inspected.push(box.container);
    return { OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 };
  });
  const v = await finished(jobs, jobs.run(sb, "oom").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 128);
  assert.equal(inspected.length, 1, "the failed job's box is inspected once");
  assert.match(v.final, /^The job failed: the sandbox \(OOM-killed\) ran out of memory and killed the run's process \(the container's configured memory limit is 12 GB\); the run's work is not a verdict on the task/);
  assert.doesNotMatch(v.final, /WaitPID/, "the exec's bare EOF is not the failure text");
  assert.match(readFileSync(`${v.log}.last.md`, "utf8"), /OOM-killed/);
});

test("a run whose exec lost the Docker daemon ends lost, so dispatch resumes it; its own error stays failed", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "running", Memory: 0 }));
  assert.equal((await finished(jobs, jobs.run(sb, "daemon").id)).state, "lost");
  assert.equal((await finished(jobs, jobs.run(sb, "dies").id)).state, "failed");
  assert.equal((await finished(jobs, jobs.run(sb, "near").id)).state, "failed", "an engine's own connection error is its failure");
});

// A Docker client line at the head of a long log is the same lost exec: the head is read as well as the 64 KB tail, so the run is
// resumed rather than left failed with a line nothing quotes.
test("a No such exec instance line in the log's head, outside the tail, still ends the run lost", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "running", Memory: 0 }));
  const v = await finished(jobs, jobs.run(sb, "daemonHead").id);
  assert.equal(v.state, "lost");
  assert.ok(statSync(v.log).size > 256 * 1024, "the log is longer than the head window");
  assert.match(readFileSync(v.log, "utf8"), /No such exec instance: 4a4766e2/, "the line is in the log's head");
  assert.doesNotMatch(logTail(v.log), /No such exec instance/, "the line is outside the 64 KB tail");
});

// An engine SIGKILLed inside its box writes no stderr line: exit 137 (128 + SIGKILL) is a sandbox kill on its own, so the record names
// the kill and the container's configured limit instead of dispatch's bare exit code.
test("a run exiting 137 with no engine stderr ends naming the sandbox kill and the configured limit", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 12884901888 }));
  const v = await finished(jobs, jobs.run(sb, "sigkill").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 137);
  assert.match(v.final, /^The job failed: the sandbox killed the run's process \(exit 137\) \(the container's configured memory limit is 12 GB\); the run's work is not a verdict on the task/);
  assert.doesNotMatch(v.final, /^Failed \(exit code 137\)\.?$/, "never the bare exit");
});

// A SIGKILL with no tool call is still the run's work when the engine reported words or a plan: an empty step list never proves the
// run did nothing (a Claude run records text and `TodoWrite` as no steps), so the kernel marks that it acted.
test("a run SIGKILLed after it spoke or wrote a plan records that it acted, even with no step", async () => {
  const box = async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 12884901888 });
  for (const [kind, said] of [["sigkillSaid", /Looking at the failing test/], ["sigkillPlan", null]] as const) {
    const sb = sandbox();
    const jobs = inProcess(sb.cfg, {}, undefined, box);
    const v = await finished(jobs, jobs.run(sb, kind).id);
    assert.equal(v.state, "failed");
    assert.equal(v.exit, 137);
    assert.equal(v.progress.acted, true, `${kind}: the engine reported something of the agent's own`);
    assert.equal((v.progress.steps ?? []).length, 0, `${kind}: no step was reported, the mark is the proof`);
    if (said) assert.match(String(v.progress.said), said);
  }
  // A kill with no event at all leaves the mark unset: the pre-start termination the counters exclude.
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, box);
  const v = await finished(jobs, jobs.run(sb, "sigkill").id);
  assert.equal(v.state, "failed");
  assert.notEqual(v.progress.acted, true, "nothing of the agent's was reported");
});

// An engine that returns 128 itself keeps its own error: the kill rule needs the exec's wait EOF for 128, so it is not a sandbox kill.
test("a plain exit 128 without the exec's WaitPID EOF still ends failed with the engine's own error", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 12884901888 }));
  const v = await finished(jobs, jobs.run(sb, "plain128").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 128);
  assert.match(v.final, /The job failed: the engine failed with status 128/);
  assert.doesNotMatch(v.final, /the sandbox killed the run's process|OOM-killed/);
});

// What the failure must carry: the run's own last steps (what it was doing when it allocated the burst) and the in-box
// sampler's top processes at the kill, with the sampler's line redacted before it is printed.
test("a memory kill quotes the run's last two steps and the sampler's top processes, redacted", async (t) => {
  const sb = sandbox();
  const seen: string[][] = [];
  const db = new DatabaseSync(":memory:");
  const jobs = createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true,
    boxExec: async (_box, argv) => { seen.push(argv); return { code: 0, out: "" }; },
    inspect: async () => ({ OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 }),
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, identifier) VALUES ('j-evidence', 'acme-dispatch', 'agent-1', 'task-1', 'burst', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, 'PEN-1')").run(Date.now(), JSON.stringify({ engine: "burst", model: "", effort: "", web: true }));
  const j = jobs.runAdmitted("j-evidence", { box: sb.box("burst"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "hello there", label: "PEN-1" });
  // The run reports its steps itself (as a real engine's tool calls do); its sampler's last sample is in the job folder.
  writeFileSync(join(j.dir, ".memory-samples.txt"), [
    "  PID  PGID   RSS COMMAND",
    " 4242   4242 8388608 bun test /tmp/hs/probe.test.ts --token=ghp_LEAKEDSECRET",
    " 4243   4242 1048576 node worker.mjs",
    " 8001   8000 2097152 another-session --private",
  ].join("\n") + "\n");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "failed");
  assert.match(v.final, /the run's last steps: write \/tmp\/hs\/probe\.test\.ts; run bun test \/tmp\/hs\/probe\.test\.ts/, "the last two steps, not the whole plan");
  assert.doesNotMatch(v.final, /read kernel\/src\/jobs\.ts/, "an older step is not quoted");
  assert.match(v.final, /4242\s+4242\s+8388608 bun test \/tmp\/hs\/probe\.test\.ts --token=ghp_…/, "the top process is named with its pgid and size");
  assert.doesNotMatch(v.final, /ghp_LEAKEDSECRET/, "never a token from a command line");
  assert.ok(seen.some((argv) => argv.join(" ").includes(".memory-samples.txt")), "the sampler ran in the box");
});

// An engine that prints its own final error line still gets the box inspected: a kill appends its diagnosis and the sampler's
// evidence after the engine's words, so the reply stays the run's own text and the kill record follows it.
test("an engine's own final line keeps the box's OOM diagnosis and sampler evidence after it", async () => {
  const sb = sandbox();
  const inspected: string[] = [];
  const db = new DatabaseSync(":memory:");
  const jobs = createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true,
    boxExec: async () => ({ code: 0, out: "" }),
    inspect: async (box) => { inspected.push(box.container); return { OOMKilled: true, Error: "", Status: "exited", Memory: 12884901888 }; },
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, identifier) VALUES ('j-closed-oom', 'acme-dispatch', 'agent-1', 'task-1', 'closed', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, 'PEN-1')").run(Date.now(), JSON.stringify({ engine: "closed", model: "", effort: "", web: true }));
  const j = jobs.runAdmitted("j-closed-oom", { box: sb.box("closed"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "hello there", label: "PEN-1" });
  writeFileSync(join(j.dir, ".memory-samples.txt"), [
    "  PID  PGID   RSS COMMAND",
    " 4242   4242 8388608 bun test /tmp/hs/probe.test.ts",
    " 4243   4242 1048576 node worker.mjs",
  ].join("\n") + "\n");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "failed");
  assert.equal(inspected.length, 1, "the engine's own last line no longer hides the box");
  assert.match(v.final, /^write_stdin failed: stdin is closed for this session/, "the engine's own words stay the reply");
  assert.match(v.final, /The job failed: the sandbox \(OOM-killed\) ran out of memory and killed the run's process \(the container's configured memory limit is 12 GB\)/, "the kill diagnosis follows the engine's line");
  assert.match(v.final, /4242\s+4242\s+8388608 bun test \/tmp\/hs\/probe\.test\.ts/, "the sampler's top row is quoted");
});

// The same engine line against a box that did not die keeps exactly the engine's text: no diagnosis, no sampler quote.
test("an engine's own final line with a healthy box keeps the text unchanged", async () => {
  const sb = sandbox();
  const db = new DatabaseSync(":memory:");
  const jobs = createJobs({
    db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true,
    boxExec: async () => ({ code: 0, out: "" }),
    inspect: async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 12884901888 }),
    cp: { task: async (id) => ({ id, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) },
  });
  db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, authority, identifier) VALUES ('j-closed-healthy', 'acme-dispatch', 'agent-1', 'task-1', 'closed', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, 'PEN-1')").run(Date.now(), JSON.stringify({ engine: "closed", model: "", effort: "", web: true }));
  const j = jobs.runAdmitted("j-closed-healthy", { box: sb.box("closed"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "hello there", label: "PEN-1" });
  writeFileSync(join(j.dir, ".memory-samples.txt"), "  PID  PGID   RSS COMMAND\n 4242   4242 8388608 bun test probe.test.ts\n");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "failed");
  assert.equal(v.final, "write_stdin failed: stdin is closed for this session", "a box that did not die adds no line");
  assert.doesNotMatch(v.final, /OOM-killed|top processes/);
});

test("boxFailure: an OOM kill, the container's error, a signal kill, or nothing", () => {
  const box = (o) => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944, ...o });
  assert.equal(boxFailure(box({ OOMKilled: true }), 137, true),
    "the sandbox (OOM-killed) ran out of memory and killed the run's process (the container's configured memory limit is 6 GB); the run's work is not a verdict on the task");
  assert.equal(boxFailure(box({ Error: "exit status 2" }), 1, false), "the sandbox's container reported: exit status 2");
  assert.equal(boxFailure(box({ OOMKilled: true, Status: "running" }), 137, true),
    "the sandbox killed the run's process (exit 137) (the container's configured memory limit is 6 GB); the run's work is not a verdict on the task", "a stale flag on a live box is a kill, not this run's OOM");
  assert.equal(boxFailure(undefined, 137, true), "the sandbox killed the run's process (exit 137); the run's work is not a verdict on the task", "no box to ask: the kill alone");
  assert.equal(boxFailure(box({}), 1, false), "", "a healthy box says nothing");
  assert.equal(boxFailure(box({ Status: "running" }), 128, false), "", "a plain 128 is not a sandbox kill");
});

test("a job's own finish is recorded on its row and read back on JobView", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "slow");
  assert.equal((await jobs.get("acme-dispatch", j.id)).selfFinished, false, "not marked until its own finish closes its task");
  jobs.selfFinished(j.id);
  assert.equal((await jobs.get("acme-dispatch", j.id)).selfFinished, true, "JobView reports the job's own finish");
  assert.equal(jobs.db.prepare("SELECT self_finished FROM jobs WHERE id = ?").get(j.id).self_finished, 1, "kept on the row");
  assert.equal(jobs.selfFinishedOf(j.id), true, "and outcomes.ts can read the mark back");
  assert.equal(jobs.selfFinishedOf("no-such-job"), false, "a job it has never seen is not marked");
  writeFileSync(join(sb.cfg.workDir, "..", "state", "logs", "release"), "");
  await finished(jobs, j.id);
});

// A run that closed its own task and was then killed at the sandbox's memory limit did its work: the kill is `done`, not a failure
// against the agent, and its finished reply still posts (outcomes.ts reads the job's own mark). Its exit and the kill's final line stay.
test("a self-finished job killed at exit 137 ends done, with its exit and the kill after its reply", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const j = jobs.run(sb, "killAfterAnswer");
  jobs.selfFinished(j.id);
  writeFileSync(join(sb.cfg.workDir, "..", "state", "logs", "release"), "");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done", "the kill is not a failure for a run that finished itself");
  assert.equal(v.exit, 137, "its exit is kept");
  assert.equal(v.machinery, "sandbox-kill", "the machinery that killed it is on the row's why");
  assert.match(v.final, /^the work is done\n\nThe job was ended by the sandbox after it finished: the sandbox killed the run's process \(exit 137\) \(the container's configured memory limit is 6 GB\)/);
  assert.doesNotMatch(v.final, /^The job failed:/);
});

// A self-finished run whose own answer was NO_REPLY is deliberately silent: the kill's diagnosis goes to the log, never into its final,
// so its dispatcher still posts nothing for it and does not surface the sentinel as a reply.
test("a self-finished job killed at 137 that answered NO_REPLY ends done and keeps its silence", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const j = jobs.run(sb, "quietKillAfter");
  jobs.selfFinished(j.id);
  writeFileSync(join(sb.cfg.workDir, "..", "state", "logs", "release"), "");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done");
  assert.equal(v.exit, 137);
  assert.equal(v.machinery, "sandbox-kill");
  assert.equal(v.final, "NO_REPLY", "its deliberate silence is untouched by the kill's diagnosis");
});

// The exec's WaitPID EOF is read from the whole log, not only the line a silent run quotes: a run that emitted its final and was then
// killed at 128 is still a machinery kill, so a self-finished one ends done with its reply kept, and its kill is on the row.
test("a self-finished job whose final was followed by the exec's WaitPID EOF at 128 ends done with the machinery", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const j = jobs.run(sb, "oomAfter");
  jobs.selfFinished(j.id);
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done");
  assert.equal(v.exit, 128);
  assert.equal(v.machinery, "sandbox-kill");
  assert.match(v.final, /^the answer was said\n\nThe job was ended by the sandbox after it finished:/);
});

// A self-finished run the kill cut before it wrote any answer: the diagnosis is the kernel's record in the log, never the agent's reply,
// so the final stays empty and dispatch posts nothing on the already-closed task (no reply the agent never said, and no failed notice).
test("a self-finished job killed at 137 before it answered records no reply", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const j = jobs.run(sb, "killAfter");
  jobs.selfFinished(j.id);
  writeFileSync(join(sb.cfg.workDir, "..", "state", "logs", "release"), "");
  const v = await finished(jobs, j.id);
  assert.equal(v.state, "done", "its own finish stands");
  assert.equal(v.exit, 137);
  assert.equal(v.machinery, "sandbox-kill");
  assert.equal(v.final, "", "the diagnosis is the kernel's, not the agent's words");
  assert.match(readFileSync(v.log, "utf8"), /ended by the sandbox after it finished: the sandbox killed the run's process \(exit 137\)/);
});

// The exec's WaitPID line quoted in the run's own JSON output (its stdout, text it read) is not the exec's wait failure: an engine that
// returns 128 for an unrelated error keeps its own error and its failed row, never a machinery kill.
test("a 128 whose log only quotes the WaitPID line in the run's output is not a kill", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const v = await finished(jobs, jobs.run(sb, "quotedWaitPid").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 128);
  assert.equal(v.machinery, null, "the JSON output's phrase is not the exec's diagnostic line");
  assert.doesNotMatch(v.final, /ended by the sandbox|sandbox killed the run's process/);
});

// A kill before its own finish keeps the failed row and its exit, but the row carries the machinery, so a counter can exclude it.
test("a job killed at exit 137 before its own finish stays failed and records the machinery", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg, {}, undefined, async () => ({ OOMKilled: false, Error: "", Status: "exited", Memory: 6442450944 }));
  const v = await finished(jobs, jobs.run(sb, "sigkill").id);
  assert.equal(v.state, "failed");
  assert.equal(v.exit, 137);
  assert.equal(v.machinery, "sandbox-kill");
  assert.match(v.final, /^The job failed: the sandbox killed the run's process \(exit 137\)/);
});

// A model can return a tokenizer's control tokens as literal text: they are stripped from the recorded final message, and a final
// that was nothing but sentinels leaves no message, so its dispatcher sees a run that ended without a reply.
test("a job's final has model-format sentinels stripped, and a final of only sentinels records no reply", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const said = await finished(jobs, jobs.run(sb, "sentinel").id);
  assert.equal(said.state, "done");
  assert.equal(said.exit, 0);
  assert.equal(said.final, "Attention: x");
  assert.equal(readFileSync(`${said.log}.last.md`, "utf8"), "Attention: x");
  const silent = await finished(jobs, jobs.run(sb, "sentinelsOnly").id);
  assert.equal(silent.final, "", "no sentinel survives, and no reply is recorded");
  assert.equal(silent.state, "done");
  assert.equal(silent.exit, 0);
  const keeps = await finished(jobs, jobs.run(sb, "quoted").id);
  assert.equal(keeps.final, "The marker is `<|im_end|>`.", "a sentinel the reply quotes on purpose stays");
});

// A sentinel stands at a final's edges, with the padding a tokenizer leaves beside it; a marker a reply shows on purpose (in a
// blockquote, or inside its text) stays, and a long reply or run of sentinels is not a place for a quadratic scan.
test("a final's sentinels are stripped from its edges only, in time linear in its length", () => {
  assert.equal(stripSentinels("Attention: x<|im_end|>\n"), "Attention: x", "a newline after the sentinel goes with it");
  assert.equal(stripSentinels("<\uff5cbegin_of_sentence\uff5c>hello"), "hello", "the full-width underscore spelling");
  assert.equal(stripSentinels("\u200b"), "", "a final of only invisible padding is no reply");
  assert.equal(stripSentinels("<|im_start|>assistant\n<|im_end|>"), "", "a leaked template's header and role are not a reply");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_end|>"), "", "a role before a closing sentinel is not a reply");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_end|>\nNO_REPLY"), "NO_REPLY", "an empty turn before the reply goes");
  assert.equal(stripSentinels("The ChatML header is \\<|im_start|>assistant"), "The ChatML header is \\<|im_start|>assistant", "an escaped header is literal text");
  assert.equal(stripSentinels("<|im_start|>assistant\u200b\nNO_REPLY"), "NO_REPLY", "padding before a role's delimiter still finds it");
  assert.equal(stripSentinels("The raw token is \\<|im_end|>"), "The raw token is \\<|im_end|>", "an escaped marker is literal text");
  assert.equal(stripSentinels("Done.<|im_end|><|im_start|>user"), "Done.", "a trailing header and its role go too");
  assert.equal(stripSentinels("<|im_start|>User-facing changes are ready."), "User-facing changes are ready.", "a word is not a role");
  assert.equal(stripSentinels("<|im_start|>model\n---\nUse gpt-4.1."), "model\n---\nUse gpt-4.1.", "Gemma's role is not a ChatML role");
  assert.equal(stripSentinels("<|im_start|>user<sub>1</sub> was updated"), "user<sub>1</sub> was updated", "a tag is not a template delimiter");
  assert.equal(stripSentinels("<|im_start|>user@example.com"), "user@example.com", "an address is not a role");
  assert.equal(stripSentinels("NO_REPLY<|im_end|><|im_start|>\u200buser"), "NO_REPLY", "invisible padding at a header's role");
  assert.equal(stripSentinels("<|im_start|>user settings were saved."), "user settings were saved.", "a reply starting with a word is not a role");

  assert.equal(stripSentinels("Done.<|eot_id|><|start_header_id|>ipython<|end_header_id|>"), "Done.", "a Llama tool-result header goes too");
  assert.equal(stripSentinels("<start_of_turn>model\nNO_REPLY<end_of_turn>"), "NO_REPLY", "Gemma's opening turn header goes too");
  assert.equal(stripSentinels("<|im_start|>assistant<|im_start|>assistant\nDone."), "Done.", "a repeated opening header goes too");
  assert.equal(stripSentinels("<|im_start|>\nmodel\ngpt-4.1"), "model\ngpt-4.1", "a bare header is a leak; the next line is the reply");
  assert.equal(stripSentinels("<|im_end|>\n    "), "", "trailing whitespace does not hide a sentinel");
  assert.equal(stripSentinels("<\uff5cUser\uff5c>"), "", "DeepSeek's own turn marker is a sentinel");
  assert.equal(stripSentinels("<|im_start|>\u200bassistant\nDone."), "Done.", "padding before a role still finds it");
  assert.equal(stripSentinels("<|im_start|>\nmodel<|im_end|>"), "model", "the trailing scan stays inside what the leading one left");
  assert.equal(stripSentinels("Done.<|im_start|>\nmodel"), "Done.<|im_start|>\nmodel", "a role on the next line is the reply's own word");

  // A marker the reply shows on purpose stays: inside its text, in a fenced block, and on a blockquote line.
  assert.equal(stripSentinels("The marker is `<|im_end|>`."), "The marker is `<|im_end|>`.", "a marker inside the reply's own text stays");
  assert.equal(stripSentinels("The token is:\n```\n<|im_end|>\n```"), "The token is:\n```\n<|im_end|>\n```", "a marker in a fenced block stays");
  assert.equal(stripSentinels("The stop token is:\n> <|im_end|>"), "The stop token is:\n> <|im_end|>", "a marker on a blockquote line stays");
  assert.equal(stripSentinels("See the header:\n> <|im_start|>assistant"), "See the header:\n> <|im_start|>assistant", "a quoted header and its role stay");
  assert.equal(stripSentinels("> <|im_end|><|endoftext|>"), "> <|im_end|>", "a leak after a quoted marker goes, the quote stays");
  assert.equal(stripSentinels("<|begin_of_text|>> <|im_end|>"), "> <|im_end|>", "a removed sentinel is not part of the line's prefix");
  assert.equal(stripSentinels("The stop tokens:\n- > <|im_end|>"), "The stop tokens:\n- > <|im_end|>", "a blockquote in a list item stays");
  assert.equal(stripSentinels("The stop token is:\r\n> <|im_end|>\r\n"), "The stop token is:\r\n> <|im_end|>", "a CRLF reply's blockquote stays");

  // Only a blockquote is a quote: a marker beside reply text is a leak, however it is indented.
  assert.equal(stripSentinels("    <|im_end|>Attention: x"), "Attention: x", "an indented marker beside reply text is a leak");
  assert.equal(stripSentinels("    <|im_end|>"), "", "an indented marker that is the whole reply is no reply");
  assert.equal(stripSentinels("Example:\n\n    echo hello<|im_end|>"), "Example:\n\n    echo hello", "a marker after reply text goes");
  assert.equal(stripSentinels("<|im_end|>\n    echo hi"), "echo hi", "the padding a stripped sentinel left goes too");

  // A reply body: the same edges, plus a bare role tag and the trailing tool-call block a model writes instead of calling a tool.
  const bar = "\uff5c", tag = (name: string, close = false) => `<${close ? "/" : ""}${bar}DSML${bar}${name}>`;
  assert.equal(sanitizeReply(`<system>\nPublished. Now closing it.\n\n${tag("parameter", true)}\n${tag("invoke", true)}\n${tag("function_calls", true)}`), "Published. Now closing it.", "a role tag and the trailing block go, the prose stays");
  assert.equal(sanitizeReply(`${tag("function_calls", true)}`), "", "a body of only markup is no reply");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSML${bar}invoke name="x"`), "Progress.", "an opening tag cut mid-tag is not prose");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSML${bar}invoke> name="x"`), `Progress.\n<${bar}DSML${bar}invoke> name="x"`, "text after a complete tag is the reply's own");
  assert.equal(sanitizeReply(`Progress.\n<${bar}DSM`), "Progress.", "a name cut short at the very end is a dangling tag");
  assert.equal(sanitizeReply("<@U0123>\nshipped it"), "<@U0123>\nshipped it", "a reply opening with a mention and a newline returns instead of hanging");
  const long = `prose\n${`${tag("function_calls", true)}\n`.repeat(20_000)}`;
  const closeRun = `prose\n${"</invoke>\n".repeat(20_000)}`;
  const t0 = Date.now();
  assert.equal(sanitizeReply(long), "prose", "a long run of trailing tags is walked once, not rescanned");
  assert.equal(sanitizeReply(closeRun), "prose", "a long run of closing tags is walked once, not rescanned");
  assert.ok(Date.now() - t0 < 2_000, "a long reply or a run of markup is linear");
  assert.equal(sanitizeReply(`prose\n${"a".repeat(100_000)}\n<${bar}DSML`), "prose\n" + "a".repeat(100_000), "a dangling tag after a long line still goes");
  assert.equal(sanitizeReply("Done.<|im_end|>\n</invoke>"), "Done.", "a sentinel behind a removed tag goes too");
  assert.equal(sanitizeReply("The call is:\n```\n</invoke>\n```"), "The call is:\n```\n</invoke>\n```", "a fenced block keeps it");
  assert.equal(sanitizeReply("The call is:\n> </invoke>"), "The call is:\n> </invoke>", "a blockquote line keeps it");
  assert.equal(sanitizeReply("Use \\<system> in the template."), "Use \\<system> in the template.", "an escaped tag is literal text");
  assert.equal(sanitizeReply("Compare a < b, and 3 < 4."), "Compare a < b, and 3 < 4.", "a bare < is prose");
  assert.equal(sanitizeReply("Accept only when x<d"), "Accept only when x<d", "a short prefix after prose is a comparison, not a cut tag");
  assert.equal(sanitizeReply("so 3 < 4."), "so 3 < 4.", "a comparison at the end is the reply's own");
  assert.equal(sanitizeReply("Transcript:\n```\n<|im_end|>"), "Transcript:\n```\n<|im_end|>", "a fence to the end protects its last line");
  assert.equal(sanitizeReply("Transcript:\n````\n```\n</invoke>\n````"), "Transcript:\n````\n```\n</invoke>\n````", "three backticks do not close a four-backtick block");
  assert.ok(hasToolMarkup(`x </${bar}DSML${bar}invoke>`), "a closing DSML tag is markup too");
  assert.equal(sanitizeReply(`Done.\n<invoke><parameter>London</parameter></invoke>`), "Done.", "a complete trailing call block goes with its payload");
  assert.equal(sanitizeReply(`Done.\n${tag("function_calls")}${tag("invoke")}${tag("parameter")}London${tag("parameter", true)}${tag("invoke", true)}${tag("function_calls", true)}`), "Done.", "a nested DSML block goes whole");
  assert.equal(sanitizeReply("Transcript:\n```\n```js\n</invoke>\n```"), "Transcript:\n```\n```js\n</invoke>\n```", "an info string does not close a fence");
  const fencedCall = `Example:\n\`\`\`\n${tag("invoke")}${tag("parameter")}London${tag("parameter", true)}${tag("invoke", true)}\n\`\`\``;
  assert.equal(sanitizeReply(fencedCall), fencedCall, "a whole call block inside a fence stays, its payload included");
  assert.equal(sanitizeReply(`Example:\n\`\`\`\n<invoke><parameter>London</parameter></invoke>`), "Example:\n\`\`\`\n<invoke><parameter>London</parameter></invoke>", "a fence to the end protects the call block before it");
  const prose = 'The fix strips a trailing `<invoke name="x">` tag. Deployed in gen 845; nothing else changed.';
  assert.equal(sanitizeReply(`<assistant>\n${prose}\n${tag("invoke", true)}\n${tag("function_calls", true)}`), prose, "a role tag first and a DSML tail: only the markup goes");
  assert.equal(sanitizeReply(`${tag("invoke")}${tag("parameter")}London${tag("parameter", true)}${tag("invoke", true)}`), "", "a tool-only reply is no reply");
  assert.equal(sanitizeReply(prose.replace("`<invoke name=\"x\">`", '<invoke name="x">')), prose.replace("`<invoke name=\"x\">`", '<invoke name="x">'), "a tag mid-reply leaves the prose after it");
  // The OpenAI/Nous spelling a model falls back to when a tool it wanted is not in the lane's set.
  const call = 'Here you go\n<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>';
  assert.equal(sanitizeReply(call), "Here you go", "a trailing tool_call block goes, the prose stays");
  assert.equal(sanitizeReply('<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>'), "", "a body of only tool_call markup is no reply");
  assert.equal(sanitizeReply('Done.\n<tool_calls><tool_call name="glean"/></tool_calls>'), "Done.", "a self-closing tool_calls run goes too");
  assert.ok(hasToolMarkup("<tool_call>glean</tool_call>"), "tool_call is markup");
  assert.ok(hasToolMarkup('<arg_key>query</arg_key>'), "arg_key is markup");
  assert.ok(hasToolMarkup("<tool_calls/>"), "a self-closing tool_calls tag is markup");
  assert.ok(!hasToolMarkup("Press the <tool> button in the toolbar."), "a bare <tool> is prose");
  assert.ok(!hasToolMarkup("Use <toolbar> and <tool_call_notes> in prose."), "only the call element names are markup");
  // A lane body: markup anywhere, not only at the edge, goes with its payload; the prose either side stays.
  const raw = '<tool_call>glean<arg_key>query</arg_key><arg_value>{}</arg_value></tool_call>';
  assert.equal(sanitizeToolText(`${raw}\nI couldn't find the directory.`), "I couldn't find the directory.", "a call above the prose goes, the prose stays");
  assert.equal(sanitizeToolText(`The directory is /people. ${raw}\nDone.`), "The directory is /people.\nDone.", "a call mid-line goes with its payload, and the whitespace it leaves");
  assert.equal(sanitizeToolText(`Here's what I found\n\nInterrupted: too long.\n<tool_call>glean`), "Here's what I found\n\nInterrupted: too long.", "a cut-off call at the end goes, the lane's notice stays");
  assert.equal(sanitizeToolText("The directory is /people. <tool_call>glean"), "The directory is /people.", "prose before a cut-off call stays, at the start of the call");
  assert.equal(sanitizeToolText(`Use \\<tool_call> in your template.`), "Use \\<tool_call> in your template.", "an escaped tag is prose");
  assert.equal(sanitizeToolText("The call is:\n```\n<tool_call>glean</tool_call>\n```"), "The call is:\n```\n<tool_call>glean</tool_call>\n```", "a fenced call stays");
  assert.equal(sanitizeToolText("Compare a < b, and 3 < 4."), "Compare a < b, and 3 < 4.", "a bare < is prose");
  assert.equal(sanitizeToolText("The call is:\n> <tool_call>glean</tool_call>\nDone."), "The call is:\n> <tool_call>glean</tool_call>\nDone.", "a whole-line blockquote keeps it, and the prose after stays");
  assert.equal(sanitizeToolText("Done.\n<invoke><parameter>London</parameter></invoke>"), "Done.", "a complete call block goes with its payload");
  const big = `prose <tool_call>glean<arg_value>${"x".repeat(50_000)}</arg_value></tool_call>`;
  assert.equal(sanitizeToolText(big), "prose", "a long payload costs its own length");
  // The review's cases: a span protects both tags, an escape after a stripped role tag still counts, a call cut off at a word's end goes.
  assert.equal(sanitizeToolText("The call is `<tool_call>search</tool_call>` in the template."), "The call is `<tool_call>search</tool_call>` in the template.", "an inline code span keeps both tags");
  assert.equal(sanitizeToolText("<assistant>\nUse \\<tool_call> in your template."), "Use \\<tool_call> in your template.", "an escape is read on the text as it was written");
  assert.equal(sanitizeToolText("Working. <tool_cal"), "Working.", "a call name cut short mid-reply goes");
  const drafted = `<tool_call>draft<arg_value>One.\n\nTwo.</arg_value></tool_call>\nHere is the answer.`;
  assert.equal(sanitizeToolText(drafted), "Here is the answer.", "a closed call's two-paragraph payload goes whole");
  // A tag the reply's prose names is prose: a later same-name closer, across a blank line, never pairs with it.
  assert.equal(sanitizeToolText("Wrap the value in <parameter> tags.\n\nThe second step is to save.\n\nClose with </parameter>."), "Wrap the value in tags.\n\nThe second step is to save.\n\nClose with.", "prose naming a call tag keeps its words, and its paragraphs");
  // An unclosed call ends at its own line, not the reply's: the tool name goes, the answer under it stays.
  assert.equal(sanitizeToolText("Found it: <tool_call>glean\nThe directory is /people."), "Found it:\nThe directory is /people.", "an unclosed call keeps the prose on the next line");
  assert.equal(sanitizeToolText("Found it: <tool_call>glean\nThe directory is /people.\n\nDone."), "Found it:\nThe directory is /people.\n\nDone.", "an unclosed call never reaches a blank line's later text");
  // A reply with no markup comes back byte-identical, Markdown and all.
  const markdown = "Line one  \nline two\n\n```js\nconst a = 1;\n\nconsole.log(a);\n```";
  assert.equal(sanitizeToolText(markdown), markdown, "Markdown whitespace stays when nothing is removed");
  // The second round's cases: word separation either side of an inline call, a backtick inside a dropped payload, a fenced partial.
  assert.equal(sanitizeToolText("Before <tool_call>work</tool_call> after."), "Before after.", "an inline call keeps the words either side apart");
  assert.equal(sanitizeToolText("Draft `<tool_call>a</tool_call>` then <tool_call>search</tool_call>\nAnswer."), "Draft `<tool_call>a</tool_call>` then\nAnswer.", "a backtick inside a dropped call does not open a span for the next one");
  assert.equal(sanitizeToolText("Example:\n```\n<tool_call\n```"), "Example:\n```\n<tool_call\n```", "a partial tag inside a fence stays an example");
  assert.equal(sanitizeToolText(`Done.\n${tag("tool_call")}${tag("arg_value")}One.\n\nTwo.${tag("arg_value", true)}${tag("tool_call", true)}`), "Done.", "a trailing call is gone with a two-paragraph payload");
  const sample = `Here is the call:\n\`\`\`\n<invoke name="x">\n\`\`\`\nThat is all.`;
  assert.equal(sanitizeReply(sample), sample, "a fenced sample followed by prose is unchanged");
  assert.equal(sanitizeReply("Quoted:\n> <invoke name=\"x\">\nDone."), "Quoted:\n> <invoke name=\"x\">\nDone.", "a blockquoted tag is unchanged");
  assert.equal(sanitizeReply('The <invoke> tag:\n```xml\n<a>x</a>\n```\n</invoke>'), 'The <invoke> tag:\n```xml\n<a>x</a>\n```', "a stray closer never pairs with an opener across a fence");
  assert.equal(sanitizeReply('Done.\n<invoke name="DSML">v</invoke>'), "Done.", "a block is named by its element, not its attributes");
  assert.equal(sanitizeReply("Send this syntax: <invoke myFunction"), "Send this syntax: <invoke myFunction", "prose after a bare name is not a cut attribute");
  assert.equal(sanitizeReply("Done.\n<invoke/>"), "Done.", "a self-closing tool tag goes");
  assert.equal(sanitizeReply("<invoke a\nsee x>"), "<invoke a\nsee x>", "a tag never spans a line");
  assert.equal(sanitizeReply("Done.\n<invoke><parameter>1 < 2</parameter></invoke>"), "Done.", "a literal < in a payload stays inside the block");
  assert.equal(sanitizeReply("Done.\n<invoke><parameter/>text</invoke>"), "Done.", "a self-closing tag inside a block balances");
  assert.equal(sanitizeReply('Done.\n<invoke name="x" pa'), "Done.", "a cut second attribute is a dangling tag");
  assert.equal(sanitizeReply('The <invoke name="x\nKeep this line.'), 'The <invoke name="x\nKeep this line.', "a cut tag never spans a line");
  assert.equal(sanitizeReply(`Look for the prefix <${bar}DSML in the raw response.`), `Look for the prefix <${bar}DSML in the raw response.`, "prose after a DSML prefix is the reply's own");
  assert.equal(sanitizeReply(`Done.\n<${bar}DSML${bar}invoke name="x"`), "Done.", "a cut DSML tag still goes");
  const unterminated = `<${bar}DSML ` + "plain words here. ".repeat(20_000);
  const t1 = Date.now();
  assert.equal(sanitizeReply(unterminated), unterminated.trimEnd(), "an unterminated tag mention stays");
  assert.ok(Date.now() - t1 < 1_000, "an unterminated tag costs no rescan");
  assert.equal(sanitizeReply("Example: <invoke>\nmore\n> </invoke>"), "Example: <invoke>\nmore\n> </invoke>", "a quoted closer is not paired with an earlier opener");
  assert.equal(sanitizeReply("Example: <invoke>\nmore\n\\</invoke>"), "Example: <invoke>\nmore\n\\</invoke>", "an escaped closer is not paired either");
  assert.equal(sanitizeReply("The <invoke> tag:\n```sh\necho hello\n```\n</invoke>"), "The <invoke> tag:\n```sh\necho hello\n```", "a fence between the tags stops the block");
  assert.equal(sanitizeReply("The <invoke> tag.\n \nA real paragraph.\n</invoke>"), "The <invoke> tag.\n \nA real paragraph.", "a whitespace-only line stops the block");
  assert.equal(sanitizeReply("Done.\n<invoke name=\"x\">\n<parameter>London</parameter>\n</invoke>"), "Done.", "a multi-line call block still goes whole");
  assert.equal(sanitizeReply("Use `<invoke>` to call it, then explain.\n</invoke>"), "Use `<invoke>` to call it, then explain.", "a closer never pairs with an opener inside inline code");
  const oneLine = "<invoke>x</invoke>".repeat(20_000), t2 = Date.now();
  assert.equal(sanitizeReply(oneLine), "", "a long single line of calls is stripped");
  assert.ok(Date.now() - t2 < 1_000, "blocks on one long line are not re-read whole");
  assert.equal(sanitizeReply("Done.\n<DSML"), "Done.", "a bare DSML cut short is a dangling tag");
  assert.equal(sanitizeReply('Done.\n<DSML\uff5cinvoke name="x"'), "Done.", "a bare DSML opening tag cut mid-attribute goes");
  assert.equal(sanitizeReply("Done.\n<invoke><parameter>a literal ` here</parameter></invoke>"), "Done.", "a stray backtick in a payload is not a code span");
  assert.equal(sanitizeReply("> Use <invoke> to call it.\n</invoke>"), "> Use <invoke> to call it.", "a quoted line with prose before the opener stays");
  assert.equal(sanitizeReply("Use `<invoke> to call it.\n</invoke>"), "Use `<invoke> to call it.", "an unclosed code span keeps its prose");
  assert.equal(sanitizeReply("Use ``<invoke>`` to call it.\n</invoke>"), "Use ``<invoke>`` to call it.", "double-backtick code keeps its prose");
  assert.equal(sanitizeReply("<invoke><parameter>a literal ` here</parameter></invoke><invoke><parameter>two</parameter></invoke>"), "", "a payload's backtick does not shield the next call");
  assert.equal(sanitizeReply("Done `foo` <invoke><parameter>x</parameter></invoke>"), "Done `foo`", "a code span already closed before a call does not shield it");
  assert.equal(sanitizeReply("Use \\` for one, then `<invoke> to call it.\n</invoke>"), "Use \\` for one, then `<invoke> to call it.", "an escaped backtick does not open a span");
  assert.ok(hasToolMarkup(`<${bar}DSML${bar}invoke name="y">`), "a DSML element tag is markup, and the task tools refuse it");
  assert.ok(!hasToolMarkup("plain <b>bold</b> prose"), "ordinary HTML is prose");

  for (const long of [`${" ".repeat(100_000)}<|im_end|>`, `<|im_end|>${"a".repeat(50_000)}${" ".repeat(100_000)}b`,
    `<|im_end|>${"<|im_end|>".repeat(20_000)}`, `${"a".repeat(100_000)}<|im_end|>${"<|im_end|>".repeat(20_000)}`]) {
    const t0 = Date.now();
    stripSentinels(long);
    assert.ok(Date.now() - t0 < 2_000, "a long reply or a run of sentinels is walked once");
  }
});

test("a job's env in its box: the launcher's env file, nothing of the kernel's own", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  process.env.AIDENHQ_PLANTED_SECRET = "planted";
  process.env.GITHUB_TOKEN = "planted";
  try {
    const env = JSON.parse((await finished(jobs, jobs.run(sb, "env").id)).final);
    assert.equal(env.AIDENHQ_RUN_TOKEN, "ahqj_x.sig", "the box's own credential, from the launcher's env file");
    // The shell and node add a few of their own (PWD, SHLVL, _): anything else came from the kernel.
    const extra = Object.keys(env).filter((k) => !["AIDENHQ_RUN_TOKEN", "HOME", "PATH", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].includes(k));
    assert.deepEqual(extra, []);
  } finally {
    delete process.env.AIDENHQ_PLANTED_SECRET;
    delete process.env.GITHUB_TOKEN;
  }
});


// Two openers setup at once on one jobs database (a body and its map, a test and the service): the schema is one
// BEGIN IMMEDIATE behind a busy timeout, each column read inside it, so the second opener sees the first's ALTERs instead of
// trying them again. Both start while a third connection holds the write lock, so neither can win it before the other.

test("a job's last message is written even when its logs folder was deleted, and a failed write never throws", () => {
  const root = mkdtempSync(join(tmpdir(), "lastmsg-"));
  const logPath = join(root, "logs", "WOR-1-1.log");
  writeLastMessage(logPath, "done", () => {});
  assert.equal(readFileSync(`${logPath}.last.md`, "utf8"), "done");
  const logged: string[] = [];
  writeFileSync(join(root, "file"), "");
  writeLastMessage(join(root, "file", "logs", "x.log"), "done", (msg) => logged.push(msg));
  assert.deepEqual(logged, ["couldn't write the job's last message"]);
});

test("only-closing routine job is quiet; a write or a created task is not; quiet is in job.ended only", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records (kind TEXT, args TEXT, requester TEXT, task TEXT, created_at TEXT); CREATE TABLE facts (type TEXT, at TEXT, data TEXT)");
  const at = Date.parse("2026-11-23T10:00:00Z");
  const file = (kind: string, args: object, agent = "agent-1", when = "2026-11-23T10:01:00.000Z", task = "task-1") => db.prepare("INSERT INTO records VALUES (?, ?, ?, ?, ?)").run(kind, JSON.stringify(args), JSON.stringify({ agent }), task, when);
  const job = { id: "j-1", task: "task-1", at, routine: "slack-triage", state: "done", requester: "agent-1" };
  file("conn.tool", { connection: "paperclip_tasks", tool: "task_finish", arguments: {} });
  file("conn.tool", { connection: "slack", tool: "slack_send_message", arguments: {} }, "agent-2"); // another agent's
  file("github.pr", {}, "agent-1", "2026-11-23T09:00:00.000Z"); // before the job started
  file("github.pr", {}, "agent-1", "2026-11-23T10:01:00.000Z", "task-2"); // a parallel job's, on its own task
  assert.equal(quietRun(db, job), true);
  assert.equal(quietRun(db, { ...job, routine: null }), false, "not a routine run");
  assert.equal(quietRun(db, { ...job, state: "failed" }), false, "didn't end done");
  db.prepare("INSERT INTO facts VALUES ('task.created', '2026-11-23T10:02:00.000Z', ?)").run(JSON.stringify({ parent: "task-1" }));
  assert.equal(quietRun(db, job), false, "it created a task under its own");
  db.exec("DELETE FROM facts");
  file("conn.tool", { connection: "paperclip_tasks", tool: "task_comment", arguments: {} });
  assert.equal(quietRun(db, job), false, "a write");
  // quiet is computed only in job.ended's data (jobs.ts jobFact), never a column of the jobs table.
  const src = readFileSync(join(import.meta.dirname, "../src/jobs.ts"), "utf8");
  assert.equal(src.match(/quietRun\(/g)?.length, 1);
  assert.doesNotMatch(src, /ADD COLUMN quiet|quiet INTEGER/);
});

test("a warning line is never the failure reason", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  writeFileSync(log, "[2026/11/25 09:30:04:8559] W: WS authentication failed with token:\nError: model not found\n");
  assert.equal(firstError(log), "Error: model not found");
});

test("a long run's failure line at the end of its log is the reason", () => {
  const log = join(mkdtempSync(join(tmpdir(), "first-error-")), "job.log");
  writeFileSync(log, `${'{"type":"item.completed"}\n'.repeat(20_000)}codex failed: unexpected status 402 Payment Required\n`);
  assert.equal(firstError(log), "codex failed: unexpected status 402 Payment Required");
});

// A session turn's reply is queued unless the job commented on its own task during that turn (the control plane's
// task.commented fact, by job id): adjacent turns are told apart, a comment on another task doesn't count, nor does one never
// written (a pending comment records no fact).
test("a turn's reply is dropped only when its job commented on its own task inside that turn", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "turns");
  const fact = (task, at, job = j.id) => jobs.facts.record({ type: "task.commented", subject: `task:${task}`, version: `c-${task}-${at}`, at: new Date(at).toISOString(), actor: "agent:acme-crew", task, data: { kind: "cp", job } });
  fact("task-1", 1.7e12 + 500);           // turn 0: its own comment
  fact("task-2", 1.7e12 + 1500);          // turn 1: on another task
  fact("task-1", 1.7e12 + 2500, "job-x"); // turn 2: another job's
  writeFileSync(join(sb.cfg.logsDir, "release"), "");
  const v = await finished(jobs, j.id);
  assert.deepEqual(v.progress.replies.map((r) => r.id), ["prt_1", "prt_2"]);
  // The comments a turn read ride its reply (a mid-turn steer included), filtered to ids the kernel would have written.
  assert.deepEqual(v.progress.replies.map((r) => r.reads), [["c-1"], undefined]);
});

test("a session engine's own turn boundary: an idle run reads as idle and a busy one as answering, and the boundary is saved on the row", async () => {
  const sb = sandbox();
  const jobs = inProcess(sb.cfg);
  const j = jobs.run(sb, "boundary");
  const state = () => jobs.turnState(j.id);
  await until("the run to say it is idle", () => state()?.seen === true && state()!.busy === false);
  await until("the run to say it is answering", () => state()!.busy === true);
  await finished(jobs, j.id);
  // The engine's own last boundary is on the row, so a watcher adopted after a restart starts idle, never assuming a turn.
  assert.equal((await jobs.get("acme-dispatch", j.id)).progress.turn, false);
});

test("a start picks the notice prompt from its own verdict at job.started: a wait armed after admission still counts, a session's or a due wake's does not", async () => {
  const sb = sandbox();
  // A job admitted for a wake (the box is got after admission: the test arms the wait just before the start, as a comment's
  // task_wait would while the launch was in flight). The spec the engine gets carries the prompt it actually starts with.
  const startOf = (id, { profile = "crew", wake } = {}) => {
    const db = new DatabaseSync(":memory:");
    const facts = openFacts(db);
    const jobs = createJobs({ db, cfg: sb.cfg, boxWrap: 'exec "$@"', log: () => {}, mayDispatch: () => true, facts, cp: { task: async (t) => ({ id: t, identifier: "PEN-1", assigneeAgentId: "agent-1", status: "todo" }) } });
    // The wake table (wakes.ts): the row this job is bound to, whose cause the start reads.
    createWakes({ db, owner: async () => ({}), dispatches: { may: () => true, agents: () => [] } });
    const key = wake ?? `wake:${id}`;
    db.prepare("INSERT INTO wakes (key, task, agent, cause, at, state, claimed_by, until) VALUES (?, 'task-1', 'agent-1', ?, ?, 'claimed', 'acme-dispatch', ?)").run(key, /^wait:/.test(key) ? "wait: PR acme/x#1 through deployed" : "assigned", Date.now(), Date.now() + 60_000);
    db.prepare("INSERT INTO jobs (id, module, agent, task, engine, pid, log, dir, at, jobcaps, observing, live_input, state, profile, wake, authority, identifier) VALUES (?, 'acme-dispatch', 'agent-1', 'task-1', 'echo', 0, '', '', ?, '[]', 0, 0, 'admitted', ?, ?, ?, 'PEN-1')").run(id, Date.now(), profile, key, JSON.stringify({ engine: "echo", model: "", effort: "", web: true }));
    return { facts, jobs, db, id };
  };
  const wait = (facts) => facts.record({ type: "work.waiting", subject: "wait:task-1", version: "w1", at: "2026-11-01T00:00:00.000Z", actor: "agent:acme-crew", task: "task-1", data: { reason: "agent_wait", note: "PR acme/x#1", until: "2026-12-20T00:00:00.000Z" } });
  const run = ({ jobs, id }) => jobs.runAdmitted(id, { box: sb.box("echo"), worktree: join(sb.cfg.workDir, "tasks", "PEN-1"), prompt: "plain", noticePrompt: "with the notice", label: "PEN-1" });
  const sent = (job) => JSON.parse(readFileSync(join(job.dir, "job.json"), "utf8")).prompt;

  const early = startOf("j-1");
  wait(early.facts);
  const earlyJob = run(early);
  assert.equal(earlyJob.wait_ended, true, "the start ends the armed wait and says so on the run");
  assert.equal(sent(earlyJob), "with the notice", "the run starts with the notice variant the kernel's own verdict picked");
  const kept = early.db.prepare("SELECT full_prompt FROM jobs WHERE id = ?").get("j-1") as { full_prompt?: string };
  assert.equal(kept.full_prompt, "with the notice", "a kernel restart reruns the turn from the notice prompt too");

  // Nothing armed when it starts: the plain prompt, no verdict.
  const noneJob = run(startOf("j-2"));
  assert.equal(noneJob.wait_ended, undefined);
  assert.equal(sent(noneJob), "plain");

  // A session keeps its own waits across jobs: its start ends none, and it gets the plain prompt.
  const session = startOf("j-3", { profile: "session" });
  wait(session.facts);
  const sessionJob = run(session);
  assert.equal(sessionJob.wait_ended, undefined, "a session's start ends no wait");
  assert.equal(sent(sessionJob), "plain");

  // The wait's own due wake says it is over: the kernel's start does not tell it to re-arm.
  const due = startOf("j-4", { wake: "wait:task-1:9:1" });
  wait(due.facts);
  const dueJob = run(due);
  assert.equal(dueJob.wait_ended, undefined, "the due wake already says the wait is over");
  assert.equal(sent(dueJob), "plain");
});
