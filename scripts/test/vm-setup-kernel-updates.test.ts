// ops/vm/kernel-updates.sh and its units: a host takes kernel packages from the distro's -updates pocket and prunes the
// kernels a new one supersedes, without admitting the whole pocket to unattended-upgrades. The script runs against a stub
// apt-get in a temp tree, so no root and no package change is needed; setup and the reprovision hash are read as text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const script = readFileSync(join(repo, "ops/vm/kernel-updates.sh"), "utf8");
const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");
const hash = readFileSync(join(repo, "ops/vm/host-setup-hash.sh"), "utf8");
const service = readFileSync(join(repo, "ops/units/aidenhq-kernel-updates.service"), "utf8");
const timer = readFileSync(join(repo, "ops/units/aidenhq-kernel-updates.timer"), "utf8");

// The script with a stub apt-get that logs its argv (one call per line) and exits what `fails` names, so the run's steps,
// its order and its failure semantics are all observable without root.
function run(fails: string[] = []) {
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
    "-o DPkg::Lock::Timeout=600 update",
    "-o DPkg::Lock::Timeout=600 -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade ^linux",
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
  let r = run(["update"]);
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.calls, ["-o DPkg::Lock::Timeout=600 update", "-o DPkg::Lock::Timeout=600 -y autoremove --purge"]);

  // A failed install still prunes, and the unit fails so the failure is visible.
  r = run(["install"]);
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.calls, [
    "-o DPkg::Lock::Timeout=600 update",
    "-o DPkg::Lock::Timeout=600 -y --no-remove -o Dpkg::Options::=--force-confold install --only-upgrade ^linux",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);

  // A failed prune fails the unit too, and the install before it has already run.
  r = run(["autoremove"]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /kernel-updates: .*autoremove/);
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
  assert.match(timer, /^OnCalendar=\*-\*-\* 04:30$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

test("the reprovision hash lists the new script and both units, so a host picks the change up", () => {
  for (const f of ["ops/vm/kernel-updates.sh", "ops/units/aidenhq-kernel-updates.service", "ops/units/aidenhq-kernel-updates.timer"]) {
    assert.ok(hash.includes(f), `${f} is in ops/vm/host-setup-hash.sh`);
  }
  // The script is in the hash's script group and the units in its unit group: the hash covers setup's own inputs, not a
  // file setup never installs.
  const body = hash.slice(hash.indexOf("{"), hash.indexOf("} | sha256sum"));
  for (const f of ["ops/vm/kernel-updates.sh", "ops/units/aidenhq-kernel-updates.service", "ops/units/aidenhq-kernel-updates.timer"]) {
    assert.ok(body.includes(f), `${f} is inside the hashed list`);
  }
});
