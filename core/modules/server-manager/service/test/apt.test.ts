// The one adapter, on recorded fixtures: Ubuntu LTS, Debian stable and one unsupported host. Each answer is
// asserted from the text a real host printed, never from a live machine: the upgradable set, the security set, the reboot flag
// and the running services. Names here are stand-ins for a package's; nothing in this file names a real host or a key.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classify, detect, downloadEstimate, isSecuritySuite, parseAptConfig, parseOsRelease, parsePolicy, parseSecurityStatus, parseSimulatedUpgrade, parseUnits, readoutFrom, unattendedUpgrades } from "../src/apt.ts";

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
    policy: parts.get("apt-cache policy") ?? "",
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

test("a held package is never in the set; a package at its candidate is not upgradable", () => {
  const policy = parsePolicy("a:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     1 500\n        500 http://x/ubuntu noble/main amd64 Packages\n     2 500\n        500 http://x/ubuntu noble-security/main amd64 Packages\nb:\n  Installed: 1\n  Candidate: 1\n");
  assert.deepEqual(classify(policy, ["a"]), { upgradable: [], security: [] });
  assert.deepEqual(classify(policy, []), { upgradable: [{ name: "a", version: "2", suite: "noble-security" }], security: ["a"] });
});

test("the simulated upgrade's Inst lines parse to a name and version", () => {
  const out = parseSimulatedUpgrade("Reading package lists...\nInst libc6 [2.39-0ubuntu8.3] (2.39-0ubuntu8.5 Ubuntu:24.04/noble-security [amd64])\nInst openssl (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-security [amd64])\nConf libc6 (2.39-0ubuntu8.5 Ubuntu:24.04/noble-security [amd64])\n");
  assert.deepEqual(out.map((p) => `${p.name}=${p.version}`), ["libc6=2.39-0ubuntu8.5", "openssl=3.0.13-0ubuntu3.4"]);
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

test("an architecture-qualified policy header is kept as its own package, never folded into the unqualified one", () => {
  const text =
    "libc6:\n  Installed: 2.39-0ubuntu8.3\n  Candidate: 2.39-0ubuntu8.5\n  Version table:\n     2.39-0ubuntu8.5 500\n        500 http://security.ubuntu.com/ubuntu noble-security/main amd64 Packages\n" +
    "libc6:i386:\n  Installed: 2.39-0ubuntu8.2\n  Candidate: 2.39-0ubuntu8.5\n  Version table:\n     2.39-0ubuntu8.5 500\n        500 http://security.ubuntu.com/ubuntu noble-security/main i386 Packages\n";
  const p = parsePolicy(text);
  assert.deepEqual([...p.keys()], ["libc6", "libc6:i386"]);
  assert.equal(p.get("libc6")!.installed, "2.39-0ubuntu8.3");
  assert.equal(p.get("libc6:i386")!.installed, "2.39-0ubuntu8.2");
  const planned = new Map([["libc6", "2.39-0ubuntu8.5"], ["libc6:i386", "2.39-0ubuntu8.5"]]);
  assert.deepEqual(classify(p, [], [], planned).security, ["libc6", "libc6:i386"]);
});

test("what apt would upgrade decides the set; the policy table only says where each candidate comes from", () => {
  // A held package is not in `apt-get -s upgrade`'s Inst lines, so it is not in this run's set even though its candidate is newer.
  // A package the policy lists with a newer candidate that apt would not upgrade is not in the set either.
  const g = (name: string) => fixture(name);
  for (const name of ["ubuntu-lts", "debian-stable"]) {
    const f = g(name);
    const r = readoutFrom(f);
    assert.ok(!("unsupported" in r));
    if ("unsupported" in r) continue;
    const planned = parseSimulatedUpgrade(f.simulated).map((p) => p.name).sort();
    assert.deepEqual(r.upgradable.map((p) => p.name), planned, `${name}: the set is exactly what apt said it would upgrade`);
  }
  // Without a simulated plan the whole table is read (a one-package fixture), and a package the plan names at another version is
  // dropped rather than installed at a version the read did not show.
  const policy = parsePolicy("a:\n  Installed: 1\n  Candidate: 2\n  Version table:\n     2 500\n        500 http://x/ubuntu noble-security/main amd64 Packages\n");
  assert.deepEqual(classify(policy, [], [], new Map([["a", "3"]])).upgradable, []);
  assert.deepEqual(classify(policy, [], [], new Map([["a", "2"]])).security, ["a"]);
});
