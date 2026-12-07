// ops/vm/kernel-updates.sh and its units: a host takes kernel packages from the distro's -updates pocket and prunes the
// kernels a new one supersedes, without admitting the whole pocket to unattended-upgrades. The script runs against a stub
// apt-get in a temp tree, so no root and no package change is needed; setup and the reprovision hash are read as text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = readFileSync(join(repo, "ops/vm/kernel-updates.sh"), "utf8");
const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
const service = readFileSync(join(repo, "ops/units/aidenhq-kernel-updates.service"), "utf8");
const timer = readFileSync(join(repo, "ops/units/aidenhq-kernel-updates.timer"), "utf8");

// The script with stub apt-get, dpkg-query and apt-mark: apt-get logs its argv (one call per line) and exits what `fails`
// names; `installed` is the host's linux* packages and `held` the ones apt-mark reports held. So the run's steps, its order,
// its targets and its failure semantics are all observable without root or a real dpkg database.
function run(opts: { fails?: string[]; installed?: string[]; held?: string[] } = {}) {
  const fails = opts.fails ?? [];
  const installed = opts.installed ?? ["linux-image-test", "linux-meta", "linux-tools-common"];
  const held = opts.held ?? [];
  const dir = mkdtempSync(join(tmpdir(), "kernel-updates-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls");
  writeFileSync(log, "");
  // The failure check is generated, not shell-parsed: one `case` arm per step the test fails.
  const failArms = fails.map((f) => `    *" ${f} "*) exit 1 ;;`).join("\n");
  writeFileSync(
    join(bin, "apt-get"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >>'${log}'
case " $* " in
${failArms}
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "dpkg-query"), `#!/usr/bin/env bash\nprintf '%s\\n' ${installed.map((p) => `'${p}'`).join(" ") || "''"}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "apt-mark"), `#!/usr/bin/env bash\nprintf '%s\\n' ${held.map((p) => `'${p}'`).join(" ") || "''"}\n`, { mode: 0o755 });
  const r = spawnSync("bash", [join(repo, "ops/vm/kernel-updates.sh")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

test("one run refreshes the lists, upgrades the installed linux* packages only, then prunes superseded kernels", () => {
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, [
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta linux-tools-common",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);
  // A package-changing apt call waits out a concurrent run rather than failing the day's work, and a conffile prompt
  // is never waited on: the held vendor packages keep their configuration.
  assert.match(script, /apt-get -o DPkg::Lock::Timeout=600 "\$@"/);
  assert.match(script, /^export NEEDRESTART_SUSPEND=1$/m, "needrestart restarts nothing (a user@ manager included)");
  assert.match(script, /^export DEBIAN_FRONTEND=noninteractive$/m);
});

test("a failed list refresh skips the install but still prunes, and a failing step fails the run", () => {
  // Stale lists are no basis for an install, but retired kernels are still pruned: the prune is the second half of the job.
  let r = run({ fails: ["update"] });
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.calls, ["-o DPkg::Lock::Timeout=600 update --error-on=any", "-o DPkg::Lock::Timeout=600 -y autoremove --purge"]);

  // A failed install still prunes, and the unit fails so the failure is visible.
  r = run({ fails: ["install"] });
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.calls, [
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta linux-tools-common",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);

  // A failed prune fails the unit too, and the install before it has already run.
  r = run({ fails: ["autoremove"] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /kernel-updates: .*autoremove/);
});

test("a held linux* package is left out of the upgrade, so it never fails the whole day's kernel", () => {
  // apt-get refuses the whole `-y` transaction when one requested package is held ("held packages were changed"), so an
  // operator's hold on one linux-* would stop the unrelated kernel update. The held name is dropped from the targets; it keeps
  // its version (hold is never lifted) and the rest of the day's kernel still installs.
  const r = run({ held: ["linux-firmware"], installed: ["linux-firmware", "linux-image-test", "linux-meta"] });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, [
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);
  // Nothing to upgrade is not an error: an apt-get install with no targets would change no kernel and could fail the unit.
  const all = run({ held: ["linux-image-test", "linux-meta", "linux-tools-common"] });
  assert.equal(all.status, 0, all.out);
  assert.deepEqual(all.calls, ["-o DPkg::Lock::Timeout=600 update --error-on=any", "-o DPkg::Lock::Timeout=600 -y autoremove --purge"]);
  assert.match(all.out, /no linux\* packages to upgrade/);
});

test("setup installs the script and both units, enables the timer, and keeps the manual reboot", () => {
  assert.match(setup, /^install -m 0755 "\$src\/kernel-updates\.sh" \/usr\/local\/sbin\/aidenhq-kernel-updates$/m);
  assert.match(setup, /^install -m 0644 "\$src\/\.\.\/units\/aidenhq-kernel-updates\.service" \/etc\/systemd\/system\/aidenhq-kernel-updates\.service$/m);
  assert.match(setup, /^install -m 0644 "\$src\/\.\.\/units\/aidenhq-kernel-updates\.timer" \/etc\/systemd\/system\/aidenhq-kernel-updates\.timer$/m);
  assert.match(setup, /^systemctl enable --now aidenhq-kernel-updates\.timer$/m, "a timer enabled alone would wait for the next reboot");
  // Automatic-Reboot stays "false" and NEEDRESTART_SUSPEND stays exported: the kernel update never reboots the host.
  assert.match(setup, /Unattended-Upgrade::Automatic-Reboot "false";/);
  assert.match(setup, /^export NEEDRESTART_SUSPEND=1$/m);
  // The unit runs the installed script as a bounded root oneshot, and the timer keeps it periodic.
  assert.match(service, /^ExecStart=\/usr\/local\/sbin\/aidenhq-kernel-updates$/m);
  assert.match(service, /^Type=oneshot$/m);
  assert.ok(Number(/^TimeoutStartSec=(\d+)min$/m.exec(service)?.[1]) >= 30, "above an apt install and an initramfs rebuild");
  // Every linux* candidate stays on the distro: the pin lifts its pockets above a third-party repo's (500) at 990, below 1000
  // so a newer installed kernel is never downgraded. It names the Origin, not `-updates` alone: a kernel published only to
  // -security must still win, so a `-updates`-only pin is a security regression and the test refuses it.
  assert.match(setup, /^cat >\/etc\/apt\/preferences\.d\/52aidenhq-kernel-updates <<CONF$/m);
  assert.match(setup, /^Package: linux\*$/m);
  assert.match(setup, /^Pin: release o=\$\{distro\},n=\$\{codename\}$/m, "the host's own release: -updates and -security, not another release of the same Origin");
  assert.doesNotMatch(setup, /^Pin: release .*\ba=\$\{codename\}-(updates|security)$/m, "a -updates-only pin would hold back a newer -security kernel");
  assert.match(setup, /^Pin-Priority: 990$/m);
  assert.doesNotMatch(setup, /^Pin-Priority: 10\d\d$/m, "at 1000+ apt would downgrade a newer installed kernel");
  assert.match(timer, /^OnCalendar=\*-\*-\* 04:30$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

test("the reprovision hash covers the new script and both units, so a host picks the change up", () => {
  // A checkout of the hash script's inputs: the hash runs there, and appending to any of the new files alone must move it.
  // Naming the files in the script is not enough — a file outside the hashed block would leave every host on its old setup.
  const dir = mkdtempSync(join(tmpdir(), "kernel-updates-hash-"));
  const files = [
    "ops/vm/host-setup-hash.sh", "ops/vm/setup.sh", "ops/vm/host-setup-run.sh", "ops/lib/kernel-exports.sh",
    "ops/vm/pins.json", "ops/vm/computer-net.sh", "ops/vm/canary-net.sh", "ops/vm/public-fw.sh", "ops/vm/ufw-rules.sh",
    "ops/vm/kernel-updates.sh", "services/computer/image/gitleaks/go.mod", "services/computer/image/gitleaks/go.sum",
    "ops/units/aidenhq-thp.service", "ops/units/aidenhq-computer-net.service", "ops/units/aidenhq-ci-net.service",
    "ops/units/aidenhq-canary-net.service", "ops/units/aidenhq-apps-tools-net.service", "ops/units/aidenhq-public-fw.service",
    "ops/units/aidenhq-public-fw-reload.service", "ops/units/aidenhq-kernel-updates.service",
    "ops/units/aidenhq-kernel-updates.timer", "ops/units/aidenhq-public-fw.path", "ops/units/aidenhq-host-setup.service",
    "ops/units/aidenhq-host-setup.path",
  ];
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  // The fixture names every input the hash reads: a file it leaves out makes the script exit non-zero, never just hash less.
  const h = () => spawnSync("bash", [join(dir, "ops/vm/host-setup-hash.sh"), "mudit", "tailscale", "0", "0"], { cwd: dir, encoding: "utf8" });
  const beforeRun = h();
  assert.equal(beforeRun.status, 0, beforeRun.stderr);
  const before = beforeRun.stdout.trim();
  assert.match(before, /^[0-9a-f]{64}$/);
  for (const f of ["ops/vm/kernel-updates.sh", "ops/units/aidenhq-kernel-updates.service", "ops/units/aidenhq-kernel-updates.timer"]) {
    writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8") + "\n# changed\n");
    const changed = h();
    assert.equal(changed.status, 0, changed.stderr);
    assert.notEqual(changed.stdout.trim(), before, `changing ${f} changes the hash`);
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  const restored = h();
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(restored.stdout.trim(), before, "restored inputs hash alike");
});
