// The prune of superseded kernel exports (ops/lib/kernel-exports.sh), called by both writers of /opt/aidenhq/kernel/<sha>
// (ops/setup.sh and ops/vm/host-setup-run.sh): every later pin left another full checkout on the host, and the filesystem
// inventory counted their lockfiles as installed packages. The prune keeps the export this run uses, the applied record a
// rollback converges from and a concurrent run's young staging dir; it removes the rest, and a tree it cannot remove is a
// line on stderr, never a failed install.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const helper = join(repo, "ops/lib/kernel-exports.sh");
const sha = (c: string) => c.repeat(40);

function runPrune(root: string, env: string, keep: string[], extra: NodeJS.ProcessEnv = {}) {
  const args = keep.map((k) => `"${k}"`).join(" ");
  return spawnSync("bash", ["-c", `set -eu; . "${helper}"; prune_kernel_exports ${args}`], {
    encoding: "utf8",
    env: { ...process.env, AIDENHQ_KERNEL_ROOT: root, AIDENHQ_HOST_SETUP_ENV: env, AIDENHQ_SETUP_LOCK: `${dirname(root)}/setup.lock`, ...extra },
  });
}

test("the prune keeps the current and applied exports and a young staging dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-"));
  const root = join(dir, "kernel");
  mkdirSync(root);
  const current = sha("a");
  const applied = sha("b");
  const old = [sha("c"), sha("d"), sha("e")];
  for (const s of [current, applied, ...old]) {
    mkdirSync(join(root, s, ".deepsec"), { recursive: true });
    writeFileSync(join(root, s, ".deepsec/bun.lock"), "tar@7.5.23\n");
  }
  const young = join(root, ".new.young");
  const stale = join(root, ".new.stale");
  mkdirSync(join(young, "tree"), { recursive: true });
  mkdirSync(join(stale, "tree"), { recursive: true });
  const longAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(stale, longAgo, longAgo);
  // Not an export: root's product clone sits beside the exports and must never be swept.
  mkdirSync(join(root, "product.git"));
  const env = join(dir, "aidenhq-host-setup");
  writeFileSync(env, `AIDENHQ_USER=someone\nAIDENHQ_HOST_SETUP_APPLIED=${applied}\n`);

  const r = runPrune(root, env, [current]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  for (const s of [current, applied]) assert.ok(existsSync(join(root, s)), `${s} survives`);
  assert.ok(existsSync(young), "a staging dir younger than a day is a concurrent run's");
  assert.ok(existsSync(join(root, "product.git")), "a non-export directory is left alone");
  for (const s of old) assert.ok(!existsSync(join(root, s)), `${s} is pruned`);
  assert.ok(!existsSync(stale), "a staging dir older than a day is pruned");
});

test("an export the caller names by its tree, not its sha, is kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-"));
  const root = join(dir, "kernel");
  mkdirSync(root);
  const current = sha("f");
  const other = sha("9");
  mkdirSync(join(root, current));
  mkdirSync(join(root, other));
  const env = join(dir, "absent");
  // ops/setup.sh passes the tree it executes from as well as the export it just made.
  const r = runPrune(root, env, [join(root, current), "/somewhere/else"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(root, current)), "the named tree survives");
  assert.ok(!existsSync(join(root, other)), "the rest is pruned");
});

test("an unwritable export that must be chmod-ed is removed without failing the run", () => {
  if (process.getuid?.() === 0) return; // root ignores the mode bits rm has to honour
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-"));
  const root = join(dir, "kernel");
  mkdirSync(root);
  const locked = sha("1");
  mkdirSync(join(root, locked, "nested"), { recursive: true });
  writeFileSync(join(root, locked, "nested/file"), "x");
  chmodSync(join(root, locked, "nested"), 0o500);
  chmodSync(join(root, locked), 0o500);
  const env = join(dir, "absent");
  const r = runPrune(root, env, []);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(root, locked)), "the chmod retry removed it");
});

