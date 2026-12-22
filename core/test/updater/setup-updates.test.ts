// A fresh core host updates itself as a legacy host does: unattended-upgrades for security, a daily timer for linux* from the -updates
// pocket and the prune of superseded kernels, and never a reboot of its own (the updater's idle reboot is reboot.ts). The install's
// package step runs through the real wiring over a fake exec and temp roots, so no root and no package change is needed.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wire } from "../../src/updater/index.ts";

const pins = JSON.parse(readFileSync(join(import.meta.dir, "../../src/updater/host-pins.json"), "utf8")) as { keys: Record<string, string>; repos: Record<string, string>; apt: Record<string, string>; releases: Record<string, { distro: string; apt: Record<string, string>; base: Record<string, string> }> };

/** The host's package step as the install runs it: os-release in a temp /etc, a fake exec that answers like a host with the vendors' keys. */
function host(o: { id?: string; codename?: string; aptUpdate?: { code: number; err: string }; nodejs?: string; installed?: Record<string, string>; candidate?: Record<string, string>; dropped?: string[] } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "setup-updates-"));
  const paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const roots = { etc: join(tmp, "etc"), usr: join(tmp, "usr") };
  mkdirSync(roots.etc, { recursive: true });
  const codename = o.codename ?? "noble";
  writeFileSync(join(roots.etc, "os-release"), `ID=${o.id ?? "ubuntu"}\nVERSION_CODENAME=${codename}\n${o.id === "debian" ? "" : `UBUNTU_CODENAME=${codename}\n`}`);
  const calls: string[] = [];
  const logs: string[] = [];
  const exec = async (argv: string[]) => {
    calls.push(argv.join(" "));
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (argv[0] === "dpkg" && argv[1] === "--compare-versions") return { code: argv[3] === "ge" ? (argv[2]! >= argv[4]! ? 0 : 1) : argv[2]! > argv[4]! ? 0 : 1, out: "", err: "" };
    if (argv[0] === "dpkg") return ok("amd64\n");
    if (argv[0] === "dpkg-query" && argv[argv.length - 1] !== "nodejs") {
      const name = argv[argv.length - 1]!;
      const v = o.installed?.[name] ?? (pins.releases[codename]!.base[name] as string);
      return v === "" ? { code: 1, out: "", err: "no packages found" } : v.startsWith("rc:") ? ok(`${v.slice(3) && "rc "}|${v.slice(3)}`) : ok(`ii |${v}`);
    }
    if (argv.includes("apt-cache") && argv.includes("policy")) {
      const name = argv[argv.length - 1]!;
      const v = o.candidate?.[name] ?? (pins.releases[codename]!.base[name] as string);
      const pin = pins.releases[codename]!.base[name] as string;
      const table = [v, ...(o.dropped?.includes(name) ? [] : [pin])].filter((x, i, a) => x !== "" && a.indexOf(x) === i).map((x) => `     ${x} 500\n        500 http://archive ${codename}-updates/main amd64 Packages\n`);
      return ok(v === "" ? "" : `${name}:\n  Installed: (none)\n  Candidate: ${v}\n  Version table:\n${table.join("")}`);
    }
    if (argv[0] === "dpkg-query") return o.nodejs ? ok(o.nodejs) : { code: 1, out: "", err: "no packages found matching nodejs" };
    if (argv[0] === "curl") return (writeFileSync(argv[argv.length - 1]!, "key"), ok());
    if (argv[0] === "gpg" && argv.includes("--show-keys")) {
      const name = argv[argv.length - 1]!.split(".key-")[1] as string;
      return ok(`pub:-:::::::::\nfpr:::::::::${pins.keys[name]}:\n`);
    }
    if (argv[0] === "gpg") return (writeFileSync(argv[argv.indexOf("-o") + 1]!, "dearmored"), ok());
    if (argv[0] === "sh") return ok("/usr/bin/runsc\n");
    if (argv.includes("apt-get") && argv.includes("update") && o.aptUpdate) return { ...o.aptUpdate, out: "" };
    return ok();
  };
  const w = wire({ paths, dir: join(tmp, "state"), roots, exec, say: (l) => logs.push(l), source: { channel: async () => null, manifest: async () => null, asset: async () => new Uint8Array() } });
  return { paths, roots, calls, logs, packages: () => w.installDeps({}).setup.packages(), etc: (f: string) => readFileSync(join(roots.etc, f), "utf8") };
}

