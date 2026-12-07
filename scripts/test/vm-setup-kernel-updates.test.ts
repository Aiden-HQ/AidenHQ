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

// The script with stub apt-get, dpkg-query and apt-cache: apt-get logs its argv (one call per line) and exits what `fails`
// names; `installed` is the host's linux* packages, each `status:name` or a bare name for an installed `ii ` one: `rc:name` is
// a kernel `apt remove` left configured only, `hi:name` one held with `apt-mark hold`. apt-cache answers `policy` for the
// scoped view: `candidate` names the packages with a linux* candidate there, every other target gets "(none)" (a vendor-only
// kernel). So the run's steps, its order, its targets and its failure semantics are all observable without root, a real dpkg
// database or real package mirrors.
function run(opts: { fails?: string[]; installed?: string[]; candidate?: string[]; policyFails?: boolean } = {}) {
  const fails = opts.fails ?? [];
  const installed = opts.installed ?? ["linux-image-test", "linux-meta", "linux-tools-common"];
  // Every installed linux* package has a candidate in the scoped view unless the test names the ones that do not.
  const candidate = opts.candidate ?? installed.map((e) => e.replace(/^[a-z]+:/, ""));
  // dpkg-query's ${db:Status-Abbrev} is three chars (desired, status, error): `ii `, `hi `, `rc `.
  const dpkgLines = installed.map((e) => {
    // Split at the FIRST colon only: the status prefix, then the package name as dpkg prints it (`linux-libc-dev:amd64`
    // keeps its architecture, which the target must keep too).
    const at = e.indexOf(":");
    const [s, name] = at < 0 ? ["ii", e] : [e.slice(0, at), e.slice(at + 1)];
    return `${s} \t${name}`;
  });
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
  writeFileSync(join(bin, "dpkg-query"), `#!/usr/bin/env bash\nprintf '%s\\n' ${dpkgLines.map((l) => `'${l}'`).join(" ") || "''"}\n`, { mode: 0o755 });
  // apt-cache policy, one stanza per requested package: the script asks once, for the installed linux* names, and drops the
  // ones this stub calls "(none)" — apt-get would refuse the whole install for any such explicit target.
  writeFileSync(
    join(bin, "apt-cache"),
    `#!/usr/bin/env bash
${opts.policyFails ? "echo 'apt-cache: boom' >&2\nexit 1" : ""}
# apt-cache prints a Multi-Arch package by its bare name even when asked for linux-x:amd64, as real apt does.
for p in "$@"; do
  bare="\${p%%:*}"
  case " ${candidate.map((c) => c.replace(/:[^:]*$/, "")).join(" ")} " in
    *" $bare "*) printf '%s:\\n  Installed: 1\\n  Candidate: 2\\n  Version table:\\n' "$bare" ;;
    *) printf '%s:\\n  Installed: 1\\n  Candidate: (none)\\n  Version table:\\n' "$bare" ;;
  esac
done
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
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -o Dir::Etc::preferences=/etc/apt/aidenhq-kernel-updates.preferences -o Dir::Etc::preferencesparts= -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta linux-tools-common",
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
    "-o DPkg::Lock::Timeout=600 -o Dir::Etc::preferences=/etc/apt/aidenhq-kernel-updates.preferences -o Dir::Etc::preferencesparts= -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta linux-tools-common",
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
  const r = run({ installed: ["hi:linux-firmware", "linux-image-test", "linux-meta"] });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.calls, [
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -o Dir::Etc::preferences=/etc/apt/aidenhq-kernel-updates.preferences -o Dir::Etc::preferencesparts= -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test linux-meta",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);
  // Nothing to upgrade is not an error: an apt-get install with no targets would change no kernel and could fail the unit.
  const all = run({ installed: ["hi:linux-image-test", "hi:linux-meta", "hi:linux-tools-common"] });
  assert.equal(all.status, 0, all.out);
  assert.deepEqual(all.calls, ["-o DPkg::Lock::Timeout=600 update --error-on=any", "-o DPkg::Lock::Timeout=600 -y autoremove --purge"]);
  assert.match(all.out, /no linux\* packages to upgrade/);
});

test("a configured-only kernel and a Multi-Arch hold are both read from dpkg status, not asked of apt-get", () => {
  // A removed-but-configured kernel (`rc `) is no longer a target: apt-get rejects the whole install with "has no
  // installation candidate" before --only-upgrade can skip it, so it must be filtered out of the query's names.
  const r = run({ installed: ["linux-image-test", "linux-meta", "rc:linux-image-7.0.0-40-generic"] });
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.calls[1].includes("linux-image-7.0.0-40-generic"), r.calls[1]);
  assert.match(r.calls[1], / install --only-upgrade linux-image-test linux-meta$/);
  assert.ok(r.calls[1].includes("--mark-auto"), "an explicit target must keep APT's automatic-install marks");
  assert.match(r.calls[1], /-o Dir::Etc::preferences=\/etc\/apt\/aidenhq-kernel-updates\.preferences/);
  // A Multi-Arch hold is read from dpkg's own status, not matched by name against apt-mark: dpkg lists the held package as
  // `linux-libc-dev:amd64` with `hi `, apt-mark would name the bare `linux-libc-dev`, and an exact name match would miss it
  // and ask apt-get to change it (which refuses the whole transaction). The status filter drops it by the `h`.
  const held = run({ installed: ["linux-image-test", "hi:linux-libc-dev:amd64"] });
  assert.equal(held.status, 0, held.out);
  assert.match(held.calls[1], / install --only-upgrade linux-image-test$/);
});

test("a Multi-Arch kernel target keeps its architecture through the candidate check", () => {
  // dpkg says `linux-libc-dev:amd64`; apt-cache prints it bare, and the name that reaches apt-get must still be the full
  // `:amd64` one: taking apt-cache's form would drop the architecture from the upgrade.
  const r = run({ installed: ["linux-image-test", "ii:linux-libc-dev:amd64"], candidate: ["linux-image-test", "linux-libc-dev"] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls[1], / install --only-upgrade linux-image-test linux-libc-dev:amd64$/);
});

test("a vendor-only kernel is not requested, and a failed policy read fails the run", () => {
  // A kernel the host's distro does not carry (Liquorix and the like, Origin LP-PPA-…) has no 990 version, and the 990 pins
  // only rank versions; the scoped view's `Pin: release *` at -1 is what leaves it without a candidate. naming it an explicit
  // target would make apt-get refuse the whole install ("has no installation candidate"), so it is dropped like a held name.
  const r = run({ installed: ["linux-image-test", "linux-image-liquorix-amd64"], candidate: ["linux-image-test"] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls[1], / install --only-upgrade linux-image-test$/);
  assert.ok(!r.calls[1].includes("liquorix"), r.calls[1]);
  // A host whose only linux* kernel is one the distro does not carry does no install at all, but still prunes.
  const vendor = run({ installed: ["linux-image-liquorix-amd64"], candidate: [] });
  assert.equal(vendor.status, 0, vendor.out);
  assert.deepEqual(vendor.calls, ["-o DPkg::Lock::Timeout=600 update --error-on=any", "-o DPkg::Lock::Timeout=600 -y autoremove --purge"]);
  assert.match(vendor.out, /no linux\* package has a candidate/);
  // A failing apt-cache is a broken apt, not "nothing to upgrade": it fails the run (the unit is visible) and the prune runs.
  const broken = run({ policyFails: true });
  assert.equal(broken.status, 1, broken.out);
  assert.match(broken.out, /apt-cache policy failed/);
  assert.ok(!broken.calls.some((c) => c.includes("install")), broken.calls.join("\n"));
  assert.match(broken.calls.at(-1)!, / autoremove --purge$/);
});

test("setup writes the timer's scoped preference, whose catch-all comes after the 990 lifts", () => {
  // The timer reads this file as its only preferences file, so only the host's own pockets can supply a linux* candidate.
  assert.match(setup, />\/etc\/apt\/aidenhq-kernel-updates\.preferences$/m);
  assert.match(script, /^prefs=\/etc\/apt\/aidenhq-kernel-updates\.preferences$/m);
  assert.match(script, /^scoped=\(-o "Dir::Etc::preferences=\$prefs" -o Dir::Etc::preferencesparts=\)$/m, "the host's preferences.d must not leak into the scoped view");
  // apt applies the first matching rule: a catch-all before the 990 lifts would take every version, the host's own included.
  const redirect = setup.indexOf(">/etc/apt/aidenhq-kernel-updates.preferences");
  assert.ok(redirect > 0, "setup writes the scoped file");
  const scoped = setup.slice(setup.lastIndexOf("{", redirect), redirect);
  assert.match(scoped, /Pin: release o=%s,%s\\nPin-Priority: 990/, "the 990 lifts are written");
  const catchAll = scoped.indexOf("Pin: release *");
  assert.ok(catchAll > 0, "the scoped file needs its catch-all");
  assert.ok(scoped.indexOf("Pin-Priority: -1", catchAll) > 0, "the catch-all excludes every other origin from a linux* candidate");
  // The prune is never run under the scoped view: it looks at what is installed, not at what could be installed.
  assert.match(script, /^run apt_get -y autoremove --purge$/m);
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
  // Every linux* candidate stays on the distro: base, -updates and -security all pinned at 990 — above another repo's 500,
  // below 1000 (no downgrade) — so the newest official kernel wins whichever pocket it is in. Only one identifier tells each
  // pocket apart from -backports/-proposed and another release of the same Origin: Ubuntu's share the Codename and differ by
  // Suite (a=), Debian's differ by Codename (n=) while Suite is the moving stable/oldstable.
  assert.match(setup, /^case "\$distro" in$/m);
  assert.match(setup, /ubuntu\) kernel_pockets="a=\$\{codename\} a=\$\{codename\}-updates a=\$\{codename\}-security" ;;/m);
  assert.match(setup, /\*\) kernel_pockets="n=\$\{codename\} n=\$\{codename\}-updates n=\$\{codename\}-security" ;;/m);
  assert.match(setup, /^\s*printf 'Package: linux\*\\nPin: release o=%s,%s\\nPin-Priority: 990\\n\\n'/m);
  assert.doesNotMatch(setup, /^Pin-Priority: 10\d\d$/m, "at 1000+ apt would downgrade a newer installed kernel");
  // The install keeps APT's automatic-install marks and reads the scoped view, so an upgraded kernel image stays autoremovable.
  assert.match(script, /--mark-auto/);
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