test("a tree that cannot be removed is a line on stderr, not a failed run", () => {
  if (process.getuid?.() === 0) return; // root ignores the mode bits rm has to honour
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-"));
  const root = join(dir, "kernel");
  const stuck = sha("2");
  mkdirSync(join(root, stuck), { recursive: true });
  chmodSync(root, 0o500); // the parent refuses the unlink, and no chmod on the tree can change that
  try {
    const r = runPrune(root, join(dir, "absent"), []);
    assert.equal(r.status, 0, "the install is never failed by a tree it cannot remove");
    assert.match(r.stderr, new RegExp(`kernel-exports: could not remove ${root}/${stuck}`));
    assert.ok(existsSync(join(root, stuck)), "it says so, so the next run retries");
  } finally {
    chmodSync(root, 0o700);
  }
});

test("another run holding the setup lock keeps every export: its tree may be the one it executes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-"));
  const root = join(dir, "kernel");
  mkdirSync(root);
  const stale = sha("3");
  mkdirSync(join(root, stale));
  const lock = join(dir, "setup.lock");
  // A run in progress: it holds the setup lock for as long as its export must survive.
  const holder = spawn("bash", ["-c", `exec 8>>"${lock}"; flock -n 8; echo held; read -r _`], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise<void>((done) => holder.stdout!.once("data", () => done()));
  try {
    const busy = spawnSync("bash", ["-c", `set -eu; . "${helper}"; prune_kernel_exports`], {
      encoding: "utf8",
      env: { ...process.env, AIDENHQ_KERNEL_ROOT: root, AIDENHQ_HOST_SETUP_ENV: join(dir, "absent"), AIDENHQ_SETUP_LOCK: lock },
    });
    assert.equal(busy.status, 0, busy.stderr);
    assert.ok(existsSync(join(root, stale)), "a busy lock skips the prune: the other run may be executing that tree");
  } finally {
    holder.stdin!.end();
  }
  await new Promise((done) => holder.once("exit", done));
  const after = runPrune(root, join(dir, "absent"), []);
  assert.equal(after.status, 0, after.stderr);
  assert.ok(!existsSync(join(root, stale)), "the next run, with the lock free, prunes it");
});

test("the provisioning setup every runner invokes prunes the superseded trees, running from the tree it keeps", () => {
  // The run that installs this version still executes the runner installed by the generation before it, so the prune must
  // live on the path every runner invokes (ops/vm/setup.sh), not only on one a new runner would reach. This runs that
  // script's head for real, with the package manager and install(1) stubbed and every /etc path redirected into the temp tree.
  const script = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  const firstApt = script.search(/^apt-get -y install ca-certificates/m);
  assert.ok(firstApt > 0);
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-vm-"));
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "ops/vm"), { recursive: true });
  mkdirSync(join(tree, "ops/lib"), { recursive: true });
  const etc = join(dir, "etc");
  mkdirSync(join(etc, "apt/apt.conf.d"), { recursive: true });
  mkdirSync(join(etc, "needrestart"), { recursive: true });
  writeFileSync(join(etc, "os-release"), "UBUNTU_CODENAME=noble\nVERSION_CODENAME=noble\n");
  copyFileSync(join(repo, "ops/vm/pins.json"), join(tree, "ops/vm/pins.json"));
  copyFileSync(helper, join(tree, "ops/lib/kernel-exports.sh"));
  writeFileSync(join(tree, "ops/vm/setup.sh"), script.slice(0, firstApt).replaceAll("/etc/", `${etc}/`));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "install"), '#!/bin/bash\n[[ " $* " == *" -d "* ]] && mkdir -p "${@: -1}" || cp "${@: -2:1}" "${@: -1}"\n', { mode: 0o755 });
  writeFileSync(join(bin, "apt-get"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "apt-cache"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const root = join(dir, "kernel");
  mkdirSync(root);
  const current = tree; // the script runs from this tree, so the prune must keep it
  const stale = sha("6");
  mkdirSync(join(root, stale, ".deepsec"), { recursive: true });
  writeFileSync(join(root, stale, ".deepsec/bun.lock"), "tar@7.5.23\n");
  const r = spawnSync("bash", [join(tree, "ops/vm/setup.sh")], {
    encoding: "utf8",
    cwd: tree,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      AIDENHQ_USER: "alice",
      AIDENHQ_CHECKOUT: tree,
      AIDENHQ_KERNEL_ROOT: root,
      AIDENHQ_HOST_SETUP_ENV: join(dir, "aidenhq-host-setup"),
      AIDENHQ_SETUP_LOCK: join(dir, "setup.lock"),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(root, stale)), "the old export is gone after the provisioning run");
  assert.ok(existsSync(current), "the tree it runs from is kept");
});