test("the install's package step turns on unattended upgrades with no automatic reboot and the daily kernel timer", async () => {
  const h = host();
  const stale = join(h.roots.etc, "apt/sources.list.d/nodesource.sources");
  mkdirSync(join(h.roots.etc, "apt/sources.list.d"), { recursive: true });
  writeFileSync(stale, "Types: deb\nURIs: https://deb.nodesource.com/node_24.x\n");
  await h.packages();
  expect(h.etc("apt/apt.conf.d/20auto-upgrades")).toContain('APT::Periodic::Unattended-Upgrade "1";');
  expect(h.etc("apt/apt.conf.d/52aidenhq-unattended")).toBe('Unattended-Upgrade::Automatic-Reboot "false";\n');
  const lifts = ["noble", "noble-updates", "noble-security"].map((p) => `Package: linux*\nPin: release o=ubuntu,a=${p}\nPin-Priority: 990\n\n`).join("");
  expect(h.etc("apt/preferences.d/52aidenhq-kernel-updates")).toBe(lifts);
  // The timer's own view excludes every other origin's linux*, after the lifts (apt takes the first matching rule).
  expect(h.etc("apt/aidenhq-kernel-updates.preferences")).toBe(`${lifts}Package: linux*\nPin: release *\nPin-Priority: -1\n`);
  const script = join(h.paths.opt, "kernel-updates.sh");
  expect(statSync(script).mode & 0o777).toBe(0o755);
  expect(h.etc("systemd/system/aidenhq-kernel-updates.service")).toContain(`ExecStart=/bin/bash ${script}`);
  expect(h.etc("systemd/system/aidenhq-kernel-updates.timer")).toContain("Persistent=true");
  expect(h.calls).toContain("systemctl enable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service aidenhq-kernel-updates.timer");
  // The vendor sources and keys land under the host's roots, each key only after its pinned fingerprint matched.
  expect(readFileSync(join(h.roots.etc, "apt/sources.list.d/docker.list"), "utf8")).toContain("signed-by=/etc/apt/keyrings/docker.asc");
  expect(statSync(join(h.roots.usr, "share/keyrings/gvisor-archive-keyring.gpg")).isFile()).toBe(true);
  expect(statSync(join(h.roots.etc, "apt/keyrings/nodesource.gpg")).isFile()).toBe(true);
  expect(existsSync(stale)).toBe(false);
  expect(h.etc("apt/sources.list.d/nodesource.list")).toBe(`deb [arch=amd64 signed-by=/etc/apt/keyrings/nodesource.gpg] ${pins.repos.nodesource!}\n`);
  // NodeSource's nodejs is installed at its pin and held, so a legacy host's 24.22.3 is moved.
  expect(h.calls.find((c) => c.includes("apt-get") && c.includes(" install ") && c.includes("runsc=")) ?? "").toContain(`nodejs=${pins.apt.nodejs!}`);
  expect(h.calls.find((c) => c.includes("apt-mark hold")) ?? "").toContain("nodejs");
});

test("the install moves a legacy NodeSource nodejs to the pin", async () => {
  const h = host({ nodejs: "24.22.3-1nodesource1" });
  await h.packages();
  expect(h.calls.find((c) => c.includes("apt-get") && c.includes(" install ") && c.includes("runsc=")) ?? "").toContain(`nodejs=${pins.apt.nodejs!}`);
  expect(h.calls.find((c) => c.includes("apt-mark hold")) ?? "").toContain("nodejs");
});

test("the install leaves a host's newer, independently managed nodejs alone rather than downgrading and holding it", async () => {
  const h = host({ nodejs: "25.1.0-1nodesource1" });
  await h.packages();
  expect(h.calls.find((c) => c.includes("apt-get") && c.includes(" install ") && c.includes("runsc=")) ?? "").not.toContain("nodejs=");
  expect(h.calls.find((c) => c.includes("apt-mark hold")) ?? "").not.toContain("nodejs");
  expect(h.logs.join("\n")).toContain("leaving the host's own Node alone");
});

test("a base tool the host already has past its pin (a newer -updates gnupg) is left alone, never downgraded", async () => {
  const h = host({ installed: { gnupg: "2.4.4-2ubuntu17.7" } });
  await h.packages();
  const installs = h.calls.filter((c) => c.includes("apt-get") && c.includes(" install ")).join("\n");
  expect(installs).not.toContain("gnupg=");
  expect(installs).not.toContain("curl=");
  expect(h.calls.find((c) => c.startsWith("apt-mark manual")) ?? "").toContain("gnupg");
});

test("a removed base package whose config files remain is reinstalled, not skipped", async () => {
  const h = host({ installed: { ufw: "rc:0.36.2-6" } });
  await h.packages();
  expect(h.calls.find((c) => c.includes("apt-get") && c.includes(" install ") && c.includes("ufw=")) ?? "").toContain("ufw=");
});

