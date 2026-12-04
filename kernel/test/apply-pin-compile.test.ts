// A settings write between an apply's checkout of the new product pin and the kernel's restart must not compile that pin's
// manifests with the compiler the kernel loaded from the old one ("unknown setting" is the symptom). The write is refused
// retryably instead, and a genuinely non-compiling instance still gets the compiler's own refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Applying, checkoutMain, checkoutTree, compileTree, compilerRevision, createSettingsChanges } from "../src/settings-change.ts";
import { testGit as git } from "./git.ts";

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
  // A settings compile started on the old revision while the apply has checked the new pin out: retryable, no compile attempt.
  assert.throws(() => compileTree(dir, inst, one), (e: Error) => e instanceof Applying && e.message === "an apply is running, retry shortly" && !/unknown setting/.test(e.message));
  // The settings write itself answers the same way, before any branch or record exists.
  const inst2 = join(dir, "instance-repo");
  git(dir, "clone", "-q", bareOf(inst2), inst2);
  const sc = createSettingsChanges({
    product: dir, configDir: join(dir, "config"), startRevision: one, instanceRepo: () => "local/acme", main: checkoutMain(inst2), tree: checkoutTree(inst2),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    write: async () => { throw new Error("a refused change writes nothing"); },
    file: async () => { throw new Error("a refused change files nothing"); },
  });
  await assert.rejects(sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: ["kernel.fleet-admin"], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" }),
    (e: Error & { status?: number; retry_after_s?: number }) => e instanceof Applying && e.status === 503 && e.retry_after_s === 30 && e.message === "an apply is running, retry shortly");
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
    product: dir, configDir: join(dir, "config"), startRevision: two, instanceRepo: () => "local/acme", main: checkoutMain(checkout), tree: checkoutTree(checkout),
    task: async (id) => ({ id, identifier: "WOR-9", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false,
    write: async () => { throw new Error("a refused change writes nothing"); },
    file: async () => { throw new Error("a refused change files nothing"); },
  });
  await assert.rejects(sc.asAgent({ agent: "a1", key: "probe", name: "Probe", roles: [], kind: "run", task: TASK }, TASK, [{ kind: "profile", text: "# Profile\n" }], "tasks", { tool: "self_change" }),
    (e: Error) => /the instance doesn't compile at [0-9a-f]{12}: modules\/localbad\/module\.yaml: name is other, expected localbad/.test(e.message));
  assert.equal(base.length, 40);
});
