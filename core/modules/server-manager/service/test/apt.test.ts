// The one adapter, on recorded fixtures: Ubuntu LTS, Debian stable and one unsupported host. Each answer is
// asserted from the text a real host printed, never from a live machine: the upgradable set, the security set, the reboot flag
// and the running services. Names here are stand-ins for a package's; nothing in this file names a real host or a key.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classify, detect, downloadEstimate, isSecuritySuite, parseAptConfig, parseOsRelease, parseSecurityStatus, parseSimulatedUpgrade, parseUnits, readoutFrom, unattendedUpgrades } from "../src/apt.ts";

const dir = fileURLToPath(new URL("./fixtures/", import.meta.url));

/** A recorded fixture: `### <command>` sections, exactly as the host printed each one. */
function fixture(name: string) {
  const text = readFileSync(join(dir, `${name}.txt`), "utf8");
  const parts = new Map<string, string>();
  let key = "";
  for (const line of text.split("\n")) {
    const m = /^### (.*)$/.exec(line);
    if (m) { key = m[1]!; parts.set(key, ""); continue; }
    if (key) parts.set(key, `${parts.get(key)}${line}\n`);
  }
  const g = (k: string) => (parts.get(k) ?? "").trim();
  const num = (k: string) => (g(k) === "" ? null : Number(g(k)));
  return {
    os: parseOsRelease(parts.get("os-release") ?? ""),
    simulated: parts.get("apt-get -s upgrade") ?? "",
    holds: parts.get("apt-mark showhold") ?? "",
    securityStatus: parts.has("ubuntu-security-status --format json") ? g("ubuntu-security-status --format json") : undefined,
    rebootRequired: g("reboot") === "yes",
    units: parts.get("systemctl list-units --type=service --state=running --no-legend --plain") ?? "",
    freeRootGb: num("free") === null ? null : Number((parts.get("free") ?? "").split("\n")[0]!.split(" ")[1]),
    freeBootGb: num("free") === null ? null : Number((parts.get("free") ?? "").split("\n")[1]!.split(" ")[1]),
    bootId: g("boot id"),
    // The effective APT setting decides; the unit's state is only the fallback when the key is absent.
    unattendedUpgrades: unattendedUpgrades(parseAptConfig(parts.get("apt-config dump") ?? ""), { code: 0, stdout: g("unattended-upgrades") }) === "on",
  };
}

// curl is already current and vim is upgradable but held on Ubuntu, so neither is in the set; libc6 and openssl come by
// noble-security, tzdata only through ESM-apps (its candidate suite is noble-updates). On Debian the unit is enabled but
// `APT::Periodic::Unattended-Upgrade` is "0", so unattended upgrades are off.
const READOUTS = [
  { fixture: "ubuntu-lts", family: "ubuntu-lts", distro: "Ubuntu 24.04.3", upgradable: ["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4", "tzdata=2024b-1ubuntu1.1"], security: ["libc6", "openssl", "tzdata"], holds: ["vim"], reboot: true, services: ["cron.service", "nginx.service", "ssh.service", "systemd-journald.service"], disk: { root_free_gb: 18.4, boot_free_gb: 0.42 }, unattended: true },
  { fixture: "debian-stable", family: "debian-stable", distro: "Debian 12 (bookworm)", upgradable: ["ca-certificates=20230311+deb12u2", "libc6=2.36-9+deb12u8"], security: ["ca-certificates", "libc6"], reboot: false, services: ["postgresql@15-main.service", "ssh.service", "systemd-journald.service"], unattended: false },
];
for (const x of READOUTS) {
  test(`${x.fixture}: the upgradable set, the security set, the reboot flag and the services read from the recorded host`, () => {
    const r = readoutFrom(fixture(x.fixture));
    assert.ok(!("unsupported" in r));
    if ("unsupported" in r) return;
    assert.deepEqual([r.family, r.distro, r.reboot_needed, r.unattended_upgrades], [x.family, x.distro, x.reboot, x.unattended]);
    assert.deepEqual(r.upgradable.map((p) => `${p.name}=${p.version}`), x.upgradable);
    assert.deepEqual(r.security, x.security);
    assert.deepEqual(r.services, x.services);
    if (x.holds) assert.deepEqual(r.holds, x.holds);
    if (x.disk) assert.deepEqual(r.disk, x.disk);
  });
}

