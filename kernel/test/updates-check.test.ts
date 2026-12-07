// Release updates (docs/design/release-updates.md), end to end on local repositories standing in for GitHub: the distro, kernel
// and modules repos under <base>/Aiden-HQ/, an instance repo with a bare origin (codehost-local's, as setup makes it), a product
// checkout. The published asset and the workflow run are a fake download; the kernel's record is a fake whose state the test
// sets (the planner and the apply executor have their own tests).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { NAME, compareRelease } from "../../scripts/compiler/release.ts";
import { Refused, check, verifyMain } from "../src/updates.ts";
import { testGit as git } from "./git.ts";
import { DAY, NIGHT, world, kernelSide } from "./updates-world.ts";

test("release names: a v name follows every plain one, and every updater before the bridge drops it", () => {
  const order = ["2026.11.18", "2026.11.18.1", "2026.11.19", "2026.12.20", "v2026.12.20", "v2026.12.20.1", "v2027.1.2"];
  assert.deepEqual([...order].reverse().sort(compareRelease), order);
  assert.ok(order.every((n) => NAME.test(n)));
  const before = /^\d{4}\.\d{1,2}(\.\d+){0,2}$/; // the name rule of every updater shipped before the bridge
  assert.deepEqual(order.filter((n) => before.test(n)), order.slice(0, 4));
  // The new core's releases are a separate line: legacy's updater never lists one, so it cannot jump past the checkpoint.
  assert.ok(["core-2026.12.20", "core-2026.12.27.1"].every((n) => !NAME.test(n) && !before.test(n)));
});

test("a plain install takes a v which only an updater from the bridge on lists", async () => {
  const w = world({ name: "v2026.11.3" });
  const s = await check({ ...w.d, now: () => NIGHT });
  assert.deepEqual([s.available.name, s.ready.release, s.ready.branch], ["v2026.11.3", "v2026.11.3", "release/v2026.11.3"]);
  assert.equal(YAML.parse(git(join(w.root, "inst.git"), "show", `${s.ready.sha}:instance.yaml`)).release.name, "v2026.11.3");
});

test("a newer release is found and verified; by day nothing installs, and the owner is told once", async () => {
  const w = world();
  const s = await check({ ...w.d, now: () => DAY });
  assert.equal(s.current.name, "2026.11.2");
  assert.equal(s.available.name, "2026.11.3");
  assert.equal(s.available.kernel, w.K2);
  assert.deepEqual(s.available.notes, ["Updates install themselves"]);
  assert.equal(s.ready, undefined, "by day: nothing is prepared");
  const shown = JSON.parse(readFileSync(w.d.board, "utf8"));
  assert.equal(shown.available.name, "2026.11.3");
  assert.equal(shown.available.kernel, undefined, "the board's copy carries what it shows only");
  const lines = [];
  const u = kernelSide(w, { lines });
  await u.tick(); await u.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /2026\.11\.3 is available\. It installs tonight between 2:00 AM and 5:00 AM \(Asia\/Dubai\)\. To install it now/);
  assert.equal(lines[0].kind, "owner", "a release notice is a digest item, not a page");
});

test("the state reports the running generation apart from the followed pin", async () => {
  const w = world();
  // A failed apply left the instance pin on 2026.11.3 (K2) while the host reverted to 2026.11.2 (K1).
  writeFileSync(join(w.d.inst, "instance.yaml"), YAML.stringify({ ...w.pinned(), product: w.K2, release: { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 } }));
  git(w.d.inst, "add", "-A"); git(w.d.inst, "commit", "-qm", "pin 2026.11.3"); git(w.d.inst, "push", "-q", "origin", "HEAD:main"); git(w.d.inst, "fetch", "-q", "origin");
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 7, at: "2026-11-29T08:00:00Z", product: w.K1, instance: "a".repeat(40), health: "good" })}\n`);
  const s = await check({ ...w.d, now: () => DAY });
  assert.deepEqual([s.running?.product, s.running?.name, s.running?.generation], [w.K1, null, 7]);
  assert.deepEqual([s.current?.name, s.current?.product], ["2026.11.3", w.K2]);
  const board = JSON.parse(readFileSync(w.d.board!, "utf8"));
  assert.deepEqual([board.running.product, board.current.name], [w.K1, "2026.11.3"], "the board's copy carries both");
});

test("the pin already on main re-applies when this host is not running it", async () => {
  const w = world();
  writeFileSync(join(w.d.inst, "instance.yaml"), YAML.stringify({ ...w.pinned(), product: w.K2, release: { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 } }));
  git(w.d.inst, "add", "-A"); git(w.d.inst, "commit", "-qm", "pin 2026.11.3"); git(w.d.inst, "push", "-q", "origin", "HEAD:main"); git(w.d.inst, "fetch", "-q", "origin");
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 7, at: "2026-11-29T08:00:00Z", product: w.K1, instance: "a".repeat(40), health: "good" })}\n`);
  const text = git(w.d.inst, "show", "origin/main:instance.yaml");
  const m = await verifyMain(w.d, text, w.K2);
  assert.deepEqual([m.sha, m.reapply], [w.K2, true]);
  // The running generation is that pin: nothing to re-apply, it already runs.
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 8, at: "2026-11-29T09:00:00Z", product: w.K2, instance: "b".repeat(40), health: "good" })}\n`);
  await assert.rejects(verifyMain(w.d, text, w.K2), (e) => e instanceof Refused && /already runs/.test(e.message));
});

test("Re-apply files the pin already on main as the updater's apply", async () => {
  const w = world();
  writeFileSync(join(w.d.inst, "instance.yaml"), YAML.stringify({ ...w.pinned(), product: w.K2, release: { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 } }));
  git(w.d.inst, "add", "-A"); git(w.d.inst, "commit", "-qm", "pin 2026.11.3"); git(w.d.inst, "push", "-q", "origin", "HEAD:main"); git(w.d.inst, "fetch", "-q", "origin");
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 7, at: "2026-11-29T08:00:00Z", product: w.K1, instance: "a".repeat(40), health: "good" })}\n`);
  const filed = [], closed = [], lines = [];
  const u = kernelSide(w, { filed, closed, lines, now: DAY });
  assert.match(await u.requestPin("account:a1"), /Filing it as an apply that reinstalls it/);
  await u.tick();
  assert.equal(filed.length, 1);
  assert.deepEqual([filed[0].release, filed[0].reapply], [w.K2, true]);
});

