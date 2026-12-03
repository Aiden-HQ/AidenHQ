// A job's engine home carries exactly its agent's skills (one-way plan, Task 5): engineState copies the skill folders compile
// resolved (the grants table's `skills`) into <state>/skills/<name>, replacing whatever was there. Box jobs mount the same
// state folder as /codex-home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { engineState, ensureStateDirs } from "../src/sandbox.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "k-skills-"));
  writeFileSync(join(dir, "engines.json"), JSON.stringify({ codex: { module: "test", kind: "codex", dir, bin: "bin/engine", state: "task" }, shared: { module: "test", kind: "shared", dir, bin: "bin/engine", state: "shared" } }));
  const skill = (module, name, files) => {
    const d = join(dir, "modules", module, "skills", name);
    mkdirSync(d, { recursive: true });
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(d, f, ".."), { recursive: true });
      writeFileSync(join(d, f), text);
    }
    return { id: `${module}.${name}`, dir: d };
  };
  return { cfg: { enginesFile: join(dir, "engines.json"), stateDir: join(dir, "state") }, skill, dir };
}

test("a skills/ link a previous job planted in its state folder is removed, never written through", () => {
  const { cfg, skill, dir } = setup();
  const lint = skill("acme", "lint", { "SKILL.md": "---\nname: lint\ndescription: Lint.\n---\n" });
  const state = engineState(cfg, "codex", "task-1");
  const outside = join(dir, "outside");
  mkdirSync(join(outside, "lint"), { recursive: true });
  writeFileSync(join(outside, "lint", "SKILL.md"), "host file\n");
  symlinkSync(outside, join(state, "skills"));
  engineState(cfg, "codex", "task-1", [lint]);
  assert.ok(!lstatSync(join(state, "skills")).isSymbolicLink());
  assert.match(readFileSync(join(state, "skills/lint/SKILL.md"), "utf8"), /name: lint/);
  assert.deepEqual(readdirSync(outside), ["lint"]); // nothing outside changed
  assert.equal(readFileSync(join(outside, "lint", "SKILL.md"), "utf8"), "host file\n");
  assert.notEqual(statSync(join(outside, "lint", "SKILL.md")).mode & 0o222, 0);
});

test("a removed state root is recreated 0700, and its logs with it, before the job's own folder", () => {
  const { cfg, dir } = setup();
  const root = join(dir, "state");
  const state = engineState(cfg, "codex", "task-1");
  // A disk reclaim removes the root between runs: the next launch heals it rather than failing with EACCES.
  rmSync(root, { recursive: true, force: true });
  const again = engineState(cfg, "codex", "task-1");
  assert.equal(again, state);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, "logs")).mode & 0o777, 0o700);
  assert.equal(statSync(again).mode & 0o777, 0o700);
  const { logs } = ensureStateDirs(root);
  assert.equal(logs, join(root, "logs"));
  assert.equal(statSync(logs).mode & 0o777, 0o700);
  // A mode the umask narrowed (or a hand-made root) is healed, not left world-readable.
  chmodSync(root, 0o755);
  ensureStateDirs(root);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(logs).mode & 0o777, 0o700);
  // A directory we own but can't read (0300) is repaired, not refused.
  for (const dir of [root, logs]) {
    chmodSync(dir, 0o300);
    try {
      ensureStateDirs(root);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(dir).mode & 0o700, 0o700, "the repaired mode is owner read+write+search");
    } finally { chmodSync(dir, 0o700); }
  }
});

test("an unusable state root throws one error naming its absolute path", () => {
  const { cfg, dir } = setup();
  const root = join(dir, "state");
  writeFileSync(root, "not a directory");
  assert.throws(() => engineState(cfg, "codex", "task-1"), (e: Error) => {
    assert.ok(e.message.includes(`runner state directory ${root} can't be used`), e.message);
    assert.match(e.message, /kernel runs as uid=\d+/);
    return true;
  });
});

test("an empty state_dir is rejected, never taken as the working directory", () => {
  const cwdMode = statSync(".").mode & 0o777;
  for (const value of ["", "   "]) {
    assert.throws(() => ensureStateDirs(value), /state_dir is empty, which must name a path/);
  }
  assert.equal(statSync(".").mode & 0o777, cwdMode, "the working directory is not re-permissioned");
});

test("a relative state root keeps its form for the launcher's exact path comparison", () => {
  const { dir } = setup();
  const engines = join(dir, "engines.json");
  const back = relative(process.cwd(), join(dir, "state"));
  const { root, logs } = ensureStateDirs(back);
  assert.equal(root, back);
  assert.equal(logs, join(back, "logs"));
  const dirPath = engineState({ enginesFile: engines, stateDir: back }, "codex", "task-1");
  assert.equal(dirPath, join(back, "codex", "task-1"));
  assert.ok(statSync(dirPath!).isDirectory());
});
