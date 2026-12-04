// A settings write between an apply's checkout of the new product pin and the kernel's restart must not compile that pin's
// manifests with the compiler the kernel loaded from the old one ("unknown setting" is the symptom). The write is refused
// retryably instead, and a genuinely non-compiling instance still gets the compiler's own refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Applying, applyLockHeld, checkoutMain, checkoutTree, compileTree, compilerRevision, compilerStamp, createSettingsChanges } from "../src/settings-change.ts";
import { compile } from "../../scripts/modules.ts";
import { loadInputs } from "../../scripts/compiler/inputs.ts";
import { testGit as git } from "./git.ts";
import { kernel } from "./helpers.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const product = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TASK = "00000000-0000-4000-8000-0000000000b8";
const MANIFEST = [
  "name: probe",
  "description: \"Watches ${settings.code_review_repos}\"",
  "",
].join("\n");

/** The product's compiler files, at two commits: the first's `scripts/modules.ts` doesn't derive `code_review_repos`, the second's does. */
function productRepo() {
  const dir = mkdtempSync(join(tmpdir(), "pin-product-"));
  const files = execFileSync("node", [join(product, "scripts/imports.ts"), "scripts/modules.ts"], { cwd: product, encoding: "utf8" }).trim().split("\n");
  for (const f of files) cpSync(join(product, f), join(dir, f), { recursive: true });
  for (const f of ["kernel/settings.json", "kernel/defaults.json", "kernel/schemas/codehost.json", "kernel/schemas/writes.json"]) cpSync(join(product, f), join(dir, f), { recursive: true });
  mkdirSync(join(dir, "scripts/node_modules"), { recursive: true });
  symlinkSync(join(product, "scripts/node_modules/yaml"), join(dir, "scripts/node_modules/yaml"));
  const write = (p: string, t: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), t));
  const modules = readFileSync(join(dir, "scripts/modules.ts"), "utf8");
  write("scripts/modules.ts", modules.replace(/^  settings\.code_review_repos = .*$/m, ""));
  write("modules/marketplace.json", JSON.stringify({ name: "probe", bundle: [], plugins: [{ name: "probe", source: "./probe" }] }));
  write("modules/probe/module.yaml", MANIFEST);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "old compiler, new manifest");
  const one = git(dir, "rev-parse", "HEAD");
  write("scripts/modules.ts", modules);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "new compiler");
  const two = git(dir, "rev-parse", "HEAD");
  return { dir, one, two };
}

/** The compiler closure's stamp as `git checkout --detach <sha>` leaves it: a child isolate of the plain checkout, so the test's own compiler in this process stays what it was. */
function stampAt(dir: string, sha: string): string {
  const before = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "--detach", sha);
  const stamp = compilerStamp(dir);
  git(dir, "checkout", "-q", "--detach", before);
  return stamp;
}

/** The fixture's own compiler, at the tree as it is now (the seam compileTree takes, so a test can move the checkout inside a compile). */
const compileAt = (dir: string, instanceDir: string) => compile(dir, instanceDir, loadInputs(dir));

/** A compile of the fixture's own `scripts/modules.ts` in a child process (the kernel imports one compiler; the fixture holds both). */
function compiles(dir: string, instanceDir: string): string {
  const runner = join(dir, "runner.mts");
  writeFileSync(runner, `import { compile } from ${JSON.stringify(join(dir, "scripts/modules.ts"))};\ntry { compile(${JSON.stringify(dir)}, ${JSON.stringify(instanceDir)}); console.log("COMPILED"); } catch (e) { console.log("ERROR " + (e as Error).message); }\n`);
  return execFileSync("node", [runner], { encoding: "utf8" }).trim();
}

function instance() {
  const dir = mkdtempSync(join(tmpdir(), "pin-instance-"));
  writeFileSync(join(dir, "instance.yaml"), `product: ${"a".repeat(40)}\nmodules:\n  - probe\nsettings:\n  timezone: UTC\n  owner_name: Acme\n  owner_email: owner@example.com\n`);
  return dir;
}

