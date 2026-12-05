// Release updates (docs/design/release-updates.md), end to end on local repositories standing in for GitHub: the distro, kernel
// and modules repos under <base>/Aiden-HQ/, an instance repo with a bare origin (codehost-local's, as setup makes it), a product
// checkout. The published asset and the workflow run are a fake download; the kernel's record is a fake whose state the test
// sets (the planner and the apply executor have their own tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refused, candidateMarked, check, readState, verify } from "../src/updates.ts";
import { testGit as git } from "./git.ts";
import { DAY, NIGHT, kernelSide, release, world } from "./updates-world.ts";

test("verification refuses a mismatched sha, a stamp from another or a failed run, a kernel off main, a module off history and a downgrade", async () => {
  const w = world();
  const text = git(w.d.inst, "show", "HEAD:instance.yaml");
  w.published["2026.11.3"] = { ...w.published["2026.11.3"], kernel: w.K1 };
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), (e) => e instanceof Refused && /published release file isn't the one at its tag/.test(e.message));
  w.published["2026.11.3"] = { ...w.files["2026.11.3"], tested: { ci_run: "https://github.com/Aiden-HQ/aidenhq-distro/actions/runs/11", suites: ["swap"] } };
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), /tested stamp doesn't name a successful release run on its commit/);
  w.published["2026.11.3"] = { ...w.files["2026.11.3"], tested: { ci_run: "https://github.com/Aiden-HQ/aidenhq-distro/actions/runs/22", suites: ["swap"] } };
  // The nightly's run: a dispatch on the tag counts; a dispatch on a branch at the same commit doesn't; one still running is retried.
  w.runs[22] = { ...w.runs[22], event: "workflow_dispatch" };
  assert.equal((await verify(w.d, text, "2026.11.3", w.D2)).name, "2026.11.3");
  w.runs[22] = { ...w.runs[22], head_branch: "main" };
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), (e) => e instanceof Refused && /successful release run/.test(e.message));
  w.runs[22] = { ...w.runs[22], head_branch: "2026.11.3", status: "in_progress", conclusion: null };
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), (e) => !(e instanceof Refused) && /still running/.test(e.message));
  w.runs[22] = { ...w.runs[22], status: "completed", conclusion: "failure" };
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), /successful release run/);
  await assert.rejects(verify(w.d, text, "2026.11.1", w.D1), /isn't newer than 2026\.11\.2: downgrades are refused/);
  // A file that still names an official marketplace or module shas: not read (the kernel's own modules/ are the official ones).
  const old = world({ next: ({ K1 }) => ({ marketplace: { name: "aidenhq", source: { source: "github", repo: "evil/modules" }, sha: K1 }, modules: { board: K1 } }) });
  assert.equal((await verify(old.d, git(old.d.inst, "show", "HEAD:instance.yaml"), "2026.11.3", old.D2)).name, "2026.11.3");
  // A newest tag whose kernel is off main (a side branch GitHub would serve too) is refused and said once; the valid older
  // release under it is still offered.
  const side = world();
  const k = join(side.root, "gh", "src", "AidenHQ");
  git(k, "checkout", "-q", "-b", "side", side.K1);
  writeFileSync(join(k, "evil.txt"), "x");
  git(k, "add", "-A"); git(k, "commit", "-qm", "evil");
  const evil = git(k, "rev-parse", "HEAD");
  git(k, "push", "-q", join(side.root, "gh", "Aiden-HQ", "AidenHQ.git"), "side");
  writeFileSync(join(side.distro.src, "releases/2026.11.4.json"), JSON.stringify(release("2026.11.4", evil, side.M2)));
  git(side.distro.src, "add", "-A"); git(side.distro.src, "commit", "-qm", "2026.11.4");
  const D4 = git(side.distro.src, "rev-parse", "HEAD");
  git(side.distro.src, "tag", "2026.11.4", D4);
  side.distro.push();
  side.tags.push("2026.11.4");
  await assert.rejects(verify(side.d, git(side.d.inst, "show", "HEAD:instance.yaml"), "2026.11.4", D4), /kernel [0-9a-f]{12} isn't on Aiden-HQ\/AidenHQ's main/);
  const s = await check({ ...side.d, now: () => NIGHT });
  assert.equal(s.available.name, "2026.11.3");
  assert.ok(s.events.some((e) => e.id === "refused:2026.11.4"));
  assert.deepEqual([s.ready.release, s.ready.by], ["2026.11.3", "auto-update"]);
});