test("an instance with product_fork runs its fork: the page and Re-apply compare against the fork, not the pin", async () => {
  const w = world();
  // The pin is K2, and its kernel fork is the commit the apply installs (the generations ledger records the fork sha).
  const iw = join(w.root, "fork-src");
  mkdirSync(iw, { recursive: true });
  git(iw, "init", "-q"); writeFileSync(join(iw, "f.txt"), "fork"); git(iw, "add", "-A"); git(iw, "commit", "-qm", "fork");
  const F = git(iw, "rev-parse", "HEAD");
  const text = YAML.stringify({ ...w.pinned(), product: w.K2, product_fork: { source: "github", repo: "acme/AidenHQ", sha: F }, release: { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 } });
  writeFileSync(join(w.d.inst, "instance.yaml"), text);
  git(w.d.inst, "add", "-A"); git(w.d.inst, "commit", "-qm", "pin 2026.11.3 on its fork"); git(w.d.inst, "push", "-q", "origin", "HEAD:main"); git(w.d.inst, "fetch", "-q", "origin");
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 7, at: "2026-11-29T08:00:00Z", product: F, instance: "a".repeat(40), health: "good" })}\n`);
  const s = await check({ ...w.d, now: () => DAY });
  assert.deepEqual([s.current?.product, s.current?.kernel], [w.K2, F]);
  assert.deepEqual([s.running?.product, s.running?.name], [F, "2026.11.3"], "the running fork is the pin's not reported as unapplied");
  const u = kernelSide(w, { now: DAY });
  await assert.rejects(u.requestPin("account:a1"), (e) => e instanceof Refused && /already runs 2026\.11\.3/.test(e.message));
  const m = git(w.d.inst, "show", "origin/main:instance.yaml");
  await assert.rejects(verifyMain(w.d, m, w.K2), (e) => e instanceof Refused && /already runs/.test(e.message));
  // Rolled back to K1's generation: the pin (its fork) genuinely is not running, so Re-apply is offered and files it.
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 8, at: "2026-11-29T09:00:00Z", product: w.K1, instance: "b".repeat(40), health: "good" })}\n`);
  assert.match(await u.requestPin("account:a1"), /Filing it as an apply that reinstalls it/);
  assert.equal((await verifyMain(w.d, m, w.K2)).reapply, true);
});

test("view re-reads the ledger: a rollback after the hourly check is shown at once", async () => {
  const w = world();
  writeFileSync(join(w.d.inst, "instance.yaml"), YAML.stringify({ ...w.pinned(), product: w.K2, release: { name: "2026.11.3", source: { source: "github", repo: "Aiden-HQ/aidenhq-distro" }, sha: w.D2 } }));
  git(w.d.inst, "add", "-A"); git(w.d.inst, "commit", "-qm", "pin 2026.11.3"); git(w.d.inst, "push", "-q", "origin", "HEAD:main"); git(w.d.inst, "fetch", "-q", "origin");
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 7, at: "2026-11-29T08:00:00Z", product: w.K2, instance: "a".repeat(40), health: "good" })}\n`);
  const u = kernelSide(w, { now: DAY });
  await check({ ...w.d, now: () => DAY });
  assert.equal(u.view().running?.product, w.K2);
  assert.equal(JSON.parse(readFileSync(w.d.board, "utf8")).running.product, w.K2);
  assert.equal(u.view().differs, false);
  await u.tick(); // the hourly check, so the rollback pass below is a between-check one
  // The owner rolls back to the K1 generation between checks, without restarting the kernel.
  writeFileSync(w.d.generations!, `${JSON.stringify({ n: 8, at: "2026-11-29T09:00:00Z", product: w.K1, instance: "b".repeat(40), health: "good" })}\n`);
  assert.deepEqual([u.view().running?.product, u.view().running?.generation], [w.K1, 8], "the page reads the new generation, not the saved one");
  assert.equal(u.view().differs, true, "the pin is no longer what runs");
  assert.equal(JSON.parse(readFileSync(w.d.board, "utf8")).running.product, w.K2, "viewing writes nothing");
  await u.tick();
  const board = JSON.parse(readFileSync(w.d.board, "utf8"));
  assert.deepEqual([board.running.product, board.running.generation, board.differs], [w.K1, 8, true], "the next pass saves it for the board");
  assert.match(await u.requestPin("account:a1"), /reinstalls it/, "the pin is not running after the rollback, so it files");
});