test("a kernel-start compiler with newer manifests is refused retryably, never as an unknown setting", async () => {
  const { dir, one, two } = productRepo();
  const inst = instance();
  // The mixed pair this guards against: the old compiler's tree with a manifest reading a setting it doesn't derive.
  git(dir, "checkout", "-q", "--detach", one);
  assert.equal(compilerRevision(dir), one);
  assert.equal(compiles(dir, inst), "ERROR unknown setting: code_review_repos");
  // The pin's own pair compiles.
  git(dir, "checkout", "-q", "--detach", two);
  assert.equal(compilerRevision(dir), two);
  assert.equal(compiles(dir, inst), "COMPILED");
  // A settings compile started on the old closure while the apply has checked the new pin out: retryable, no compile attempt.
  const startStamp = stampAt(dir, one);
  assert.notEqual(stampAt(dir, two), startStamp);
  // The apply has detached the checkout to the new pin: the guard refuses before the (wrong-compiler) compile can run.
  git(dir, "checkout", "-q", "--detach", two);
  assert.throws(() => compileTree(dir, inst, startStamp), (e: Error) => e instanceof Applying && e.message === "an apply is running, retry shortly" && !/unknown setting/.test(e.message));
  // A checkout that moves mid-compile is refused too: the compiler's answer is discarded...
  git(dir, "checkout", "-q", "--force", "--detach", one);
  const moved = () => compileTree(dir, inst, startStamp, () => { git(dir, "checkout", "-q", "--force", "--detach", two); return compileAt(dir, inst); });
  assert.throws(moved, (e: Error) => e instanceof Applying && !/unknown setting/.test(e.message));
  // ...and so is its own throw: a manifest read half-moved must never read as "the instance doesn't compile".
  git(dir, "checkout", "-q", "--force", "--detach", one);
  const throwing = () => compileTree(dir, inst, startStamp, () => { git(dir, "checkout", "-q", "--force", "--detach", two); throw new Error("unknown setting: code_review_repos"); });
  assert.throws(throwing, (e: Error) => e instanceof Applying && e.status === 503 && !/unknown setting/.test(e.message));
  // The settings write itself answers the same way, before any branch or record exists.
  git(dir, "checkout", "-q", "--force", "--detach", two);
  const inst2 = join(dir, "instance-repo");
  git(dir, "clone", "-q", bareOf(inst2), inst2);
  let wrote = 0;
  const sc = createSettingsChanges({
    product: dir, configDir: join(dir, "config"), startStamp, instanceRepo: () => "local/acme", main: checkoutMain(inst2), tree: checkoutTree(inst2),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    write: async () => { wrote++; return { sha: "0".repeat(40) }; },
    file: async () => { throw new Error("a refused change files nothing"); },
  });
  await assert.rejects(sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: ["kernel.fleet-admin"], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" }),
    (e: Error & { status?: number; retry_after_s?: number }) => e instanceof Applying && e.status === 503 && e.retry_after_s === 30 && e.message === "an apply is running, retry shortly");
  assert.equal(wrote, 0, "no branch was written");
});

test("a pin move that leaves the compiler identical keeps settings writable (the apply skips the restart)", async () => {
  const { dir, two } = productRepo();
  const inst = instance();
  // A later pin that touches no compiler file: the closure is byte-identical, so the kernel's stamp still matches and the apply
  // skips the restart. The compile must still be taken, or every settings write would 503 until someone restarted it.
  writeFileSync(join(dir, "README.md"), "a pin that touches no compiler file\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "docs only");
  const three = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "--detach", three);
  assert.notEqual(compilerRevision(dir), two);
  const startStamp = stampAt(dir, two);
  assert.equal(startStamp, compilerStamp(dir));
  assert.ok(compileTree(dir, inst, startStamp).paperclip.agents !== undefined);
});

test("a mid-apply change is refused before the code host writes its branch", async () => {
  const { dir, one, two } = productRepo();
  const inst2 = join(dir, "instance-repo-pre-write");
  git(dir, "clone", "-q", bareOf(inst2), inst2);
  let wrote = 0;
  const startStamp = stampAt(dir, one);
  const sc = createSettingsChanges({
    product: dir, configDir: join(dir, "config"), startStamp, instanceRepo: () => "local/acme", main: checkoutMain(inst2), tree: checkoutTree(inst2),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    write: async () => { wrote++; return { sha: "0".repeat(40) }; },
    file: async () => { throw new Error("a refused change files nothing"); },
  });
  // The checkout has moved to the new pin while the change was being checked: the branch write is refused, not left half-filed.
  git(dir, "checkout", "-q", "--detach", two);
  await assert.rejects(sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: ["kernel.fleet-admin"], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" }), (e: Error) => e instanceof Applying);
  assert.equal(wrote, 0, "no branch was written");
});

/** A bare instance repo at `dir` holding a valid instance.yaml on main, cloned from a throwaway source. */
function bareOf(dir: string) {
  const src = `${dir}-src`;
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "instance.yaml"), `product: ${"a".repeat(40)}\nmodules: []\nsettings:\n  timezone: UTC\n  owner_name: Acme\n  owner_email: owner@example.com\n`);
  git(src, "init", "-q");
  git(src, "add", "-A");
  git(src, "commit", "-qm", "init");
  const bare = `${dir}.git`;
  git(src, "clone", "-q", "--bare", src, bare);
  return bare;
}

