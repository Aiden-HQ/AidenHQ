// A fresh core host updates itself as a legacy host does: unattended-upgrades for security, a daily timer for linux*
// from the -updates pocket and the prune of superseded kernels, and never a reboot of its own. Files land in temp roots; the
// carried script runs against stub apt tools, so no root and no package change is needed.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostSetup, type Exec, type Paths } from "../../src/updater/index.ts";

function world(o: { own?: (path: string) => void } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "setup-updates-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const roots = { etc: join(tmp, "etc"), home: join(tmp, "root"), run: join(tmp, "tmpfs") };
  const calls: string[] = [];
  // The vault's commands are stubs: a TPM answer, a recovery key of the expected length, and a mounted view.
  const run: Exec = async (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "gocryptfs-xray") return { code: 0, out: `${"a".repeat(64)}\n`, err: "" };
    if (argv[0] === "systemd-creds" && argv[1] === "encrypt") writeFileSync(argv.at(-1) ?? "", "");
    return { code: 0, out: "", err: "" };
  };
  return { paths, roots, calls, setup: hostSetup({ run, paths, roots, log: () => undefined, ...(o.own ? { own: o.own } : {}) }) };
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

test("a fresh vault hands its cipher folder to the containers' uid", async () => {
  const owned: string[] = [];
  const w = world({ own: (p) => void owned.push(p) });
  mkdirSync(w.roots.home, { recursive: true });
  await w.setup.vault();
  expect(owned).toEqual([join(w.paths.data, "vault.enc")]);
});

test("a rerun on an initialised vault still hands its cipher folder to the containers' uid", async () => {
  const owned: string[] = [];
  const w = world({ own: (p) => void owned.push(p) });
  const cipher = join(w.paths.data, "vault.enc");
  mkdirSync(cipher, { recursive: true });
  writeFileSync(join(cipher, "gocryptfs.conf"), "{}");
  await w.setup.vault();
  expect(owned).toEqual([cipher]);
});