test("a candidate flight the instance's moved main refused is prepared again, keeping the candidate exception", async () => {
  const w = world();
  w.pre.add("2026.11.3");
  const filed: { release: string; by: string; candidate?: string; record: string }[] = [];
  const u = kernelSide(w, { filed });
  // Graduation's candidate run prepares the pre-release and its apply is filed with the mark.
  await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" }, "2026.11.3");
  await u.tick();
  assert.deepEqual([filed.length, filed[0].release, filed[0].candidate], [1, "2026.11.3", w.D2]);
  // Another apply landed on main first, so the candidate apply is refused as moved.
  w.records[filed[0].record] = { state: "failed", outcome: { text: "the instance's main moved on since this commit's base; merge main into it and ask for a new approval" } };
  await u.tick();
  // It is prepared and filed again on the new main as the same candidate, not dropped as no longer available.
  assert.equal(filed.length, 2);
  assert.deepEqual([filed[1].release, filed[1].by, filed[1].candidate], ["2026.11.3", "graduate", w.D2]);
  const s = readState(w.d.dir);
  assert.ok(candidateMarked(s, "2026.11.3", w.D2), "the retried flight carries the candidate mark again");
  assert.ok(!(s.events ?? []).some((e) => e.id.startsWith("now:")), "the ask is not dropped");
});

test("only graduated releases install: a pre-release is never offered or said, and the host's candidate run takes exactly the one it names", async () => {
  const w = world();
  w.pre.add("2026.11.3");
  const text = git(w.d.inst, "show", "HEAD:instance.yaml");
  let s = await check({ ...w.d, now: () => NIGHT });
  assert.deepEqual([s.available, s.ready, s.error], [null, undefined, undefined]);
  assert.ok(!s.events?.length, "a cut still being tested is nothing to tell the owner");
  await assert.rejects(verify(w.d, text, "2026.11.3", w.D2), (e) => e instanceof Refused && /pre-release: it hasn't graduated/.test(e.message));
  // The kernel's own check (no candidate), even asked by name, never takes it.
  s = await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "account:a1" });
  assert.equal(s.ready, undefined);
  // The host's candidate run: that tag alone, prepared and marked with its distro commit; the planner's verify (the CLI reads
  // the mark from the state file) accepts it for exactly that release and commit.
  s = await check({ ...w.d, now: () => DAY }, { release: "2026.11.3", by: "graduate" }, "2026.11.3");
  assert.deepEqual([s.ready.release, s.ready.by, s.ready.candidate], ["2026.11.3", "graduate", w.D2]);
  const st = readState(w.d.dir);
  assert.ok(candidateMarked(st, "2026.11.3", w.D2));
  assert.ok(!candidateMarked(st, "2026.11.3", w.D1) && !candidateMarked({}, "2026.11.3", w.D2));
  assert.equal((await verify(w.d, text, "2026.11.3", w.D2, candidateMarked(st, "2026.11.3", w.D2))).name, "2026.11.3");
  // Graduated: the night takes it as any release.
  const g = world();
  assert.equal((await check({ ...g.d, now: () => NIGHT })).ready.release, "2026.11.3");
  // The releases API failing is the network's: retried, never a refusal.
  const n = world();
  const dl = n.d.download;
  n.d.download = async (u) => { if (/\/releases(\?|\/tags)/.test(u)) throw new Error("api.github.com answered 403"); return dl(u); };
  s = await check({ ...n.d, now: () => NIGHT });
  assert.match(s.error, /403/);
  assert.ok(!s.events?.some((e) => e.id.startsWith("refused:")));
  await assert.rejects(verify(n.d, git(n.d.inst, "show", "HEAD:instance.yaml"), "2026.11.3", n.D2), (e) => !(e instanceof Refused) && /403/.test(e.message));
});