test("a genuinely non-compiling instance tree still gets the compiler's refusal naming its base", async () => {
  const { dir, two } = productRepo();
  const src = join(dir, "instance-src");
  mkdirSync(join(src, "modules", "localbad"), { recursive: true });
  writeFileSync(join(src, "instance.yaml"), `product: ${"a".repeat(40)}\nmodules:\n  - localbad\nsettings:\n  timezone: UTC\n  owner_name: Acme\n  owner_email: owner@example.com\n`);
  writeFileSync(join(src, "modules", "localbad", "module.yaml"), "name: other\ndescription: Not localbad.\n");
  git(src, "init", "-q");
  git(src, "add", "-A");
  git(src, "commit", "-qm", "init");
  const bare = join(dir, "instance.git");
  git(dir, "clone", "-q", "--bare", src, bare);
  const checkout = join(dir, "instance-checkout");
  git(dir, "clone", "-q", bare, checkout);
  const base = git(bare, "rev-parse", "main");
  const sc = createSettingsChanges({
    product: dir, configDir: join(dir, "config"), startStamp: stampAt(dir, two), instanceRepo: () => "local/acme", main: checkoutMain(checkout), tree: checkoutTree(checkout),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    write: async () => { throw new Error("a refused change writes nothing"); },
    file: async () => { throw new Error("a refused change files nothing"); },
  });
  await assert.rejects(sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: [], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" }),
    (e: Error) => /the instance doesn't compile at [0-9a-f]{12}: modules\/localbad\/module\.yaml: name is other, expected localbad/.test(e.message));
  assert.equal(base.length, 40);
});

test("the retryable refusal keeps its retry hint across the settings API", async (t) => {
  const refuse = async () => { throw new Applying(); };
  const k = await kernel(t, { settingsChange: Object.assign(async () => { throw new Applying(); }, { install: refuse, libraryPlan: refuse }) });
  // The owner's save and the Library install both answer 503 with the body's retry_after_s and the Retry-After header, so the board
  // and the owner's page read it as "an apply is running", never as an unknown outcome.
  for (const [path, body] of [["/v1/settings/change", { task: TASK, changes: [{ kind: "setting", key: "x", value: 1 }] }], ["/v1/library/install", { task: TASK, entry: "probe", digest: "a".repeat(64) }]] as const) {
    const r = await fetch(`${k.url}${path}`, { method: "POST", headers: { authorization: "Bearer the-boards-key", "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.status, 503, path);
    assert.equal(r.headers.get("retry-after"), "30", path);
    const j = (await r.json()) as { error: { message: string }; retry_after_s?: number };
    assert.deepEqual([j.retry_after_s, j.error.message], [30, "an apply is running, retry shortly"], path);
  }
});

test("while the apply holds its write lock, no settings compile reads the product tree, even with the compiler unchanged", async () => {
  const { dir, two } = productRepo();
  const inst = instance();
  git(dir, "checkout", "-q", "--detach", two);
  const startStamp = stampAt(dir, two);
  // The lock covers the whole apply, detach included: git writes the working files before HEAD, so a manifest can be new with the
  // compiler's stamp still old. The stamp alone would let that compile run; the lock refuses it.
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, "data", "apply.lock"), "");
  // One process holds the lock, and its exit is awaited: flock forks `sleep`, which would inherit the descriptor (killing only the
  // wrapper would leave the lock held). `flock` releases the descriptor when the shell running the loop exits.
  const held = spawn("sh", ["-c", 'exec 8>>"$1"; flock -n 8 || exit 3; echo held; exec sleep 30', "held", join(dir, "data", "apply.lock")], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  await new Promise<void>((r) => held.stdout!.once("data", () => r()));
  const locked = applyLockHeld(dir)!;
  assert.equal(locked(), true, "the lock is held");
  assert.throws(() => compileTree(dir, inst, startStamp, undefined, locked), (e: Error) => e instanceof Applying && e.status === 503);
  const exited = new Promise<void>((r) => held.once("exit", () => r()));
  // The whole group: flock's `exec sleep` inherits the descriptor, so only the group's end releases the lock.
  process.kill(-held.pid!, "SIGTERM");
  await exited;
  // Released: the same compile (compiler unchanged) is taken.
  assert.equal(applyLockHeld(dir)!(), false);
  assert.ok(compileTree(dir, inst, startStamp, undefined, applyLockHeld(dir)).paperclip.agents !== undefined);
});

test("a refusal after the branch was written leaves the same branch for the retry, not an orphan", async () => {
  const { dir, two } = productRepo();
  const inst2 = join(dir, "instance-repo-refretry");
  git(dir, "clone", "-q", bareOf(inst2), inst2);
  const branches: string[] = [];
  const sc = createSettingsChanges({
    product: dir, configDir: join(dir, "config"), instanceRepo: () => "local/acme", main: checkoutMain(inst2), tree: checkoutTree(inst2),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    // The code host writes the branch, then the planner refuses because an apply moved the checkout: nothing was filed.
    write: async (w) => { branches.push(w.branch); return { sha: "0".repeat(40) }; },
    file: async () => { const e: Error & { status?: number; retry_after_s?: number } = new Error("an apply is running, retry shortly; try again"); e.status = 503; e.retry_after_s = 30; throw e; },
  });
  const asAgent = () => sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: ["kernel.fleet-admin"], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" });
  git(dir, "checkout", "-q", "--detach", two);
  await assert.rejects(asAgent(), (e: Error & { status?: number; retry_after_s?: number }) => e.status === 503 && e.retry_after_s === 30);
  await assert.rejects(asAgent(), (e: Error & { status?: number }) => e.status === 503);
  // The same change on the same main names the same branch: the retry updates the first write, never leaves a second behind.
  assert.equal(branches.length, 2);
  assert.equal(branches[0], branches[1]);
});
