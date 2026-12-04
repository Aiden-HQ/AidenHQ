// Release updates (docs/design/release-updates.md), end to end on local repositories standing in for GitHub: the distro, kernel
// and modules repos under <base>/Aiden-HQ/, an instance repo with a bare origin (codehost-local's, as setup makes it), a product
// checkout. The published asset and the workflow run are a fake download; the kernel's record is a fake whose state the test
// sets (the planner and the apply executor have their own tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { floorRefusal, goodProduct, parseFloor } from "../../scripts/compiler/checkpoint.ts";
import { Refused, check, readState, verifyMain } from "../src/updates.ts";
import { localApply } from "../../modules/codehost-local/src/apply.ts";
import { testGit as git } from "./git.ts";
import { DAY, NIGHT, release, world, kernelSide } from "./updates-world.ts";

test("a checkpoint: an install before it hops through it by itself, and compile refuses a jump past it", async () => {
  const w = world();
  // 2026.11.4 (K3) no longer reads data from before 2026.11.3: its kernel names that release as its checkpoint.
  const src = join(w.root, "gh", "src", "AidenHQ"), bare = join(w.root, "gh", "Aiden-HQ", "AidenHQ.git");
  mkdirSync(join(src, "kernel"), { recursive: true });
  writeFileSync(join(src, "kernel", "checkpoint.json"), JSON.stringify({ release: "2026.11.3", kernel: w.K2 }));
  git(src, "add", "-A"); git(src, "commit", "-qm", "checkpoint");
  const K3 = git(src, "rev-parse", "HEAD");
  git(src, "push", "-q", bare, "--mirror", "--force");
  writeFileSync(join(w.distro.src, "releases", "2026.11.4.json"), JSON.stringify(release("2026.11.4", K3)));
  git(w.distro.src, "add", "-A"); git(w.distro.src, "commit", "-qm", "2026.11.4");
  const D3 = git(w.distro.src, "rev-parse", "HEAD");
  git(w.distro.src, "tag", "2026.11.4", D3);
  w.distro.push();
  w.tags.push("2026.11.4");
  w.published["2026.11.4"] = { ...release("2026.11.4", K3), tested: { ci_run: "https://github.com/Aiden-HQ/aidenhq-distro/actions/runs/33", suites: ["kernel-only"] } };
  w.runs[33] = { path: ".github/workflows/release.yml", head_sha: D3, head_branch: "2026.11.4", event: "push", status: "completed", conclusion: "success" };
  // Asked for the newest, the check prepares the checkpoint, quietly: no refusal is said about 2026.11.4.
  let s = await check({ ...w.d, now: () => DAY }, { release: "2026.11.4", by: "account:a1" });
  assert.deepEqual([s.available.name, s.ready.release], ["2026.11.3", "2026.11.3"]);
  assert.ok(!s.events.some((e) => /refused|didn't start/.test(e.id + e.text)));
  await assert.rejects(verifyMain(w.d, git(w.d.inst, "show", "HEAD:instance.yaml"), K3), (e) => e instanceof Refused && /needs 2026\.11\.3 installed first/.test(e.message));
  // A hop that failed (it never landed) blocks every newer release, so the night retries it once per newest release needing it.
  const failedDir = join(w.root, "state", "failed");
  mkdirSync(failedDir, { recursive: true });
  writeFileSync(join(failedDir, "state.json"), JSON.stringify({ failed: ["2026.11.3"] }));
  let f = await check({ ...w.d, dir: failedDir, now: () => NIGHT });
  assert.deepEqual([f.ready?.release, f.ready?.by, f.hopRetry], ["2026.11.3", "auto-update", "2026.11.3>2026.11.4"]);
  writeFileSync(join(failedDir, "state.json"), JSON.stringify({ ...f, ready: undefined }));
  f = await check({ ...w.d, dir: failedDir, now: () => NIGHT });
  assert.equal(f.ready, undefined, "once per newest release");
  // Landed but its apply failed (the host still runs K1): the night re-applies the landed pin, once per newest release.
  git(join(w.root, "inst.git"), "update-ref", "refs/heads/main", s.ready.sha);
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations, `${JSON.stringify({ n: 1, product: w.K1, health: "good" })}\n`);
  writeFileSync(join(failedDir, "state.json"), JSON.stringify({ failed: ["2026.11.3"] }));
  f = await check({ ...w.d, dir: failedDir, now: () => NIGHT });
  assert.deepEqual([f.ready?.release, f.ready?.reapply, f.hopRetry], [w.K2, true, "2026.11.3>2026.11.4"]);
  // Installed (running): the next check takes the newest.
  writeFileSync(w.d.generations, `${JSON.stringify({ n: 1, product: w.K1, health: "good" })}\n${JSON.stringify({ n: 2, product: w.K2, health: "good" })}\n`, { flag: "w" });
  s = await check({ ...w.d, dir: join(w.root, "state", "after"), now: () => NIGHT });
  assert.deepEqual([s.current.name, s.ready.release], ["2026.11.3", "2026.11.4"]);
  // Compile's guard on the newest good generation: K1 is older than the checkpoint, K2 is not; no ledger is a fresh install.
  const floor = parseFloor(git(src, "show", `${K3}:kernel/checkpoint.json`));
  assert.match(floorRefusal(floor, ["-C", src], w.K1), /runs .+, older than checkpoint 2026\.11\.3/);
  assert.equal(floorRefusal(floor, ["-C", src], goodProduct(join(w.root, "state"))), null);
  assert.equal(goodProduct(join(w.root, "nowhere")), null);
});

test("the night files the release as one kernel.apply, which codehost-local lands; its outcome is told once", async () => {
  const w = world();
  // A local product mirror (origin a path), as setup makes: the verified kernel goes onto its main, where the planner reads it.
  const mirror = join(w.root, "mirror.git");
  git(w.root, "clone", "-q", "--bare", join(w.root, "gh", "src", "AidenHQ"), mirror);
  git(join(w.root, "gh", "src", "AidenHQ"), "push", "-q", mirror, `${w.K1}:refs/heads/main`, "--force");
  git(w.d.product, "remote", "set-url", "origin", mirror);
  const lines = [], filed = [];
  const u = kernelSide(w, { lines, filed, now: NIGHT });
  await u.tick();
  assert.equal(git(mirror, "rev-parse", "main"), w.K2);
  assert.equal(filed.length, 1);
  const r = filed[0];
  assert.deepEqual([r.release, r.branch, r.by], ["2026.11.3", "release/2026.11.3", "auto-update"]);
  assert.equal(w.pinned().product, w.K1, "the instance's main is untouched until the record lands it");
  // The code host's side of that record, on the same bare repo: what the planner reads, then the land.
  const host = localApply({ bare: join(w.root, "inst.git"), instanceRepo: "local/aidenhq-instance" });
  const read = await host.read({ repo: "local/aidenhq-instance", branch: r.branch, sha: r.sha });
  assert.deepEqual(read.files, ["instance.yaml"]);
  const p = YAML.parse(read.texts.head["instance.yaml"]);
  assert.equal(p.product, w.K2);
  assert.deepEqual(p.release, { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 });
  assert.equal(p.marketplaces, undefined, "the obsolete `aidenhq` marketplace entry (its only one) is gone, and the key with it");
  assert.match(read.texts.head["instance.yaml"], /^# acme's AidenHQ\./, "comments kept");
  await assert.rejects(host.land({ repo: "local/aidenhq-instance", branch: r.branch, sha: r.sha, official: { from: { repo: "a/b", sha: w.M1 }, to: null } }), /official modules' marketplace pin/);
  assert.equal((await host.land({ repo: "local/aidenhq-instance", branch: r.branch, sha: r.sha, official: { from: null, to: null } })).landed, r.sha);
  assert.equal(w.pinned().product, w.K2);
  // Still in flight: nothing more is filed; done: installed, told once.
  await u.tick();
  assert.equal(filed.length, 1);
  w.records[r.record] = { state: "done" };
  await u.tick(); await u.tick();
  const s = readState(w.d.dir);
  assert.deepEqual([s.last.outcome, s.current.name, s.flight], ["installed", "2026.11.3", undefined]);
  assert.equal(s.current.kernel, undefined, "no product_fork on this instance: the pin is what runs");
  assert.equal(lines.filter((l) => /updated to 2026\.11\.3 \(from 2026\.11\.2\)\. What changed: Updates install themselves/.test(l.text)).length, 1);
});
