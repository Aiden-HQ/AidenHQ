// Release updates (docs/design/release-updates.md), end to end on local repositories standing in for GitHub: the distro, kernel
// and modules repos under <base>/Aiden-HQ/, an instance repo with a bare origin (codehost-local's, as setup makes it), a product
// checkout. The published asset and the workflow run are a fake download; the kernel's record is a fake whose state the test
// sets (the planner and the apply executor have their own tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, gitOwn, ownCredentials, readState, runCheck } from "../src/updates.ts";
import { testGit as git } from "./git.ts";
import { DAY, NIGHT, world, kernelSide } from "./updates-world.ts";

test("a failed record: the owner is told why, the night doesn't file it again, Update now does", async () => {
  const w = world();
  const lines = [], filed = [];
  const u = kernelSide(w, { lines, filed, now: NIGHT });
  await u.tick();
  w.records[filed[0].record] = { state: "failed", outcome: { text: "**Landed, but the apply failed** (exit-code)\nlog" } };
  await u.tick();
  assert.equal(readState(w.d.dir).last.outcome, "failed");
  // A killed install claims nothing: still on the release it ran, nothing in flight, the release recorded as failed, one notice.
  const st = readState(w.d.dir);
  assert.deepEqual([st.current.name, st.flight, st.failed], ["2026.11.2", undefined, ["2026.11.3"]]);
  await u.tick();
  assert.equal(lines.filter((l) => /didn't install/.test(l.text)).length, 1);
  assert.ok(lines.some((l) => /2026\.11\.3 didn't install: \*\*Landed, but the apply failed\*\* \(exit-code\)\. This server stays on 2026\.11\.2: a failed apply puts the host back on it and holds it there.*The night won't file it again/.test(l.text)));
  u.checkNow();
  await u.tick();
  assert.equal(filed.length, 1, "the night skips it");
  assert.throws(() => u.requestNow("2026.11.9", "account:a1"), /isn't the one available/);
  assert.match(u.requestNow("2026.11.3", "account:a1"), /Filing 2026\.11\.3 now/);
  await u.tick();
  assert.deepEqual([filed.length, filed[1].by], [2, "account:a1"], "Update now files it");
});

test("a failed record names what runs, not the followed pin, when the ledger's newest good generation differs", async () => {
  const w = world();
  // The pin is 2026.11.2, but a pin that never landed left the host on generation 6's product: the event must name that, not the pin.
  const running = "b".repeat(40);
  mkdirSync(join(w.d.generations!, ".."), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 6, at: "2026-11-17T08:00:00Z", product: running, instance: "c".repeat(40), health: "good" })}\n`);
  const lines = [], filed = [];
  const u = kernelSide(w, { lines, filed, now: NIGHT });
  await u.tick();
  w.records[filed[0].record] = { state: "failed", outcome: { text: "a release image failed to pull" } };
  await u.tick();
  const text = lines.find((l) => /didn't install/.test(l.text))?.text ?? "";
  assert.match(text, /This server stays on generation 6 \(product bbbbbbbbbbbb\): a failed apply puts the host back on it/);
  assert.doesNotMatch(text, /stays on 2026\.11\.2:/);
});

test("a failed record reads the ledger at failure time, so a rollback since the last pass is what the event names", async () => {
  const w = world();
  const first = "b".repeat(40), rolled = "d".repeat(40);
  mkdirSync(join(w.d.generations!, ".."), { recursive: true });
  const row = (n: number, product: string) => `${JSON.stringify({ n, at: "2026-11-17T08:00:00Z", product, instance: "c".repeat(40), health: "good" })}\n`;
  writeFileSync(w.d.generations!, row(6, first));
  const lines = [], filed = [];
  const u = kernelSide(w, { lines, filed, now: NIGHT });
  await u.tick();
  // The flight is in review; the host then rolls back to an older generation before the record ends.
  writeFileSync(w.d.generations!, row(6, first) + row(7, rolled));
  w.records[filed[0].record] = { state: "failed", outcome: { text: "a release image failed to pull" } };
  await u.tick();
  const text = lines.find((l) => /didn't install/.test(l.text))?.text ?? "";
  assert.match(text, /This server stays on generation 7 \(product dddddddddddd\)/);
  assert.doesNotMatch(text, /generation 6|stays on 2026\.11\.2:/);
});

test("a release the host's own check prepared is filed at the next poll, and installed as soon as its record ends", async () => {
  const w = world();
  const filed = [];
  const u = kernelSide(w, { filed, now: DAY });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" });
  assert.equal(readState(w.d.dir).ready?.release, "2026.11.3");
  await u.poll();
  assert.equal(filed.length, 1);
  await u.poll();
  assert.equal(readState(w.d.dir).last, undefined, "a record still in review is left alone");
  w.records[filed[0].record] = { state: "done" };
  await u.poll();
  assert.equal(readState(w.d.dir).last?.outcome, "installed");
});

test("Update now on a release the host's check already prepared files it at once, without a check or a refusal", async () => {
  const w = world();
  const lines = [], filed = [];
  const u = kernelSide(w, { lines, filed, now: DAY });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" });
  assert.match(u.requestNow("2026.11.3", "account:a1"), /Filing 2026\.11\.3 now/);
  await u.tick();
  assert.equal(filed.length, 1);
  assert.equal(readState(w.d.dir).error, undefined);
  assert.equal(lines.filter((l) => /didn't start/.test(l.text)).length, 0);
});

test("a filing that failed on the way (the control plane restarting) is tried again within seconds, without telling the owner", async () => {
  const w = world();
  const lines = [], filed = [], closed = [];
  const u = kernelSide(w, { lines, filed, closed, now: DAY, failFile: 1 });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" });
  await u.poll();
  assert.deepEqual(closed, [], "a transient failure leaves the task open");
  await u.poll();
  assert.equal(filed.length, 0, "not again before its wait");
  u.wait(5_000);
  await u.poll();
  assert.equal(filed.length, 1);
  assert.equal(lines.filter((l) => /couldn't be filed/.test(l.text)).length, 0);
});

test("a verification that answered 503 leaves the update task open, and the retry's apply lands on that same task", async () => {
  const w = world();
  const filed = [], closed = [];
  const u = kernelSide(w, { filed, closed, now: DAY, failFile: 1, failStatus: 503 });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" });
  await u.poll();
  assert.deepEqual(closed, [], "a retryable verify failure never cancels the task");
  u.wait(5_000);
  await u.poll();
  assert.equal(filed.length, 1);
  const task = u.attempts[0];
  assert.deepEqual(u.attempts, [task, task], "the retry files against the same task");
  // The apply record runs on a task that is still open: its end settles that task, not a closed one.
  w.records[filed[0].record] = { state: "done" };
  await u.poll();
  assert.deepEqual(closed.map((c) => [c.task, c.status]), [[task, "done"]]);
});

test("a refusal (422) still cancels the update task with the Not filed body, and the updater stops filing it", async () => {
  const w = world();
  const lines = [], filed = [], closed = [];
  const u = kernelSide(w, { lines, filed, closed, now: DAY, failFile: 1, failStatus: 422 });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" });
  await u.poll();
  const task = u.attempts[0];
  assert.deepEqual(closed, [{ task, body: "Not filed: fetch failed", status: "cancelled" }]);
  u.wait(5_000);
  await u.poll();
  assert.deepEqual(u.attempts, [task], "a refusal is not tried again");
  assert.equal(filed.length, 0);
  assert.deepEqual(readState(w.d.dir).failed, ["2026.11.3"]);
  assert.equal(lines.filter((l) => /couldn't be filed/.test(l.text)).length, 1);
});

test("a graduation candidate whose land lost to another change on main is prepared again and filed, never dropped", async () => {
  const w = world();
  w.pre.add("2026.11.3");
  const filed = [];
  const u = kernelSide(w, { filed, now: DAY });
  await u.tick();
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" }, "2026.11.3");
  await u.poll();
  // Another change lands on the instance's main first, so the release branch is prepared again on the new tip.
  const g = (...a: string[]) => execFileSync("git", ["-C", w.d.inst, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
  writeFileSync(join(w.d.inst, "notes.md"), "another change\n");
  g("add", "notes.md");
  g("commit", "-qm", "another change");
  g("push", "-q", "origin", "HEAD:main");
  const tip = g("rev-parse", "HEAD");
  w.records[filed[0].record] = { state: "failed", outcome: { text: "Not applied: the instance's main moved on since this commit's base" } };
  await u.poll();
  assert.deepEqual([filed.length, filed[1]?.release, filed[1]?.candidate], [2, "2026.11.3", w.D2]);
  assert.equal(readState(w.d.dir).error, undefined);
  assert.equal(g("--git-dir", join(w.d.inst, "..", "inst.git"), "rev-parse", `${filed[1].sha}^`), tip);
});

test("a release apply that did not install closes its task cancelled; one that installed closes it done", async () => {
  // A rejected card used to close the task done with a "**Not installed:**" body, so a failed release counted as shipped.
  const rej = world();
  const lines = [], filed = [], closed = [];
  const u = kernelSide(rej, { lines, filed, closed, now: NIGHT });
  await u.tick();
  rej.records[filed[0].record] = { state: "rejected" };
  await u.tick();
  assert.equal(closed.length, 1);
  assert.equal(closed[0].task, "task-1");
  assert.equal(closed[0].status, "cancelled");
  assert.match(closed[0].body, /^\*\*Not installed:\*\* the card was rejected\.$/);
  assert.deepEqual([readState(rej.d.dir).last.outcome, readState(rej.d.dir).flight], ["failed", undefined]);
  // A failed apply is not an install either.
  const bad = world();
  const badFiled = [], badClosed = [];
  const bu = kernelSide(bad, { lines: [], filed: badFiled, closed: badClosed, now: NIGHT });
  await bu.tick();
  bad.records[badFiled[0].record] = { state: "failed", outcome: { text: "the image could not be pulled" } };
  await bu.tick();
  assert.deepEqual([badClosed[0]?.status, badClosed[0]?.body], ["cancelled", "**Not installed:** the image could not be pulled."]);
  // The same follower, with the record ending done: the task is closed done and the body says it installed.
  const done = world();
  const dfiled = [], dclosed = [];
  const du = kernelSide(done, { lines: [], filed: dfiled, closed: dclosed, now: NIGHT });
  await du.tick();
  done.records[dfiled[0].record] = { state: "done" };
  await du.tick();
  assert.equal(dclosed.length, 1);
  assert.deepEqual([dclosed[0].status, /^Installed: this server runs AidenHQ 2026\.11\.3\.$/.test(dclosed[0].body)], ["done", true]);
});

test("the instance checkout is fetched with its own credential helper; a URL that isn't ours never sees one", () => {
  const w = world();
  git(w.d.inst, "config", "credential.helper", "!f() { echo username=owner; echo password=secret; }; f");
  git(w.d.inst, "config", "credential.useHttpPath", "true");
  // What git would run for a fetch here: the checkout's helper is last, and so wins, only when nothing resets it after.
  const helpers = (...a) => execFileSync("git", [...a, "config", "--get-all", "credential.helper"], { cwd: w.d.inst, encoding: "utf8" }).replace(/\n$/, "").split("\n");
  assert.deepEqual(gitOwn(w.d.inst, ["config", "--get-all", "credential.helper"]).trim().split("\n").length, 1);
  assert.deepEqual(helpers("-c", "credential.helper="), [helpers()[0], ""]);
  // A fresh clone of its origin gets the same settings as -c arguments.
  assert.deepEqual(gitOwn(tmpdir(), ["config", "--get-all", "credential.helper"], ownCredentials(w.d.inst)).trim().split("\n"), [helpers()[0]]);
  assert.deepEqual(ownCredentials(join(w.root, "product")), []);
  // A failing git names its subcommand and git's words, never the argv (which holds the credential settings).
  assert.throws(() => gitOwn(tmpdir(), ["clone", "-q", "--", join(w.root, "missing"), "c"], ownCredentials(w.d.inst)), (e) => /^git clone failed/.test(e.message) && !/secret|credential/.test(e.message));
  // Only "none configured" (exit 1) is no credentials; an unreadable checkout throws.
  assert.throws(() => ownCredentials(join(w.root, "missing")));
});
test("the check's child exits non-zero when a pass hits an operational failure, so the kernel's failing counter (and its page) sees it", async () => {
  // A real child: node kernel/src/updates.ts check, with the instance checkout missing so its git fetch can't run. The pass
  // records the failure in the state's error and used to exit 0, which the kernel's runCheck read as a clean pass.
  const dir = mkdtempSync(join(tmpdir(), "upd-child-")), data = join(dir, "data"), state = join(dir, "state");
  const inst = join(dir, "missing-instance");
  const env = { ...process.env, AIDENHQ_INSTANCE_DIR: inst, AIDENHQ_DATA_DIR: data, AIDENHQ_STATE_DIR: state };
  await new Promise((ok, no) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/updates.ts"), "check"], { env, timeout: 60_000 }, (e, _out, err) => (e ? no(Object.assign(e, { stderr: String(err) })) : ok()))).then(
    () => assert.fail("an operational failure must not exit 0"),
    (e) => { assert.notEqual(e.code, 3, "not a refusal"); assert.notEqual(e.code, 0); },
  );
  // runCheck (what the kernel's pass calls) is pointed at the same temporary fixture, never a developer's live instance.
  const keep = { inst: process.env.AIDENHQ_INSTANCE_DIR, data: process.env.AIDENHQ_DATA_DIR, state: process.env.AIDENHQ_STATE_DIR };
  Object.assign(process.env, { AIDENHQ_INSTANCE_DIR: inst, AIDENHQ_DATA_DIR: data, AIDENHQ_STATE_DIR: state });
  try {
    await assert.rejects(runCheck(join(import.meta.dirname, "../.."))(null), /git fetch failed|update: check failed/i);
  } finally {
    for (const [k, v] of [["AIDENHQ_INSTANCE_DIR", keep.inst], ["AIDENHQ_DATA_DIR", keep.data], ["AIDENHQ_STATE_DIR", keep.state]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("the real child exits non-zero for an operational failure the pass recorded (not only one it threw), so a stalled train pages", async () => {
  // A release-following checkout whose distro can't be reached: the pass records the failure in its state and returns it. Before,
  // that path exited 0, so the kernel's runCheck read a stalled release train as a clean pass and `failing` never reached its page.
  const dir = mkdtempSync(join(tmpdir(), "upd-recorded-")), src = join(dir, "src");
  mkdirSync(src);
  git(src, "init", "-q");
  writeFileSync(join(src, "instance.yaml"), `product: ${"a".repeat(40)}\nrelease: { name: "2026.11.2", source: { source: github, repo: Aiden-HQ/aidenhq-distro }, sha: ${"b".repeat(40)} }\n`);
  git(src, "add", "-A"); git(src, "commit", "-qm", "instance");
  git(dir, "clone", "-q", "--bare", src, join(dir, "inst.git"));
  git(dir, "clone", "-q", join(dir, "inst.git"), "inst");
  const data = join(dir, "data"), state = join(dir, "state");
  const env = {
    ...process.env, AIDENHQ_INSTANCE_DIR: join(dir, "inst"), AIDENHQ_DATA_DIR: data, AIDENHQ_STATE_DIR: state,
    // git's own URL rewrite: the official distro fetch lands on a path that doesn't exist (an unreachable host in miniature).
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(dir, "missing-distro")}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/Aiden-HQ/aidenhq-distro.git",
  };
  const code = await new Promise((ok) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/updates.ts"), "check"], { env, timeout: 60_000 }, (e) => ok(e ? (e as { code?: unknown }).code : 0)));
  assert.notEqual(code, 0, "the recorded operational failure is a failed pass");
  assert.notEqual(code, 3, "not a refusal: the host's answer is not this");
  const recorded = readState(join(data, "updates"));
  assert.equal(recorded.checkFailed, true);
  assert.match(String(recorded.error), /ls-remote|fetch failed/);
});

test("a refused main move is the answer for that pass: a release-lookup failure in the same pass doesn't turn it into a failed pass", async () => {
  // Update now for a main commit: release discovery runs first in the pass, then the move is verified. When the host refuses the
  // move (not on main, already running, …) that is the answer; a discovery failure from the same pass must not leave
  // `checkFailed` set, or the child exits non-zero and the parent retries a refusal and pages the owner as if it were an outage.
  const w = world();
  const dl = w.d.download;
  const s = await check({ ...w.d, now: () => NIGHT, download: async (u) => { if (/\/releases(\?|\/tags)/.test(u)) throw new Error("api.github.com answered 503"); return dl(u); } }, { release: "0".repeat(40), by: "owner" });
  assert.equal(s.checkFailed, undefined, "the refusal is not an operational failure");
  assert.match(String(s.error), /isn't in|doesn't descend|already runs/);
  // The same discovery failure with no main move asked for is still operational: it must page.
  const r = await check({ ...w.d, now: () => NIGHT, download: async (u) => { if (/\/releases(\?|\/tags)/.test(u)) throw new Error("api.github.com answered 503"); return dl(u); } });
  assert.equal(r.checkFailed, true);
  // A transient failure verifying the asked main commit is retried: no "didn't start" notice yet.
  const w2 = world();
  const x = await check({ ...w2.d, now: () => NIGHT, fetch: () => { throw new Error("network down"); } }, { release: "0".repeat(40), by: "owner" });
  assert.equal(x.checkFailed, true);
  assert.ok(!JSON.stringify(x).includes("didn't start"), JSON.stringify(x));
});