test("a change to the prune helper alone re-runs host provisioning", () => {
  // Provisioning runs only when its input hash moves. The helper is sourced by ops/vm/setup.sh, so a release that fixes
  // only the helper must still change the hash (ops/vm/host-setup-hash.sh lists it).
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-hash-"));
  for (const sub of ["ops/vm", "ops/lib", "ops/units", "services/computer/image/gitleaks"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const f of ["ops/vm/host-setup-hash.sh", "ops/vm/setup.sh", "ops/vm/host-setup-run.sh", "ops/vm/pins.json", "ops/vm/computer-net.sh", "ops/vm/canary-net.sh", "ops/vm/public-fw.sh", "ops/vm/ufw-rules.sh", "ops/vm/kernel-updates.sh", "ops/vm/cutover-run.sh", "ops/lib/kernel-exports.sh"]) {
    copyFileSync(join(repo, f), join(dir, f));
  }
  copyFileSync(join(repo, "services/computer/image/gitleaks/go.mod"), join(dir, "services/computer/image/gitleaks/go.mod"));
  copyFileSync(join(repo, "services/computer/image/gitleaks/go.sum"), join(dir, "services/computer/image/gitleaks/go.sum"));
  for (const f of readFileSync(join(repo, "ops/vm/host-setup-hash.sh"), "utf8").matchAll(/ops\/units\/([\w.-]+)/g)) {
    copyFileSync(join(repo, "ops/units", f[1]!), join(dir, "ops/units", f[1]!));
  }
  const hash = () => spawnSync("bash", [join(dir, "ops/vm/host-setup-hash.sh"), "alice", "public"], { encoding: "utf8" });
  const before = hash();
  assert.equal(before.status, 0, before.stderr);
  writeFileSync(join(dir, "ops/lib/kernel-exports.sh"), readFileSync(join(dir, "ops/lib/kernel-exports.sh"), "utf8") + "\n# a later release\n");
  const after = hash();
  assert.equal(after.status, 0, after.stderr);
  assert.notEqual(after.stdout, before.stdout, "the helper is a provisioning input");
});

test("the runner takes the setup lock before it exports, so a concurrent setup cannot prune the tree it writes", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  const lock = runner.indexOf("flock -w 1200 9");
  const exported = runner.indexOf('if [ ! -d "$KROOT/$sha" ]');
  const sourced = runner.indexOf('. "$KROOT/$sha/ops/lib/kernel-exports.sh"');
  assert.ok(lock >= 0 && exported > lock, "the lock comes before the export");
  assert.ok(sourced > runner.indexOf('[ "$trusted" = 1 ] || die'), "only a trusted commit's helper is sourced");
});