test("the effective unattended-upgrades setting wins over the unit's state; the unit is only the fallback", () => {
  assert.equal(unattendedUpgrades(new Map([["APT::Periodic::Unattended-Upgrade", "0"]]), { code: 0, stdout: "enabled" }), "off");
  assert.equal(unattendedUpgrades(new Map([["APT::Periodic::Unattended-Upgrade", "1"]]), { code: 1, stdout: "disabled" }), "on");
  assert.equal(unattendedUpgrades(new Map(), { code: 0, stdout: "enabled" }), "on");
  assert.equal(unattendedUpgrades(new Map(), { code: 1, stdout: "masked" }), "off");
  // A unit that is not installed exits non-zero with empty stdout and a not-found diagnostic: off, not on.
  assert.equal(unattendedUpgrades(new Map(), { code: 1, stdout: "", stderr: "Failed to get unit file state for unattended-upgrades.service: No such file or directory" }), "off");
  // The same generic prefix with an access error is not an absent unit: the probe could not answer, so it is unknown.
  assert.equal(unattendedUpgrades(new Map(), { code: 1, stdout: "", stderr: "Failed to get unit file state for unattended-upgrades.service: Access denied" }), "unknown");
  // A probe that failed for another reason is not an answer: unknown, never a silent skip.
  assert.equal(unattendedUpgrades(new Map(), { code: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" }), "unknown");
  // An `apt-config dump` line is `KEY "value";`, nested and repeated keys included; the first listing wins.
  const dump = parseAptConfig('APT "";\nAPT::Periodic "";\nAPT::Periodic::Unattended-Upgrade "0";\nAPT::Periodic::Unattended-Upgrade "1";\n');
  assert.equal(dump.get("APT::Periodic::Unattended-Upgrade"), "0");
  assert.equal(parseAptConfig("garbage\n").size, 0);
});

// The estimate's source, on real apt output. `apt-get -s` prints the plan and no bytes: not on a full upgrade, not on
// `install --only-upgrade`, not with `-qq`. `apt-get --print-uris`, the same words with the flag swapped, prints `Need to get`.
// Both blocks in the fixture are verbatim apt 2.8.4 (Ubuntu 24.04) output, so this fails if either stops being what apt prints.
test("the estimate comes from --print-uris: the recorded -s output carries none, and --print-uris carries the bytes", () => {
  const section = (name: string) => {
    const parts = new Map<string, string>();
    let key = "";
    for (const line of readFileSync(join(dir, "ubuntu-lts.txt"), "utf8").split("\n")) {
      const m = /^### (.*)$/.exec(line);
      if (m) { key = m[1]!; parts.set(key, ""); continue; }
      if (key) parts.set(key, `${parts.get(key)}${line}\n`);
    }
    return (parts.get(name) ?? "").trim();
  };
  const sim = section("apt-get -s install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4");
  // The whole simulation, as recorded: the plan's set and nothing about archives.
  assert.match(sim, /^Inst libc6 \[2\.39-0ubuntu8\.3\] \(2\.39-0ubuntu8\.5 /m, "the -s plan names the exact move");
  assert.doesNotMatch(sim, /Need to get/, "apt-get -s prints no download estimate: this was the defect, and the line was invented");
  assert.equal(downloadEstimate(sim), null, "so -s output yields no estimate, and the guard refuses rather than guess");
  // The same words with `--print-uris` instead: `Need to get 4219 kB of archives.` is 4219 * 1024 bytes.
  const uris = section("apt-get --print-uris install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4");
  assert.match(uris, /^Need to get 4219 kB of archives\.$/m);
  assert.equal(downloadEstimate(uris), 4219 * 1024);
  // The full-upgrade inventory is the same shape: `-s` none, `--print-uris` the bytes over the wider set.
  const invSim = section("apt-get -s upgrade");
  const invUris = section("apt-get --print-uris upgrade");
  assert.equal(downloadEstimate(invSim), null);
  assert.equal(downloadEstimate(invUris), 4639 * 1024);
  assert.ok(downloadEstimate(invUris)! > downloadEstimate(uris)!, "the wider set downloads more, so its estimate is larger");
});

test("anything else is unsupported, with the reason, and nothing is read", () => {
  const r = readoutFrom(fixture("unsupported"));
  assert.ok("unsupported" in r);
  if (!("unsupported" in r)) return;
  assert.match(r.unsupported, /Fedora/);
  assert.match(r.unsupported, /only Ubuntu LTS and Debian stable/);
});

test("an Ubuntu interim release and a Debian testing host are refused, not guessed at", () => {
  assert.ok("unsupported" in detect({ ID: "ubuntu", VERSION_ID: "24.10", VERSION_CODENAME: "oracular" }));
  assert.ok("unsupported" in detect({ ID: "debian", VERSION_ID: "13", VERSION_CODENAME: "testing" }));
  // forky is testing today, not a released stable: reading it as stable would run apt on a host the spec does not support.
  assert.ok("unsupported" in detect({ ID: "debian", VERSION_ID: "14", VERSION_CODENAME: "forky" }));
  assert.ok("unsupported" in detect({ ID: "alpine" }));
  assert.deepEqual(detect({ ID: "ubuntu", VERSION_ID: "22.04", VERSION_CODENAME: "jammy" }), { family: "ubuntu-lts" });
  assert.deepEqual(detect({ ID: "debian", VERSION_ID: "12", VERSION_CODENAME: "bookworm" }), { family: "debian-stable" });
});

test("the security test is the candidate's suite, never apt's Origin", () => {
  assert.equal(isSecuritySuite("jammy-security"), true);
  assert.equal(isSecuritySuite("bookworm-security"), true);
  assert.equal(isSecuritySuite("stable-security"), true);
  assert.equal(isSecuritySuite("noble-apps-security"), true);
  assert.equal(isSecuritySuite("noble-updates"), false);
  assert.equal(isSecuritySuite("Ubuntu"), false);
  assert.equal(isSecuritySuite("Debian"), false);
});

test("a held package is never in the set", () => {
  const planned = parseSimulatedUpgrade("Inst a [1] (2 Ubuntu:24.04/noble-security [amd64])\nInst b [1] (2 Ubuntu:24.04/noble-updates [amd64])\n");
  assert.deepEqual(classify(planned, ["a"]), { upgradable: [{ name: "b", version: "2", suite: "" }], security: [] });
  assert.deepEqual(classify(planned, []), { upgradable: [{ name: "a", version: "2", suite: "noble-security" }, { name: "b", version: "2", suite: "" }], security: ["a"] });
});

// The first four lines are verbatim from an Ubuntu 24.04 and a Debian 12 host: a candidate that two suites carry, one only a security suite
// carries, a trailing list of the packages that depend on it, and Debian's `Debian-Security:12/oldstable-security` origin.
const INST_LINES = [
  ["Inst libc6 [2.39-0ubuntu8.12] (2.39-0ubuntu8.13 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [arm64])", { name: "libc6", installed: "2.39-0ubuntu8.12", version: "2.39-0ubuntu8.13", suites: ["noble-updates", "noble-security"] }],
  ["Inst tar [1.35+dfsg-3ubuntu0.4] (1.35+dfsg-3ubuntu0.5 Ubuntu:24.04/noble-security [arm64])", { name: "tar", installed: "1.35+dfsg-3ubuntu0.4", version: "1.35+dfsg-3ubuntu0.5", suites: ["noble-security"] }],
  ["Inst gcc-14-base [14.2.0-4ubuntu2~24.04.1] (14.2.0-4ubuntu2~24.04.2 Ubuntu:24.04/noble-security [arm64]) [libstdc++6:arm64 libgcc-s1:arm64 ]", { name: "gcc-14-base", installed: "14.2.0-4ubuntu2~24.04.1", version: "14.2.0-4ubuntu2~24.04.2", suites: ["noble-security"] }],
  ["Inst libc6 [2.36-9+deb12u14] (2.36-9+deb12u15 Debian-Security:12/oldstable-security [arm64])", { name: "libc6", installed: "2.36-9+deb12u14", version: "2.36-9+deb12u15", suites: ["oldstable-security"] }],
  ["Inst libc6:i386 [2.39-0ubuntu8.2] (2.39-0ubuntu8.5 Ubuntu:24.04/noble-security [i386])", { name: "libc6:i386", installed: "2.39-0ubuntu8.2", version: "2.39-0ubuntu8.5", suites: ["noble-security"] }],
  ["Inst bare [1] (2 Debian-Security:stable-security [all])", { name: "bare", installed: "1", version: "2", suites: ["stable-security"] }],
  ["Inst local [1] (2 mirror.example.com [all])", { name: "local", installed: "1", version: "2", suites: ["mirror.example.com"] }],
  ["Inst newly (1.0 Ubuntu:24.04/noble [all])", { name: "newly", installed: undefined, version: "1.0", suites: ["noble"] }],
] as const;
for (const [line, want] of INST_LINES) {
  test(`an Inst line gives the package, both versions and the suites of its candidate: ${line.slice(0, 40)}`, () => {
    assert.deepEqual(parseSimulatedUpgrade(`Reading package lists...\n${line}\nConf x (1 y [all])\n`), [want]);
  });
}

test("the security set is the packages whose candidate comes from a -security suite, an architecture-qualified name kept as its own", () => {
  const planned = parseSimulatedUpgrade(INST_LINES.filter((_, i) => i !== 3).map(([l]) => l).join("\n"));
  assert.deepEqual(classify(planned, []).security, ["bare", "gcc-14-base", "libc6", "libc6:i386", "tar"]);
});

test("what apt would upgrade decides the set", () => {
  // A held package is not in `apt-get -s upgrade`'s Inst lines, so it is not in this run's set even though its candidate is newer.
  for (const name of ["ubuntu-lts", "debian-stable"]) {
    const f = fixture(name);
    const r = readoutFrom(f);
    assert.ok(!("unsupported" in r));
    if ("unsupported" in r) continue;
    assert.deepEqual(r.upgradable.map((p) => p.name), parseSimulatedUpgrade(f.simulated).map((p) => p.name).sort(), `${name}: the set is exactly what apt said it would upgrade`);
  }
});

test("a unit list keeps the unit name only, sorted, and drops anything that is not a .service", () => {
  assert.deepEqual(parseUnits("  b.service loaded active running B\n  a.service loaded active running A\n  c.timer loaded active running C\n"), ["a.service", "b.service"]);
});

const ESM = { name: "tzdata", is_esm_app: true };
const SECURITY_STATUS: [string, unknown, { esm_apps: string[]; total: number } | undefined][] = [
  ["its own shape: packages is a summary, packages_detail the list", { packages: { installed: 200, security: 2, esm_apps_security: 1 }, summary: { packages: { security: 2 } }, packages_detail: [ESM, { name: "openssl", is_esm_app: false }] }, { esm_apps: ["tzdata"], total: 2 }],
  ["a build that writes the list as `packages`", { packages: [ESM] }, { esm_apps: ["tzdata"], total: 1 }],
  ["the Ubuntu Pro client's package + service_name list", { packages: [{ package: "tzdata", service_name: "esm-apps" }, { package: "libc6", service_name: "esm-infra" }, { package: "openssl", service_name: "standard-security" }], summary: { packages: { security: 3 } } }, { esm_apps: ["tzdata", "libc6"], total: 3 }],
  ["not JSON is no answer, never a crash", "not json", undefined],
];
for (const [name, body, want] of SECURITY_STATUS) {
  test(`ubuntu-security-status ${name}`, () => {
    assert.deepEqual(parseSecurityStatus(typeof body === "string" ? body : JSON.stringify(body)), want);
  });
}

