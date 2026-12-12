// A fresh core host updates itself as a legacy host does: unattended-upgrades for security, a daily timer for linux*
// from the -updates pocket and the prune of superseded kernels, and never a reboot of its own (the updater's idle reboot is reboot.ts). Files land in temp roots; the
// carried script runs against stub apt tools, so no root and no package change is needed.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aptUpdate, hostSetup, type Exec, type Paths } from "../../src/updater/index.ts";

function world() {
  const tmp = mkdtempSync(join(tmpdir(), "setup-updates-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const roots = { etc: join(tmp, "etc") };
  const calls: string[] = [];
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    return { code: 0, out: "", err: "" };
  };
  return { paths, roots, calls, setup: hostSetup({ run, paths, roots, log: () => undefined }) };
}

test("setup turns on unattended upgrades with no automatic reboot and the daily kernel timer", async () => {
  const w = world();
  await w.setup.autoUpdates("ubuntu", "noble");
  const etc = (f: string) => readFileSync(join(w.roots.etc, f), "utf8");
  expect(etc("apt/apt.conf.d/20auto-upgrades")).toContain('APT::Periodic::Unattended-Upgrade "1";');
  expect(etc("apt/apt.conf.d/52aidenhq-unattended")).toBe('Unattended-Upgrade::Automatic-Reboot "false";\n');
  const lifts = ["noble", "noble-updates", "noble-security"].map((p) => `Package: linux*\nPin: release o=ubuntu,a=${p}\nPin-Priority: 990\n\n`).join("");
  expect(etc("apt/preferences.d/52aidenhq-kernel-updates")).toBe(lifts);
  // The timer's own view excludes every other origin's linux*, after the lifts (apt takes the first matching rule).
  expect(etc("apt/aidenhq-kernel-updates.preferences")).toBe(`${lifts}Package: linux*\nPin: release *\nPin-Priority: -1\n`);
  const script = join(w.paths.opt, "kernel-updates.sh");
  expect(statSync(script).mode & 0o777).toBe(0o755);
  expect(etc("systemd/system/aidenhq-kernel-updates.service")).toContain(`ExecStart=/bin/bash ${script}`);
  expect(etc("systemd/system/aidenhq-kernel-updates.timer")).toContain("Persistent=true");
  expect(w.calls).toEqual(["systemctl daemon-reload", "systemctl enable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service aidenhq-kernel-updates.timer"]);
});

test("the carried script refreshes, upgrades only the installed, unheld linux* packages, then prunes", async () => {
  const w = world();
  await w.setup.autoUpdates("ubuntu", "noble");
  const dir = mkdtempSync(join(tmpdir(), "kernel-updates-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(bin, "apt-get"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>'${log}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "dpkg-query"), `#!/usr/bin/env bash\nprintf '%s\\n' 'ii \tlinux-image-test' 'hi \tlinux-firmware' 'rc \tlinux-image-old'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "apt-cache"), `#!/usr/bin/env bash\nshift 5\nfor p in "$@"; do printf '%s:\\n  Candidate: 2\\n' "$p"; done\n`, { mode: 0o755 });
  const r = spawnSync("bash", [join(w.paths.opt, "kernel-updates.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
  expect(r.status).toBe(0);
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -o Dir::Etc::preferences=/etc/apt/aidenhq-kernel-updates.preferences -o Dir::Etc::preferencesparts= -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);
});

test("a failed update logs its exit code, timedOut flag and stderr without throwing; a zero exit runs normally", async () => {
  const stub = (result: { code: number; out: string; err: string; timedOut?: true }) => {
    const calls: string[] = [];
    const run: Exec = async (argv, o) => {
      calls.push(`${argv.join(" ")} (timeout ${o?.timeoutMs ?? "none"})`);
      return result;
    };
    return { calls, run };
  };
  const logs: string[] = [];

  const failed = stub({ code: 100, out: "", err: "E: The repository 'https://packages.microsoft.com/ubuntu/24.04/prod noble InRelease' is no longer signed." });
  const r = await aptUpdate(failed.run, (line) => logs.push(line));
  expect(r.code).toBe(100);
  expect(failed.calls).toEqual(["env DEBIAN_FRONTEND=noninteractive apt-get -y -o DPkg::Lock::Timeout=600 update (timeout 900000)"]);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("exit 100");
  expect(logs[0]).toContain("timedOut=false");
  expect(logs[0]).toContain("no longer signed");

  const good = stub({ code: 0, out: "", err: "" });
  const done = await aptUpdate(good.run, (line) => logs.push(line));
  expect(done.code).toBe(0);
  expect(good.calls).toEqual(["env DEBIAN_FRONTEND=noninteractive apt-get -y -o DPkg::Lock::Timeout=600 update (timeout 900000)"]);
  expect(logs).toHaveLength(1);
});

test("a cut-over host's apps node unit is disabled and removed at the next update, and a host without one is left alone", async () => {
  const w = world();
  const units = join(w.roots.etc, "systemd", "system");
  await w.setup.unit("/usr/local/lib/aidenhq/aidenhq-updater", false);
  expect(w.calls.some((c) => c.includes("aidenhq-apps-node"))).toBe(false);
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "aidenhq-apps-node.service"), "[Unit]\n");
  await w.setup.unit("/usr/local/lib/aidenhq/aidenhq-updater", false);
  expect(w.calls).toContain("systemctl disable --now aidenhq-apps-node.service");
  expect(existsSync(join(units, "aidenhq-apps-node.service"))).toBe(false);
});

function hostOn(codename: string) {
  const w = world();
  mkdirSync(w.roots.etc, { recursive: true });
  writeFileSync(join(w.roots.etc, "os-release"), `ID=ubuntu\nVERSION_CODENAME=${codename}\nUBUNTU_CODENAME=${codename}\n`);
  const run: Exec = async (argv) => {
    w.calls.push(argv.join(" "));
    return { code: 0, out: argv[0] === "dpkg" ? "amd64\n" : "", err: "" };
  };
  return { ...w, setup: hostSetup({ run, paths: w.paths, roots: w.roots, log: () => undefined }) };
}

test("a codename with no pins fails with the pins message, listing the supported hosts", async () => {
  for (const name of ["plucky", "jammy", "bookworm"]) await expect(hostOn(name).setup.packages({ base: false })).rejects.toThrow(/is not supported: AidenHQ's host setup supports noble, resolute, trixie/);
});

test("the supported hosts are noble, resolute and trixie, each pinned for Docker and the base tools from its own vendor repository", async () => {
  const pins = JSON.parse(readFileSync(join(import.meta.dir, "../../src/updater/host-pins.json"), "utf8")) as { releases: Record<string, { distro: string; apt: Record<string, string>; base: Record<string, string> }> };
  expect(Object.keys(pins.releases).sort()).toEqual(["noble", "resolute", "trixie"]);
  const base = Object.keys(pins.releases.noble!.base);
  for (const [codename, rel] of Object.entries(pins.releases)) {
    expect(Object.keys(rel.base)).toEqual(base);
    const tag = rel.distro === "debian" ? `debian.13~${codename}` : `ubuntu.${codename === "noble" ? "24.04" : "26.04"}~${codename}`;
    for (const v of Object.values(rel.apt)) expect(v).toContain(tag);
  }
});

test("a Debian host's kernel lifts name the codename, not a suite", async () => {
  const w = world();
  await w.setup.autoUpdates("debian", "trixie");
  const lifts = ["trixie", "trixie-updates", "trixie-security"].map((p) => `Package: linux*\nPin: release o=debian,n=${p}\nPin-Priority: 990\n\n`).join("");
  expect(readFileSync(join(w.roots.etc, "apt/preferences.d/52aidenhq-kernel-updates"), "utf8")).toBe(lifts);
});
