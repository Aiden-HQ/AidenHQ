// A stand-in host for the service tests: an `ssh` that answers a recorded fixture's sections (and the write path's exact-list
// simulation, dpkg and units), so the API runs end to end with no host, and every command it was asked is on record.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const PEM_HEAD = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----"].join(" ");
export const PEM_END = ["-----END", "OPENSSH", "PRIVATE KEY-----"].join(" ");
export const KEY = `${PEM_HEAD}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB\n${PEM_END}\n`;
export const PIN = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function sections(name: string) {
  const parts = new Map<string, string>();
  let key = "";
  for (const line of readFileSync(join(fixtures, `${name}.txt`), "utf8").split("\n")) {
    const m = /^### (.*)$/.exec(line);
    if (m) { key = m[1]!; parts.set(key, ""); continue; }
    if (key) parts.set(key, `${parts.get(key)}${line}\n`);
  }
  return (k: string) => (parts.get(k) ?? "").trim();
}

/** The reboot state the stand-in host answers: libc6 asked for it, and kernel 6.8.0-49 is installed but not running yet. */
export const REBOOT_STATE = {
  boot_id: sections("ubuntu-lts")("boot id"), kernel: "6.8.0-48-generic",
  kernel_awaiting: "linux-image-6.8.0-49-generic=6.8.0-49.50",
  reboot_pkgs: [{ name: "libc6", version: "2.39-0ubuntu8.5" }],
};