test("a base tool that is missing or below its pin is installed at the pin while apt offers it, else at apt's newer candidate", async () => {
  const h = host({ installed: { gnupg: "2.4.4-2ubuntu17.1", jq: "", curl: "" }, candidate: { jq: "1.7.1-3ubuntu0.24.04.4", curl: "8.5.0-2ubuntu10.99" }, dropped: ["jq"] });
  await h.packages();
  const base = h.calls.find((c) => c.includes("apt-get") && c.includes(" install ") && c.includes("gnupg=")) ?? "";
  expect(base).toContain(`gnupg=${pins.releases.noble!.base.gnupg!}`);
  expect(base).toContain("jq=1.7.1-3ubuntu0.24.04.4");
  // curl's pin is still offered beside a newer candidate: the reviewed version is installed.
  expect(base).toContain(`curl=${pins.releases.noble!.base.curl!}`);
  expect(base).not.toContain("--allow-downgrades");
});

test("a base tool whose candidate is below the pin, or that apt can't offer, fails the step by name before any install", async () => {
  const below = host({ installed: { jq: "" }, candidate: { jq: "1.7.1-3build1" }, dropped: ["jq"] });
  await expect(below.packages()).rejects.toThrow(/base package jq 1\.7\.1-3build1 is older than AidenHQ's floor/);
  const none = host({ installed: { jq: "" }, candidate: { jq: "" } });
  await expect(none.packages()).rejects.toThrow(/base package jq is not available/);
  expect(none.calls.some((c) => c.includes("apt-get") && c.includes(" install "))).toBe(false);
});

test("the carried script refreshes, upgrades only the installed, unheld linux* packages, then prunes", async () => {
  const h = host();
  await h.packages();
  const dir = mkdtempSync(join(tmpdir(), "kernel-updates-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(bin, "apt-get"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>'${log}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "dpkg-query"), `#!/usr/bin/env bash\nprintf '%s\\n' 'ii \tlinux-image-test' 'hi \tlinux-firmware' 'rc \tlinux-image-old'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "apt-cache"), `#!/usr/bin/env bash\nshift 5\nfor p in "$@"; do printf '%s:\\n  Candidate: 2\\n' "$p"; done\n`, { mode: 0o755 });
  const r = spawnSync("bash", [join(h.paths.opt, "kernel-updates.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
  expect(r.status).toBe(0);
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    "-o DPkg::Lock::Timeout=600 update --error-on=any",
    "-o DPkg::Lock::Timeout=600 -o Dir::Etc::preferences=/etc/apt/aidenhq-kernel-updates.preferences -o Dir::Etc::preferencesparts= -y --no-remove --mark-auto -o Dpkg::Options::=--force-confold install --only-upgrade linux-image-test",
    "-o DPkg::Lock::Timeout=600 -y autoremove --purge",
  ]);
});

test("a failed apt refresh is logged with its exit code, timedOut flag and stderr, and the install carries on", async () => {
  const h = host({ aptUpdate: { code: 100, err: "E: The repository 'https://packages.microsoft.com/ubuntu/24.04/prod noble InRelease' is no longer signed." } });
  await h.packages();
  const failures = h.logs.filter((l) => l.startsWith("apt-get update failed"));
  expect(failures.length).toBeGreaterThan(0);
  expect(failures[0]).toContain("exit 100");
  expect(failures[0]).toContain("timedOut=false");
  expect(failures[0]).toContain("no longer signed");
  expect(h.calls).toContain("systemctl daemon-reload");
  const clean = host();
  await clean.packages();
  expect(clean.logs.filter((l) => l.startsWith("apt-get update failed"))).toHaveLength(0);
});

test("a codename with no pins fails with the pins message, listing the supported hosts", async () => {
  for (const name of ["plucky", "jammy", "bookworm"]) await expect(host({ codename: name }).packages()).rejects.toThrow(/is not supported: AidenHQ's host setup supports noble, resolute, trixie/);
});

test("the supported hosts are noble, resolute and trixie, each pinned for Docker and the base tools from its own vendor repository", () => {
  expect(Object.keys(pins.releases).sort()).toEqual(["noble", "resolute", "trixie"]);
  const base = Object.keys(pins.releases.noble!.base);
  for (const [codename, rel] of Object.entries(pins.releases)) {
    expect(Object.keys(rel.base)).toEqual(base);
    const tag = rel.distro === "debian" ? `debian.13~${codename}` : `ubuntu.${codename === "noble" ? "24.04" : "26.04"}~${codename}`;
    for (const v of Object.values(rel.apt)) expect(v).toContain(tag);
  }
});

test("a Debian host's kernel lifts name the codename, not a suite", async () => {
  const h = host({ id: "debian", codename: "trixie" });
  await h.packages();
  const lifts = ["trixie", "trixie-updates", "trixie-security"].map((p) => `Package: linux*\nPin: release o=debian,n=${p}\nPin-Priority: 990\n\n`).join("");
  expect(h.etc("apt/preferences.d/52aidenhq-kernel-updates")).toBe(lifts);
});
