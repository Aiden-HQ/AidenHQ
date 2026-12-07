// ops/vm/setup.sh's unattended-upgrades block and the kernel cleanup units: kernel security updates reach the host from the
// distro's -updates pocket, and superseded kernel package sets leave on a daily timer. The blocks are sliced verbatim from
// setup.sh and run against stubs in a temp tree (no root, no host change), so the test exercises the code that writes the
// config and installs the units, not a copy of it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const setup = readFileSync(join(repo, "ops/vm/setup.sh"), "utf8");

// The release/distro read, then the config writes, then the unit installs: three slices of the real script.
const slice = (from: string, to: string) => {
  const start = setup.indexOf(from);
  const end = setup.indexOf(to, start);
  assert.ok(start > 0 && end > start, `the block from ${JSON.stringify(from)} to ${JSON.stringify(to)} is in setup.sh`);
  return setup.slice(start, end);
};
const release = slice('codename="$( . /etc/os-release', "case \"$codename\" in");
const config = slice("# Security updates install by themselves", "# systemd-journal:");
const units = slice('install -m 0644 "$src/../units/aidenhq-thp.service"', "\n\n# Agent computers:");

// Runs a slice with every /etc path under a temp tree. `install` copies, `systemctl` logs, `die` fails loudly; the release
// read sees the test's os-release, as the install target would see its own.
function runSlice(body: string, osRelease: string) {
  const dir = mkdtempSync(join(tmpdir(), "vm-kernel-"));
  const etc = join(dir, "etc");
  const bin = join(dir, "bin");
  mkdirSync(join(etc, "apt", "apt.conf.d"), { recursive: true });
  mkdirSync(join(etc, "apt", "preferences.d"), { recursive: true });
  mkdirSync(join(etc, "systemd", "system"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(etc, "os-release"), osRelease);
  writeFileSync(join(bin, "install"),
    '#!/bin/bash\nif [[ " $* " == *" -d "* ]]; then mkdir -p "${@: -1}"; else cp "${@: -2:1}" "${@: -1}"; fi\n', { mode: 0o755 });
  writeFileSync(join(bin, "systemctl"), `#!/bin/bash\nprintf '%s\\n' "$*" >>'${join(dir, "systemctl.log")}'\n`, { mode: 0o755 });
  const script = [
    "set -euo pipefail",
    'die() { echo "$*" >&2; exit 2; }',
    "supported=test",
    `src=${join(repo, "ops/vm")}`,
    release.replaceAll("/etc/", `${etc}/`),
    `case "$codename" in jammy|noble|resolute|bookworm|trixie) ;; *) die "unsupported $codename" ;; esac`,
    body.replaceAll("/etc/", `${etc}/`),
  ].join("\n");
  const run = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}` } });
  return { dir, etc, run, systemctl: () => readFileSync(join(dir, "systemctl.log"), "utf8") };
}

test("the -updates pocket is admitted for kernels and the reboot stays manual", () => {
  const { etc, run } = runSlice(config, "ID=ubuntu\nVERSION_CODENAME=resolute\nUBUNTU_CODENAME=resolute\n");
  assert.equal(run.status, 0, `the config block ran: ${run.stderr}`);
  const unattended = readFileSync(join(etc, "apt/apt.conf.d/52aidenhq-unattended"), "utf8");
  // The macros are literal: unattended-upgrades substitutes them from the host's own os-release at run time. The field is
  // the same one the pin uses: Ubuntu names the pocket in the Suite (a=, ${distro_codename}-updates), Debian in the Codename
  // (n=, ${distro_codename}-updates); a fixed a= would miss Debian, a fixed n= would miss Ubuntu.
  assert.match(unattended, /^Unattended-Upgrade::Origins-Pattern \{ "o=\$\{distro_id\},a=\$\{distro_codename\}-updates"; \};$/m);
  assert.match(unattended, /^Unattended-Upgrade::Automatic-Reboot "false";$/m);
});

test("the preferences pin admits linux* from -updates and pins every other package out of it, in that order", () => {
  const { etc, run } = runSlice(config, "ID=ubuntu\nVERSION_CODENAME=resolute\nUBUNTU_CODENAME=resolute\n");
  assert.equal(run.status, 0, `the config block ran: ${run.stderr}`);
  const prefs = readFileSync(join(etc, "apt/preferences.d/52aidenhq-kernel-updates"), "utf8");
  // The distro id and codename are substituted at write time: apt's Pin must name this host's own release.
  assert.match(prefs, /^Package: linux\*$/m);
  assert.match(prefs, /^Pin: release o=Ubuntu,a=resolute-updates$/m);
  // apt takes the first matching specific-form record: linux* at 500 must come before the * record at -1.
  const linux = prefs.indexOf("Package: linux*");
  const all = prefs.indexOf("Package: *");
  assert.ok(linux >= 0 && all > linux, "the linux* record comes first");
  const first = prefs.slice(linux, all);
  const second = prefs.slice(all);
  assert.match(first, /^Pin-Priority: 500$/m, "kernels stay installable from -updates");
  assert.match(second, /^Pin-Priority: -1$/m, "everything else from -updates is pinned out");
  assert.match(second, /^Pin: release o=Ubuntu,a=resolute-updates$/m, "the * record names the same pocket");
});

test("a Debian host names the pocket by Codename, which is where Debian's -updates lives", () => {
  // Debian's bookworm-updates Release is Suite: oldstable-updates, Codename: bookworm-updates, so a= would match nothing.
  const { etc, run } = runSlice(config, "ID=debian\nVERSION_CODENAME=bookworm\n");
  assert.equal(run.status, 0, `the config block ran: ${run.stderr}`);
  const prefs = readFileSync(join(etc, "apt/preferences.d/52aidenhq-kernel-updates"), "utf8");
  assert.match(prefs, /^Pin: release o=Debian,n=bookworm-updates$/m);
  const unattended = readFileSync(join(etc, "apt/apt.conf.d/52aidenhq-unattended"), "utf8");
  assert.match(unattended, /^Unattended-Upgrade::Origins-Pattern \{ "o=\$\{distro_id\},n=\$\{distro_codename\}-updates"; \};$/m);
});

test("setup installs the cleanup service and timer and enables the timer", () => {
  const { etc, run, systemctl } = runSlice(units, "ID=ubuntu\nVERSION_CODENAME=resolute\nUBUNTU_CODENAME=resolute\n");
  assert.equal(run.status, 0, `the unit block ran: ${run.stderr}`);
  for (const unit of ["aidenhq-kernel-cleanup.service", "aidenhq-kernel-cleanup.timer"]) {
    assert.equal(readFileSync(join(etc, "systemd/system", unit), "utf8"),
      readFileSync(join(repo, "ops/units", unit), "utf8"), `${unit} is installed byte for byte`);
  }
  assert.match(systemctl(), /^enable --now aidenhq-thp aidenhq-kernel-cleanup\.timer$/m);
});

test("the timer is daily and its service runs apt-get autoremove --purge as root", () => {
  const timer = readFileSync(join(repo, "ops/units/aidenhq-kernel-cleanup.timer"), "utf8");
  assert.match(timer, /^OnCalendar=daily$/m);
  assert.match(timer, /^Persistent=true$/m);
  const service = readFileSync(join(repo, "ops/units/aidenhq-kernel-cleanup.service"), "utf8");
  // Run the unit's own ExecStart against a stub: the command it actually invokes, with the environment it sets.
  const exec = service.match(/^ExecStart=(.+)$/m)?.[1];
  assert.ok(exec, "the service has an ExecStart");
  const dir = mkdtempSync(join(tmpdir(), "vm-kernel-exec-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "apt-get"), `#!/bin/bash\nprintf 'env=%s|%s args=%s\\n' "\${DEBIAN_FRONTEND:-}" "\${NEEDRESTART_SUSPEND:-}" "$*" >'${join(dir, "call")}'\n`, { mode: 0o755 });
  const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}` };
  for (const line of service.split("\n")) {
    const m = line.match(/^Environment=(\w+)=(.*)$/);
    if (m) env[m[1]!] = m[2]!;
  }
  const run = spawnSync("bash", ["-c", exec.replace("/usr/bin/apt-get", join(bin, "apt-get"))], { encoding: "utf8", env });
  assert.equal(run.status, 0, run.stderr);
  const call = readFileSync(join(dir, "call"), "utf8").trim();
  assert.match(call, /^env=noninteractive\|1 args=.*autoremove --purge -y$/);
  assert.match(call, /-o DPkg::Lock::Timeout=600/);
});

test("host-setup-hash.sh moves when either cleanup unit changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "vm-kernel-hash-"));
  const files = [
    "ops/vm/host-setup-hash.sh", "ops/vm/setup.sh", "ops/vm/host-setup-run.sh", "ops/lib/kernel-exports.sh",
    "ops/vm/pins.json", "ops/vm/computer-net.sh", "ops/vm/canary-net.sh", "ops/vm/public-fw.sh", "ops/vm/ufw-rules.sh",
    "services/computer/image/gitleaks/go.mod", "services/computer/image/gitleaks/go.sum",
    "ops/units/aidenhq-thp.service", "ops/units/aidenhq-kernel-cleanup.service", "ops/units/aidenhq-kernel-cleanup.timer",
    "ops/units/aidenhq-computer-net.service", "ops/units/aidenhq-ci-net.service", "ops/units/aidenhq-canary-net.service",
    "ops/units/aidenhq-apps-tools-net.service", "ops/units/aidenhq-public-fw.service", "ops/units/aidenhq-public-fw-reload.service",
    "ops/units/aidenhq-public-fw.path", "ops/units/aidenhq-host-setup.service", "ops/units/aidenhq-host-setup.path",
  ];
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  const h = () => spawnSync("bash", [join(dir, "ops/vm/host-setup-hash.sh"), "alice", "tailscale", "0", "0"], { cwd: dir, encoding: "utf8" });
  const before = h();
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout.trim(), /^[0-9a-f]{64}$/);
  for (const f of ["ops/units/aidenhq-kernel-cleanup.service", "ops/units/aidenhq-kernel-cleanup.timer"]) {
    writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8") + "\n# changed\n");
    const changed = h();
    assert.equal(changed.status, 0, changed.stderr);
    assert.notEqual(changed.stdout.trim(), before.stdout.trim(), `changing ${f} changes the hash`);
    writeFileSync(join(dir, f), readFileSync(join(repo, f)));
  }
  assert.equal(h().stdout.trim(), before.stdout.trim(), "restored inputs hash alike");
});