/** A stand-in ssh over the recorded fixture, with the answers the write path asks for (the exact-list simulation, dpkg, units). */
export function fakeHost(i: { simulate?: string; estimate?: string; audit?: string; auditCode?: number; auditErr?: string; bootId?: string; units?: string; ua?: string; uaCode?: number; uaErr?: string; disk?: string; rebootPkgs?: string; installed?: string; lockBusy?: boolean; rebootLockBusy?: boolean; aptLock?: boolean; installedSeq?: string[]; fixture?: string; noBootDisk?: boolean; dropAfterOpen?: boolean; unitsFailAfterInstall?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sm-exec-"));
  mkdirSync(join(root, "tmp"));
  mkdirSync(join(root, "state"), { recursive: true });
  const g = sections(i.fixture ?? "ubuntu-lts");
  const calls = join(root, "calls.jsonl");
  const exact: Record<string, { out?: string; code?: number | undefined; err?: string | undefined }> = {
    true: { code: 0 },
    "cat /etc/os-release": { out: g("os-release") },
    "apt-get -s upgrade": i.fixture === "unsupported" ? { code: 100 } : { out: g("apt-get -s upgrade") },
    "apt-mark showhold": { out: g("apt-mark showhold") },
    "cat /proc/sys/kernel/random/boot_id": { out: i.bootId ?? g("boot id") },
    "uname -r": { out: "6.8.0-48-generic" },
    "test -f /var/run/reboot-required": { code: 0 },
    "cat /var/run/reboot-required.pkgs": { out: i.rebootPkgs ?? "libc6\n" },
    "dpkg-query -W": { out: i.installed ?? "libc6\t2.39-0ubuntu8.5\nopenssl\t3.0.13-0ubuntu3.4\nlinux-image-6.8.0-49-generic\t6.8.0-49.50\n" },
    "apt-config dump": { out: i.ua === "enabled" ? g("apt-config dump") : "" },
    "systemctl is-enabled apt-daily-upgrade.timer": { out: "enabled" },
    "systemctl is-active apt-daily-upgrade.timer": { out: "active" },
    "systemctl is-enabled unattended-upgrades": { out: i.ua ?? "disabled", code: i.uaCode, err: i.uaErr },
    "dpkg --audit": { out: i.audit ?? "", code: i.auditCode, err: i.auditErr },
    // apt's own fcntl lock, which flock cannot see: only lslocks shows it.
    "sudo -n lslocks -n -r -o PATH": { out: i.aptLock ? "/run/systemd/x\n/var/lib/dpkg/lock-frontend\n" : "/run/systemd/x\n" },
  };
  const prefixes: [string, { out: string }][] = [
    ["apt-cache policy", { out: g("apt-cache policy") }],
    ["systemctl list-units", { out: i.units ?? g("systemctl list-units --type=service --state=running --no-legend --plain") }],
    ["sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -s install", { out: i.simulate ?? g("apt-get -s install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4") }],
    // The estimate is its own `--print-uris` read: the fixture's is real apt 2.8.4 output. `null` proves the refusal path.
    ["sudo -n env LC_ALL=C LANG=C LANGUAGE=C DEBIAN_FRONTEND=noninteractive apt-get --print-uris install", { out: i.estimate ?? g("apt-get --print-uris install --only-upgrade libc6=2.39-0ubuntu8.5 openssl=3.0.13-0ubuntu3.4") }],
    ["sudo -n apt-get update", { out: "" }],
    ["sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install", { out: "Setting up libc6...\nSetting up openssl...\n" }],
    ["df ", { out: i.disk ?? "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 41152736 1 18432000 7% /\n/dev/vda2 1523248 1 1430080 1% /boot" }],
    ["systemctl show", { out: "Sun 2026-11-23 04:31:02 UTC" }],
  ];
  const script = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    "const args = process.argv.slice(2);",
    'const pinned = args.find((a) => a.startsWith("UserKnownHostsFile="))?.split("=")[1];',
    'if (pinned && !fs.existsSync(pinned)) fs.writeFileSync(pinned, "host ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" + String.fromCharCode(10));',
    'const at = args.findIndex((a) => a.includes("@"));',
    "const raw = args.slice(at + 1).join(\" \");",
    // The dpkg lock guard is stripped for the lookup only, so every expected command below is the same words it was.
    'const cmd = raw.split("flock -w 600 -x /var/lib/dpkg/lock-frontend ").join("").split("sudo -n flock --verbose -n -x /var/lib/dpkg/lock-frontend ").join("");',
    `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd: raw, key: args.includes("-i") }) + "\\n");`,
    // The install has run once the calls log holds its command: a read of the units after that fails, as a dropped connection would.
    `if (${JSON.stringify(i.unitsFailAfterInstall ?? false)} && cmd.startsWith("systemctl list-units") && fs.readFileSync(${JSON.stringify(calls)}, "utf8").includes("apt-get install")) { process.stderr.write("Connection reset by peer" + String.fromCharCode(10)); process.exit(255); }`,
    `if (${JSON.stringify(i.noBootDisk ?? false)} && cmd === "df -Pk /boot") { process.stderr.write("df: /boot: No such file or directory" + String.fromCharCode(10)); process.exit(1); }`,
    `if (${JSON.stringify(i.dropAfterOpen ?? false)} && cmd !== "true" && !cmd.includes("os-release")) { process.stderr.write("Connection reset by peer" + String.fromCharCode(10)); process.exit(255); }`,
    `if (${JSON.stringify(i.lockBusy ?? false)} && raw.startsWith("sudo -n flock --verbose -n -x /var/lib/dpkg/lock-frontend ")) { process.stderr.write("flock: failed to get lock" + String.fromCharCode(10)); process.exit(1); }`,
    `if (${JSON.stringify(i.rebootLockBusy ?? false)} && cmd === "systemctl reboot") { process.stderr.write("flock: failed to get lock" + String.fromCharCode(10)); process.exit(1); }`,
    `const installedSeq = ${JSON.stringify(i.installedSeq ?? null)};`,
    `const installedCount = ${JSON.stringify(join(root, "installed-count"))};`,
    'if (installedSeq && cmd === "dpkg-query -W") { const n = fs.existsSync(installedCount) ? Number(fs.readFileSync(installedCount, "utf8")) : 0; const out = installedSeq[Math.min(n, installedSeq.length - 1)]; fs.writeFileSync(installedCount, String(n + 1)); process.stdout.write(out.endsWith(String.fromCharCode(10)) ? out : out + String.fromCharCode(10)); process.exit(0); }',
    `const exact = ${JSON.stringify(exact)};`,
    `const prefixes = ${JSON.stringify(prefixes)};`,
    "const answer = exact[cmd] ?? (prefixes.find((p) => cmd.startsWith(p[0])) ?? [])[1];",
    'if (!answer) { process.stderr.write("unexpected " + cmd + String.fromCharCode(10)); process.exit(127); }',
    'if (answer.err) process.stderr.write(answer.err);',
    "if (answer.code !== undefined) process.exit(answer.code);",
    'process.stdout.write(answer.out.endsWith(String.fromCharCode(10)) ? answer.out : answer.out + String.fromCharCode(10));',
    "",
  ].join("\n");
  const ssh = join(root, "ssh");
  writeFileSync(ssh, script);
  chmodSync(ssh, 0o755);
  const keygen = join(root, "ssh-keygen");
  writeFileSync(keygen, `#!${process.execPath}
const fs = require("node:fs");
try { if (!fs.readFileSync(process.argv[process.argv.length - 1], "utf8").trim()) process.exit(1); } catch { process.exit(1); }
process.stdout.write("256 SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA host (ED25519)\\n");
`);
  chmodSync(keygen, 0o755);
  const read = () => (existsSync(calls) ? readFileSync(calls, "utf8") : "").trim().split("\n").filter(Boolean).map((l): { cmd: string; key: boolean } => JSON.parse(l));
  return { root, read, transport: { config: { stateDir: join(root, "state"), tmpDir: join(root, "tmp"), sshBin: ssh, keygenBin: keygen, env: {} } } };
}