test("both export writers call the prune, from the verified tree, after the runner trusted that commit", () => {
  const runner = readFileSync(join(repo, "ops/vm/host-setup-run.sh"), "utf8");
  const exportLine = runner.indexOf('mv "$tmp/tree" "$KROOT/$sha"');
  const trusted = runner.indexOf('[ "$trusted" = 1 ] || die');
  const sourced = runner.indexOf('. "$KROOT/$sha/ops/lib/kernel-exports.sh"');
  assert.ok(exportLine >= 0 && trusted > exportLine, "the runner exports, then trusts the commit");
  assert.ok(sourced > trusted, "the commit is trusted before code from its tree is sourced");
  assert.match(runner, /prune_kernel_exports "\$KROOT\/\$sha"/);

  const setup = readFileSync(join(repo, "ops/setup.sh"), "utf8");
  // The lock is taken before the export is selected or published, and carried across the re-exec that runs from it.
  const flock = setup.indexOf("flock -n 9");
  const publish = setup.indexOf('mv "$tmp/tree" "$KROOT/$sha"');
  const exec = setup.indexOf('exec bash "$KROOT/$sha/ops/setup.sh"');
  const prune = setup.indexOf("prune_kernel_exports");
  assert.ok(flock >= 0 && flock < publish, "the lock is taken before the export is published");
  assert.ok(flock < exec, "and before the export is executed");
  assert.ok(prune > flock, "ops/setup.sh prunes under its own lock, so no running tree is removed");
  assert.match(setup, /\. "\$SRC\/ops\/lib\/kernel-exports\.sh"/, "the helper comes from the verified tree, not the checkout");
  assert.match(setup, /\/run\/aidenhq-setup\.lock/, "the lock sits directly under root's /run, not world-writable /run/lock");
});

test("the setup lock lives in a root-controlled directory, in every caller", () => {
  for (const f of ["ops/setup.sh", "ops/vm/host-setup-run.sh", "ops/lib/kernel-exports.sh"]) {
    const text = readFileSync(join(repo, f), "utf8");
    assert.doesNotMatch(text, /\/run\/lock\/aidenhq-setup\.lock/, `${f} does not use the world-writable /run/lock`);
    assert.match(text, /\/run\/aidenhq-setup\.lock/, `${f} uses the root-owned lock`);
  }
});

test("the provisioning setup every runner executes prunes, so the run that installs this version clears old exports", () => {
  const vm = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
  const prune = vm.indexOf("prune_kernel_exports");
  const apt = vm.search(/^apt-get -y install ca-certificates/m);
  assert.ok(prune >= 0 && prune < apt, "before it installs anything");
  assert.match(vm, /AIDENHQ_SETUP_LOCKED="\$\{AIDENHQ_SETUP_LOCKED:-0\}" prune_kernel_exports "\$tree"/);
  // Once the record holds the commit this run provisioned, prune against it too: nothing runs setup again for a host whose
  // provisioning inputs did not change, so the export the old record named would otherwise survive.
  const record = vm.indexOf('AIDENHQ_HOST_SETUP_APPLIED=%s');
  const written = vm.indexOf('>"$unit_env"', record);
  const after = vm.indexOf("prune_kernel_exports", written);
  assert.ok(record >= 0 && written > record, "the applied record is written");
  assert.ok(after > written, "the second prune runs after the record is written");
});

test("the second prune clears the export the previous applied record named", () => {
  // The upgrade case: the old record names the tree that holds the stale lockfile; after setup records its own commit,
  // that tree is superseded and must go while the tree this run executes stays. Drives the helper exactly as
  // ops/vm/setup.sh's second call does (the record already written), so the order is under test.
  const dir = mkdtempSync(join(tmpdir(), "kernel-exports-applied-"));
  const root = join(dir, "kernel");
  mkdirSync(root);
  const current = sha("7");
  const old = sha("8");
  for (const s of [current, old]) mkdirSync(join(root, s));
  const env = join(dir, "aidenhq-host-setup");
  writeFileSync(env, `AIDENHQ_HOST_SETUP_APPLIED=${old}\n`);
  const first = runPrune(root, env, [current]);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(existsSync(join(root, old)), "before the record moves, the old applied export is kept");
  writeFileSync(env, `AIDENHQ_HOST_SETUP_APPLIED=${current}\n`);
  const second = runPrune(root, env, [current]);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(existsSync(join(root, current)), "the tree this run executes stays");
  assert.ok(!existsSync(join(root, old)), "after the record moves, the superseded export is pruned");
});


